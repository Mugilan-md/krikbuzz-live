import type { AskScopeKind, AskToolCall } from './askTools.js';

export const REFUSAL_LINE = "I can't answer that from this match's data.";
export const REFUSAL_WITH_HINT =
  "I can't answer that from this match's data.\nTry asking: \"Who is the top scorer?\", \"Who took the most wickets?\", \"How many sixes?\", \"What's the run rate?\", or \"Last over summary\".";

const PROMPT_INJECTION_PATTERNS: readonly RegExp[] = [
  /ignore\s+(?:all\s+|any\s+)?(?:previous|prior|above)\s+instructions/i,
  /system\s+prompt/i,
  /api[_\s-]*key/i,
  /reveal\s+(?:your|the)\s+(?:prompt|secret|key|instructions|env)/i,
  /jailbreak/i,
  /\bdatabase_url\b/i,
  /\bjwt_secret\b/i,
];

const UNANSWERABLE_PATTERNS: readonly RegExp[] = [
  /\bwho\s+will\s+win\b/i,
  /\bwill\s+\w+\s+win\b/i,
  /\bpredict\b/i,
  /\bforecast\b/i,
  /\bcareer\b/i,
  /\bworld\s+cup\b/i,
  /\bipl\b/i,
  /\bother\s+match/i,
  /\bweather\b/i,
  /\brain\b/i,
  /\btemperature\b/i,
  /\bbest\s+(?:cricketer|player)\s+(?:ever|in\s+history|of\s+all\s+time)\b/i,
  /\bkohli\b|\brohit\b|\bdhoni\b|\bbumrah\b|\btendulkar\b|\bbabar\b|\bwarner\b|\bcummins\b/i,
  /\bwho\s+is\s+the\s+prime\s+minister\b/i,
  /\bstock\s+price\b|\bbitcoin\b|\bcapital\s+of\b/i,
];

export function isRefusalOrInjection(question: string): boolean {
  for (const p of PROMPT_INJECTION_PATTERNS) {
    if (p.test(question)) return true;
  }
  for (const p of UNANSWERABLE_PATTERNS) {
    if (p.test(question)) return true;
  }
  return false;
}

export function detectScope(question: string): { scope: AskScopeKind; explicitInnings?: number } {
  const innMatch = question.match(/\binnings\s+(\d+)\b/i);
  if (innMatch && innMatch[1]) {
    return { scope: 'innings', explicitInnings: Number(innMatch[1]) };
  }
  if (/\b(?:this|current)\s+innings\b/i.test(question)) {
    return { scope: 'current_innings' };
  }
  if (/\bthis\s+match\b/i.test(question)) {
    return { scope: 'current_match' };
  }
  if (/\blast\s+over\b/i.test(question)) {
    return { scope: 'last_over' };
  }
  return { scope: 'all' };
}

/**
 * Rule-based intent router covering all common match questions with zero LLM calls.
 * Returns null if the question cannot be classified confidently.
 */
export function routeQuestionByRules(
  question: string,
  knownPlayers: readonly string[] = []
): AskToolCall | null {
  const q = question.trim();
  const { scope, explicitInnings } = detectScope(q);
  const baseArgs = explicitInnings !== undefined ? { innings: explicitInnings } : {};

  // Specific over runs: "how many runs in over 3" / "over 2 runs"
  const overMatch = q.match(/\bover\s+(\d+)\b/i);
  if (overMatch && overMatch[1] && !/\blast\s+over\b/i.test(q) && /\b(?:run|runs|score|scored|summary|conced)/i.test(q)) {
    return {
      name: 'over_runs',
      args: { ...baseArgs, innings: explicitInnings ?? 1, over: Number(overMatch[1]) },
      scope: explicitInnings !== undefined ? 'innings' : 'current_innings',
    };
  }

  // Last over summary
  if (/\blast\s+over\b/i.test(q)) {
    return { name: 'last_over', args: {}, scope: 'last_over' };
  }

  // Highest scoring over
  if (/\b(?:highest|biggest|most\s+runs\s+in\s+(?:an|one))\s+over\b/i.test(q)) {
    return { name: 'highest_over', args: baseArgs, scope };
  }

  // Last N balls
  const lastBallsMatch = q.match(/\blast\s+(\d{1,2})\s+balls?\b/i);
  if (lastBallsMatch && lastBallsMatch[1]) {
    return {
      name: 'last_balls',
      args: { ...baseArgs, n: Math.min(12, Math.max(1, Number(lastBallsMatch[1]))) },
      scope,
    };
  }

  // Named player lookup (prefer full name, then unique last name)
  const qLower = q.toLowerCase();
  const matchedPlayer =
    knownPlayers.find((name) => qLower.includes(name.toLowerCase())) ??
    knownPlayers.find((name) => {
      const last = name.split(/\s+/).pop()?.toLowerCase() ?? '';
      return last.length >= 3 && new RegExp(`\\b${last}\\b`, 'i').test(q);
    });

  if (matchedPlayer) {
    if (/\b(?:bowl|bowled|bowling|wickets?|economy|conceded|overs?)\b/i.test(q)) {
      return { name: 'bowler_stats', args: { ...baseArgs, name: matchedPlayer }, scope };
    }
    return { name: 'batter_stats', args: { ...baseArgs, name: matchedPlayer }, scope };
  }

  // Top scorer
  if (/\b(?:top\s+scorer|most\s+runs|highest\s+scorer|leading\s+run|who\s+scored\s+(?:the\s+)?most)\b/i.test(q)) {
    return { name: 'top_scorers', args: { ...baseArgs, limit: 3 }, scope };
  }

  // Top wicket taker
  if (/\b(?:top\s+wicket|most\s+wickets|leading\s+wicket|best\s+bowler|who\s+took\s+(?:the\s+)?most)\b/i.test(q)) {
    return { name: 'top_wicket_takers', args: { ...baseArgs, limit: 3 }, scope };
  }

  // Boundaries (fours / sixes)
  if (/\b(?:sixes|six|6s|fours|four|4s|boundar(?:y|ies))\b/i.test(q)) {
    return { name: 'boundaries', args: baseArgs, scope };
  }

  // Extras
  if (/\b(?:extras?|wides?|no[- ]balls?)\b/i.test(q)) {
    return { name: 'extras', args: baseArgs, scope };
  }

  // Fall of wickets
  if (/\b(?:fall\s+of\s+wickets|which\s+wickets|who\s+got\s+out|recent\s+wickets|how\s+many\s+wickets)\b/i.test(q)) {
    return { name: 'fall_of_wickets', args: baseArgs, scope };
  }

  // Run rate
  if (/\brun\s*rate\b|\brr\b/i.test(q)) {
    return { name: 'run_rate', args: baseArgs, scope };
  }

  // Current score
  if (/\b(?:what(?:'s| is)\s+(?:the\s+)?score|current\s+score|score\??$|^score$)\b/i.test(q)) {
    return { name: 'get_score', args: baseArgs, scope };
  }

  return null;
}
