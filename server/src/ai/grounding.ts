import { TEAM_A_ROSTER, TEAM_B_ROSTER } from '../domain/teams.js';

/**
 * Extracts every numeric token from text (integers and decimals like "42", "6.3", "1,204").
 */
export function extractNumbers(text: string): string[] {
  const matches = text.match(/\d{1,3}(?:,\d{3})*(?:\.\d+)?|\d+(?:\.\d+)?/g) ?? [];
  return matches.map((m) => m.replace(/,/g, ''));
}

export function countWords(text: string): number {
  const cleaned = text.trim();
  if (!cleaned) return 0;
  return cleaned.split(/\s+/).length;
}

const KNOWN_PLAYER_NAMES: readonly string[] = [
  ...new Set([...TEAM_A_ROSTER.batters, ...TEAM_A_ROSTER.bowlers, ...TEAM_B_ROSTER.batters, ...TEAM_B_ROSTER.bowlers]),
];

const KNOWN_TEAM_NAMES: readonly string[] = [TEAM_A_ROSTER.name, TEAM_B_ROSTER.name];

/**
 * Collects all numeric strings (integers, decimals, and comma-stripped variants)
 * present anywhere inside an arbitrary tool result / data object.
 */
export function collectAllowedNumbers(data: unknown, out = new Set<string>()): Set<string> {
  if (typeof data === 'number' && Number.isFinite(data)) {
    out.add(String(data));
    if (!Number.isInteger(data)) {
      out.add(data.toFixed(2));
      out.add(data.toFixed(1));
    }
    return out;
  }
  if (typeof data === 'string') {
    for (const n of extractNumbers(data)) {
      out.add(n);
    }
    return out;
  }
  if (Array.isArray(data)) {
    for (const item of data) collectAllowedNumbers(item, out);
    return out;
  }
  if (typeof data === 'object' && data !== null) {
    for (const val of Object.values(data)) collectAllowedNumbers(val, out);
    return out;
  }
  return out;
}

export interface GroundingCheckResult {
  valid: boolean;
  reason?: string;
}

/**
 * Validates that every number in `candidate` appears in `allowedData`.
 */
export function validateNumberGrounding(
  candidate: string,
  allowedData: unknown
): GroundingCheckResult {
  const allowed = collectAllowedNumbers(allowedData);
  const found = extractNumbers(candidate);
  for (const num of found) {
    if (!allowed.has(num)) {
      return { valid: false, reason: `ungrounded_number:${num}` };
    }
  }
  return { valid: true };
}

export interface CommentaryBallFacts {
  label?: string;
  batter?: string;
  bowler?: string;
  nonStriker?: string;
  runs?: number;
  extras?: number;
  extraType?: string | null;
  wicket?: boolean;
  wicketType?: string | null;
  score?: string;
}

const BANNED_PHRASES: readonly string[] = [
  // Multi-word field positions
  'extra cover',
  'third man',
  'fine leg',
  'square leg',
  'mid wicket',
  'midwicket',
  'mid-wicket',
  'mid-on',
  'mid on',
  'mid-off',
  'mid off',
  'long-on',
  'long on',
  'long-off',
  'long off',
  // Multi-word delivery words
  'full toss',
  'slower ball',
  // Multi-word end & strike words
  'non-striker',
  'non striker',
  "striker's end",
  'strikers end',
  'at the other end',
  'takes strike',
  'on strike',
  // Multi-word tone words
  'brilliant fielding',
  'keeps it tight',
];

const BANNED_WORDS: readonly string[] = [
  // Field positions
  'cover',
  'covers',
  'point',
  'slip',
  'slips',
  'gully',
  'deep',
  'keeper',
  'gap',
  // Shot names (+ common present-tense/inflected forms)
  'drive',
  'drives',
  'driven',
  'driving',
  'pull',
  'pulls',
  'pulled',
  'hook',
  'hooks',
  'hooked',
  'cut',
  'cuts',
  'sweep',
  'sweeps',
  'swept',
  'glance',
  'glances',
  'glanced',
  'flick',
  'flicks',
  'flicked',
  'loft',
  'lofts',
  'lofted',
  'slog',
  'slogs',
  'slogged',
  'punch',
  'punches',
  'punched',
  'nudge',
  'nudges',
  'nudged',
  'push',
  'pushes',
  'pushed',
  'steer',
  'steers',
  'steered',
  'defend',
  'defends',
  'defended',
  'block',
  'blocks',
  'blocked',
  'edge',
  'edges',
  'edged',
  'tuck',
  'tucks',
  'tucked',
  'work',
  'works',
  'worked',
  'scoop',
  'scoops',
  'scooped',
  // Delivery words
  'yorker',
  'bouncer',
  'googly',
  'swing',
  'swings',
  'seam',
  'spin',
  'spins',
  'short',
  'full',
  'length',
  // End & strike words
  'rotates',
  'rotate',
  'rotated',
  // Tone words implying unseen facts
  'sharp',
  'fierce',
  'thunderous',
  'timid',
  'nervous',
  'misfield',
  'tight',
];

