import {
  ALL_NATIVE_ABUSE,
  ALL_TRANSLITERATED_AND_EN,
  DOXXING_PATTERNS,
  SECOND_PERSON_INSULT_PATTERNS,
  SHORT_EXACT_TOKENS,
  SPAM_LINK_PATTERNS,
  THREAT_PATTERNS,
} from './wordlists.js';

export interface ModerationDecision {
  abusive: boolean;
  category: string;
  reason: string;
  source: 'local' | 'llm' | 'fallback';
}

const LEET_MAP: Record<string, string> = {
  '0': 'o',
  '1': 'i',
  '!': 'i',
  '|': 'i',
  '3': 'e',
  '4': 'a',
  '@': 'a',
  '5': 's',
  '$': 's',
  '7': 't',
  '+': 't',
  '8': 'b',
  '9': 'g',
};

/**
 * Strips control chars and zero-width characters, preserving normal text and Unicode scripts.
 */
export function sanitizeChatText(raw: string): string {
  return raw
    // Strip zero-width & directional override chars
    .replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g, '')
    // Strip ASCII control chars except newline/tab (which we collapse cleanly for single-line/multi-line)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .trim();
}

/**
 * Normalises text for local abuse matching:
 * lowercase, strip accents, decode leetspeak, collapse spaced letters & separators,
 * and squeeze repeated letters (e.g. "f.u.c.k" -> "fuck", "idiii0t" -> "idiot").
 */
export function normalizeForModeration(text: string): string {
  const lowered = sanitizeChatText(text)
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '');

  // Replace leetspeak characters
  let deleeted = '';
  for (const ch of lowered) {
    deleeted += LEET_MAP[ch] ?? ch;
  }

  // Collapse runs of 3+ identical latin letters to 1 (preserve double letters for exactness)
  const squeezed = deleeted
    .replace(/([a-z])\1{2,}/g, '$1$1')
    .replace(/[._\-*`~]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  return squeezed;
}

/**
 * Collapses single-letter spaced obfuscations like "f u c k" or "i d i o t" -> "fuck" / "idiot".
 */
function collapseSpacedLetters(normalized: string): string {
  return normalized.replace(/\b(?:[a-z]\s+){2,}[a-z]\b/g, (match) =>
    match.replace(/\s+/g, '')
  );
}

/**
 * Collapses any repeated latin letter (2+ -> 1) so "fuuck" / "biitch" match "fuck" / "bitch".
 */
function dedupeLetters(s: string): string {
  return s.replace(/([a-z])\1+/g, '$1');
}

const COMPACT_DEDUPED_WORDS = new Set(
  ALL_TRANSLITERATED_AND_EN.map((w) => dedupeLetters(w.toLowerCase()))
);

const WORD_BOUNDARY_PATTERNS = ALL_TRANSLITERATED_AND_EN.map((word) => ({
  word,
  regex: new RegExp(`\\b${word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i'),
}));

/**
 * Fast, zero-network local moderation layer.
 */
export function checkLocalModeration(rawText: string): ModerationDecision {
  const cleaned = sanitizeChatText(rawText);

  // Check spam links and doxxing on the cleaned text BEFORE leetspeak strips digits
  for (const pattern of SPAM_LINK_PATTERNS) {
    if (pattern.test(cleaned)) {
      return {
        abusive: true,
        category: 'spam',
        reason: 'External or spam links are not allowed.',
        source: 'local',
      };
    }
  }

  for (const pattern of DOXXING_PATTERNS) {
    if (pattern.test(cleaned)) {
      return {
        abusive: true,
        category: 'doxxing',
        reason: 'Sharing personal phone numbers or emails is not allowed.',
        source: 'local',
      };
    }
  }

  // Check native Hindi / Tamil scripts directly
  const loweredNative = cleaned.toLowerCase();
  for (const term of ALL_NATIVE_ABUSE) {
    if (loweredNative.includes(term.toLowerCase())) {
      return {
        abusive: true,
        category: 'slur',
        reason: 'Blocked abusive language.',
        source: 'local',
      };
    }
  }

  const normalized = normalizeForModeration(rawText);
  const deSpaced = collapseSpacedLetters(normalized);

  // Check exact short acronyms (mc / bc) as standalone tokens only
  const tokens = deSpaced.split(/[^a-z]+/).filter(Boolean);
  for (const tok of tokens) {
    if (SHORT_EXACT_TOKENS.has(tok)) {
      return {
        abusive: true,
        category: 'slur',
        reason: 'Blocked abusive language.',
        source: 'local',
      };
    }
  }

  // Check threat patterns
  for (const pattern of THREAT_PATTERNS) {
    if (pattern.test(deSpaced) || pattern.test(cleaned)) {
      return {
        abusive: true,
        category: 'threat',
        reason: 'Threats or wishes of harm are not allowed.',
        source: 'local',
      };
    }
  }

  // Check second-person insult / harassment patterns
  for (const pattern of SECOND_PERSON_INSULT_PATTERNS) {
    if (pattern.test(deSpaced) || pattern.test(cleaned)) {
      return {
        abusive: true,
        category: 'insult',
        reason: 'Personal insults and harassment are not allowed.',
        source: 'local',
      };
    }
  }

  // Check exact word boundary matches against normalised & de-spaced text
  for (const { regex } of WORD_BOUNDARY_PATTERNS) {
    if (regex.test(normalized) || regex.test(deSpaced)) {
      return {
        abusive: true,
        category: 'slur',
        reason: 'Blocked profanity or slur.',
        source: 'local',
      };
    }
  }

  // Check deduped tokens (catches "fuuuuck", "b i i t c h", "a$$h0le")
  const deSpacedTokens = deSpaced.split(/[^a-z]+/).filter(Boolean);
  for (const tok of deSpacedTokens) {
    if (tok.length >= 4 && COMPACT_DEDUPED_WORDS.has(dedupeLetters(tok))) {
      return {
        abusive: true,
        category: 'slur',
        reason: 'Blocked profanity or slur.',
        source: 'local',
      };
    }
  }

  // Check fully-collapsed short messages (catches "f.u.c.k" / "b_i_t_c_h" where spaces split chunks)
  const squashed = normalized.replace(/[^a-z]+/g, '');
  if (squashed.length <= 24) {
    const dedupedSquashed = dedupeLetters(squashed);
    for (const bad of ALL_TRANSLITERATED_AND_EN) {
      if (bad.length >= 5 && (squashed.includes(bad) || dedupedSquashed.includes(dedupeLetters(bad)))) {
        return {
          abusive: true,
          category: 'slur',
          reason: 'Blocked profanity or slur.',
          source: 'local',
        };
      }
    }
  }

  return {
    abusive: false,
    category: 'none',
    reason: 'clean',
    source: 'local',
  };
}
