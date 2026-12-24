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

/**
 * Validates a single AI commentary line against strictly the ball's data:
 * - non-empty, <= 25 words
 * - every number appears in the ball's data or score snapshot
 * - no known player or team name outside the ball's allowed names
 * - no invented capitalized multi-word names outside allowed names
 */
export function validateCommentaryLine(
  text: string,
  allowed: {
    names: readonly string[];
    teams?: readonly string[];
    data: unknown;
  }
): GroundingCheckResult {
  const trimmed = text.trim();
  if (!trimmed) return { valid: false, reason: 'empty' };
  if (countWords(trimmed) > 25) return { valid: false, reason: 'too_long' };

  const numCheck = validateNumberGrounding(trimmed, allowed.data);
  if (!numCheck.valid) return numCheck;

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