const DISMISSAL_WORDS: ReadonlyArray<{ type: string; regex: RegExp }> = [
  { type: 'bowled', regex: /\bbowled\b/i },
  { type: 'lbw', regex: /\blbw\b/i },
  { type: 'caught', regex: /\bcaught\b/i },
  { type: 'stumped', regex: /\bstumped\b/i },
  { type: 'run-out', regex: /\brun[\s-]out\b/i },
  { type: 'hit-wicket', regex: /\bhit[\s-]wicket\b/i },
];

function checkBannedVocabulary(text: string): GroundingCheckResult {
  const lower = text.toLowerCase();
  for (const phrase of BANNED_PHRASES) {
    if (lower.includes(phrase)) {
      return { valid: false, reason: `banned_phrase:${phrase}` };
    }
  }
  for (const word of BANNED_WORDS) {
    const re = new RegExp(`\\b${word}\\b`, 'i');
    if (re.test(text)) {
      return { valid: false, reason: `banned_word:${word}` };
    }
  }
  return { valid: true };
}

function checkBallConsistency(text: string, ball: CommentaryBallFacts): GroundingCheckResult {
  // (c) over.ball label check
  if (ball.label) {
    const decimals = text.match(/\b\d+\.\d+\b/g) ?? [];
    for (const d of decimals) {
      if (d !== ball.label) {
        return { valid: false, reason: `wrong_label:${d}!=${ball.label}` };
      }
    }
  }

  // Wicket consistency
  if (ball.wicket) {
    const wt = (ball.wicketType ?? '').toLowerCase().trim();
    for (const d of DISMISSAL_WORDS) {
      if (d.regex.test(text) && wt && d.type !== wt) {
        return { valid: false, reason: `wrong_dismissal:${d.type}!=${wt}` };
      }
    }
    if (wt === 'run-out') {
      if (/\b(bowled|lbw|caught|stumped)\b/i.test(text)) {
        return { valid: false, reason: 'run_out_wrong_dismissal_word' };
      }
      if (ball.bowler) {
        const bLower = ball.bowler.toLowerCase();
        const bLast = bLower.split(/\s+/).pop() ?? '';
        if (text.toLowerCase().includes(bLower) || (bLast.length >= 3 && new RegExp(`\\b${bLast}\\b`, 'i').test(text))) {
          return { valid: false, reason: 'run_out_credits_bowler' };
        }
      }
    }
  } else {
    for (const d of DISMISSAL_WORDS) {
      if (d.regex.test(text)) {
        return { valid: false, reason: `false_dismissal:${d.type}` };
      }
    }
    if (/\b(wicket|out|dismissed|departs)\b/i.test(text)) {
      return { valid: false, reason: 'false_wicket_mention' };
    }
  }

  // Boundary consistency
  const runs = ball.runs ?? 0;
  const hasFourWord = /\bfour\b/i.test(text);
  const hasSixWord = /\bsix\b/i.test(text);
  const hasBoundaryWord = /\bboundary\b/i.test(text);
  if (hasFourWord && runs !== 4) {
    return { valid: false, reason: `boundary_mismatch:four_with_${runs}` };
  }
  if (hasSixWord && runs !== 6) {
    return { valid: false, reason: `boundary_mismatch:six_with_${runs}` };
  }
  if (hasBoundaryWord && runs !== 4 && runs !== 6) {
    return { valid: false, reason: `boundary_mismatch:boundary_with_${runs}` };
  }

  // Dot ball consistency (no runs, no extras, no wicket)
  if (runs === 0 && (ball.extras ?? 0) === 0 && !ball.wicket) {
    if (/\b([1-9]\d*)\s+runs?\b/i.test(text) || /\b(single|double|triple|four|six|boundary)\b/i.test(text)) {
      return { valid: false, reason: 'dot_ball_mentions_runs' };
    }
  }

  // Extras consistency
  const et = (ball.extraType ?? '').toLowerCase();
  if (et === 'wide' && !/\bwide\b/i.test(text)) {
    return { valid: false, reason: 'missing_extra:wide' };
  }
  if (et === 'no-ball' && !/\bno[\s-]ball\b/i.test(text)) {
    return { valid: false, reason: 'missing_extra:no-ball' };
  }
  if (et === 'bye' && !/\bbye\b/i.test(text)) {
    return { valid: false, reason: 'missing_extra:bye' };
  }
  if (et === 'leg-bye' && !/\bleg[\s-]bye\b/i.test(text)) {
    return { valid: false, reason: 'missing_extra:leg-bye' };
  }

  return { valid: true };
}

/**
 * Validates a single AI commentary line against strictly the ball's data:
 * - non-empty, <= 20 words
 * - every number appears in the ball's data or score snapshot
 * - no banned vocabulary (field positions, shots, delivery pace/type, ends/strike, unseen tone)
 * - no known player or team name outside the ball's allowed names
 * - no invented capitalized multi-word names outside allowed names
 * - consistency checks for wicket type, run-out bowler exclusion, boundaries, dot balls, extras, and over.ball label
 */
export function validateCommentaryLine(
  text: string,
  allowed: {
    names: readonly string[];
    teams?: readonly string[];
    data: unknown;
    ball?: CommentaryBallFacts;
  }
): GroundingCheckResult {
  const trimmed = text.trim();
  if (!trimmed) return { valid: false, reason: 'empty' };
  if (countWords(trimmed) > 20) return { valid: false, reason: 'too_long' };

  const vocabCheck = checkBannedVocabulary(trimmed);
  if (!vocabCheck.valid) return vocabCheck;

  const numCheck = validateNumberGrounding(trimmed, allowed.data);
  if (!numCheck.valid) return numCheck;

  if (allowed.ball) {
    const consistencyCheck = checkBallConsistency(trimmed, allowed.ball);
    if (!consistencyCheck.valid) return consistencyCheck;
  }

  const lowerText = trimmed.toLowerCase();
  const allowedNamesLower = new Set(allowed.names.map((n) => n.toLowerCase()));
  const allowedLastNamesLower = new Set(
    allowed.names.map((n) => n.trim().split(/\s+/).pop()?.toLowerCase() ?? '').filter(Boolean)
  );
  const allowedTeamsLower = new Set((allowed.teams ?? []).map((t) => t.toLowerCase()));

  // Reject any roster player NOT involved in this ball
  for (const player of KNOWN_PLAYER_NAMES) {
    const pLower = player.toLowerCase();
    const last = pLower.split(/\s+/).pop() ?? '';
    if (!allowedNamesLower.has(pLower) && lowerText.includes(pLower)) {
      return { valid: false, reason: `wrong_player:${player}` };
    }
    if (last.length >= 4 && !allowedLastNamesLower.has(last)) {
      const lastRe = new RegExp(`\\b${last}\\b`, 'i');
      if (lastRe.test(trimmed)) {
        return { valid: false, reason: `wrong_player_last:${last}` };
      }
    }
  }

  // Reject any team name NOT in allowed teams
  for (const team of KNOWN_TEAM_NAMES) {
    if (!allowedTeamsLower.has(team.toLowerCase()) && lowerText.includes(team.toLowerCase())) {
      return { valid: false, reason: `wrong_team:${team}` };
    }
  }

  // Reject well-known external cricketer names that should never appear
  const externalLeak = /\b(kohli|rohit|dhoni|bumrah|stokes|smith|babar|rashid|cummins|warner|williamson|root)\b/i;
  if (externalLeak.test(trimmed)) {
    return { valid: false, reason: 'external_player' };
  }

  // Reject invented Two-Word Capitalized Names (e.g. "Rahul Sharma") not in allowedNames
  const twoWordCaps = trimmed.match(/\b[A-Z][a-z]{2,}\s+[A-Z][a-z]{2,}\b/g) ?? [];
  for (const phrase of twoWordCaps) {
    const pLower = phrase.toLowerCase();
    if (!allowedNamesLower.has(pLower) && !allowedTeamsLower.has(pLower)) {
      return { valid: false, reason: `invented_name:${phrase}` };
    }
  }

  return { valid: true };
}
