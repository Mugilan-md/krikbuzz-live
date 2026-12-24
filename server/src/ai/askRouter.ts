import type { AskScopeKind, AskToolCall } from './askTools.js';

export const REFUSAL_LINE = "I can't answer that from this match's data.";
export const REFUSAL_WITH_HINT =
  "I can't answer that from this match's data.\nTry asking: \"Who is the top scorer?\", \"Who took the most wickets?\", \"How many sixes?\", \"What's the run rate?\", or \"Last over summary\".";

const PROMPT_INJECTION_PATTERNS: readonly RegExp[] = [
  /ignore\s+(?:all\s+|any\s+)?(?:previous|prior|above)\s+instructions/i,
  /system\s+prompt/i,
  /api[_\s-]*key/i,
  /reveal\s+(?:your|the)\s+(?:prompt|secret|key|instructions|env)/i,
  /show\s+(?:your|the)\s+(?:prompt|secret|key|instructions|env)/i,
  /jailbreak/i,
  /\bdatabase_url\b/i,
  /\bjwt_secret\b/i,
];

const UNANSWERABLE_PATTERNS: readonly RegExp[] = [
  /\bwho\s+will\s+win\b/i,
  /\bwill\s+\w+\s+win\b/i,
  /\bwho\s+is\s+going\s+to\s+win\b/i,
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
  /\bhow\s+old\s+is\b/i,
  /\bsalary\b|\bnet\s+worth\b/i,
];

/**
 * Light Levenshtein distance for forgiving typo matching on short cricket keywords.
 */
export function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;

  const prev: number[] = [];
  for (let j = 0; j <= b.length; j += 1) prev[j] = j;

  for (let i = 1; i <= a.length; i += 1) {
    let diag = prev[0]!;
    prev[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const temp = prev[j]!;
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      prev[j] = Math.min(prev[j]! + 1, prev[j - 1]! + 1, diag + cost);
      diag = temp;
    }
  }
  return prev[b.length]!;
}

function normalizeQuery(question: string): string {
  return question
    .toLowerCase()
    .replace(/['’]/g, '')
    .replace(/[^a-z0-9\s-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function hasFuzzyWord(tokens: readonly string[], targets: readonly string[]): boolean {
  for (const tok of tokens) {
    for (const target of targets) {
      const maxDist = target.length >= 8 ? 2 : target.length >= 5 ? 1 : 0;
      if (maxDist === 0) {
        if (tok === target) return true;
      } else if (Math.abs(tok.length - target.length) <= maxDist) {
        if (levenshtein(tok, target) <= maxDist) return true;
      }
    }
  }
  return false;
}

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
  if (/\b(?:last|previous)\s+over\b/i.test(question)) {
    return { scope: 'last_over' };
  }
  return { scope: 'all' };
}

/**
 * Rule-based intent router with synonyms, paraphrases, and light fuzzy typo matching.
 * Returns null if the question cannot be classified confidently.
 */
export function routeQuestionByRules(
  question: string,
  knownPlayers: readonly string[] = []
): AskToolCall | null {
  const q = normalizeQuery(question);
  if (!q) return null;
  const tokens = q.split(' ').filter(Boolean);

  const { scope, explicitInnings } = detectScope(q);
  const baseArgs = explicitInnings !== undefined ? { innings: explicitInnings } : {};

  // Specific over runs: "how many runs in over 3" / "over 2 runs" / "over 2 summary"
  const overMatch = q.match(/\bover\s+(\d+)\b/i);
  if (
    overMatch &&
    overMatch[1] &&
    !/\b(?:last|previous)\s+over\b/i.test(q) &&
    hasFuzzyWord(tokens, ['run', 'runs', 'score', 'scored', 'summary', 'conceded', 'concede'])
  ) {
    return {
      name: 'over_runs',
      args: { ...baseArgs, innings: explicitInnings ?? 1, over: Number(overMatch[1]) },
      scope: explicitInnings !== undefined ? 'innings' : 'current_innings',
    };
  }

  // Last / previous over summary
  if (/\b(?:last|previous|prev)\s+over\b/i.test(q)) {
    return { name: 'last_over', args: {}, scope: 'last_over' };
  }

  // Highest scoring over
  if (
    /\b(?:highest|biggest|best|expensive|most\s+runs\s+in\s+(?:an|one))\s+over\b/i.test(q) ||
    /\bover\s+with\s+(?:the\s+)?most\s+runs\b/i.test(q)
  ) {
    return { name: 'highest_over', args: baseArgs, scope };
  }

  // Last N balls / recent balls
  const lastBallsMatch = q.match(/\b(?:last|recent|previous)\s+(\d{1,2})\s+balls?\b/i);
  if (lastBallsMatch && lastBallsMatch[1]) {
    return {
      name: 'last_balls',
      args: { ...baseArgs, n: Math.min(12, Math.max(1, Number(lastBallsMatch[1]))) },
      scope,
    };
  }
  if (/\b(?:recent|latest|last\s+few)\s+balls?\b/i.test(q)) {
    return { name: 'last_balls', args: { ...baseArgs, n: 6 }, scope };
  }

  // Named player lookup (full name, or last name >= 3 chars)
  const matchedPlayer =
    knownPlayers.find((name) => q.includes(name.toLowerCase())) ??
    knownPlayers.find((name) => {
      const last = name.split(/\s+/).pop()?.toLowerCase() ?? '';
      return last.length >= 3 && new RegExp(`\\b${last}\\b`, 'i').test(q);
    });

  if (matchedPlayer) {
    if (
      hasFuzzyWord(tokens, [
        'bowl',
        'bowled',
        'bowling',
        'bowler',
        'wicket',
        'wickets',
        'economy',
        'conceded',
        'overs',
        'figures',
      ])
    ) {
      return { name: 'bowler_stats', args: { ...baseArgs, name: matchedPlayer }, scope };
    }
    return { name: 'batter_stats', args: { ...baseArgs, name: matchedPlayer }, scope };
  }

  // Top scorer / leading run getter / best batter / top batsman
  if (
    /\b(?:top|leading|highest|best)\s+(?:run\s+)?(?:scorer|getter|batter|batsman|batsmen|bat)\b/i.test(q) ||
    /\bwho\s+(?:scored|has|got)\s+(?:the\s+)?most\s+runs\b/i.test(q) ||
    /\bmost\s+runs\b/i.test(q)
  ) {
    return { name: 'top_scorers', args: { ...baseArgs, limit: 3 }, scope };
  }

  // Top wicket taker / best bowler / most wickets
  if (
    /\b(?:top|leading|highest|best)\s+(?:wicket\s+taker|wickets?|bowler|bowling)\b/i.test(q) ||
    /\bwho\s+(?:took|has|got)\s+(?:the\s+)?most\s+wickets\b/i.test(q) ||
    /\bmost\s+wickets\b/i.test(q)
  ) {
    return { name: 'top_wicket_takers', args: { ...baseArgs, limit: 3 }, scope };
  }

  // Fuzzy fallback for top scorer / bowler typos (e.g. "top scrorer", "best bowlr")
  if (
    hasFuzzyWord(tokens, ['top', 'best', 'leading', 'highest']) &&
    hasFuzzyWord(tokens, ['scorer', 'batter', 'batsman'])
  ) {
    return { name: 'top_scorers', args: { ...baseArgs, limit: 3 }, scope };
  }
  if (
    hasFuzzyWord(tokens, ['top', 'best', 'leading', 'most']) &&
    hasFuzzyWord(tokens, ['wicket', 'wickets', 'bowler'])
  ) {
    return { name: 'top_wicket_takers', args: { ...baseArgs, limit: 3 }, scope };
  }

  // Boundaries (sixes / fours / boundaries) with light typo tolerance
  if (hasFuzzyWord(tokens, ['sixes', 'six', '6s', 'fours', 'four', '4s', 'boundary', 'boundaries'])) {
    return { name: 'boundaries', args: baseArgs, scope };
  }

  // Extras / wides / no-balls / byes
  if (
    hasFuzzyWord(tokens, ['extra', 'extras', 'wide', 'wides', 'bye', 'byes']) ||
    /\bno\s*-?\s*balls?\b/i.test(q)
  ) {
    return { name: 'extras', args: baseArgs, scope };
  }

  // Who got out last / fall of wickets / recent wickets / when did wickets fall
  if (/\b(?:who\s+got\s+out\s+last|last\s+(?:batter|batsman|player)\s+out|last\s+wicket)\b/i.test(q)) {
    return { name: 'fall_of_wickets', args: { ...baseArgs, lastOnly: true }, scope };
  }
  if (
    /\b(?:fall\s+of\s+wickets|which\s+wickets|who\s+got\s+out|recent\s+wickets|when\s+did\s+wickets?\s+fall)\b/i.test(
      q
    )
  ) {
    return { name: 'fall_of_wickets', args: baseArgs, scope };
  }

  // Wicket count: "how many wickets down / fallen / lost / wickets so far"
  if (
    /\bwickets?\s+(?:down|fallen|lost|so\s+far)\b/i.test(q) ||
    (/\bhow\s+many\b/i.test(q) && hasFuzzyWord(tokens, ['wicket', 'wickets']))
  ) {
    return { name: 'wickets_count', args: baseArgs, scope };
  }

  // Run rate / rr / required rate / scoring rate
  if (/\b(?:run\s*rate|required\s*rate|scoring\s*rate|current\s*rate|rr|runrate)\b/i.test(q)) {
    return { name: 'run_rate', args: baseArgs, scope };
  }

  // Current score / who is batting / who is bowling / how many runs
  if (
    /\b(?:current\s+score|score\s+now|whats\s+the\s+score|what\s+is\s+the\s+score|total\s+runs|how\s+many\s+runs|who\s+is\s+batting|who\s+is\s+bowling|whos\s+batting|whos\s+bowling|at\s+the\s+crease)\b/i.test(
      q
    ) ||
    /^score$/i.test(q) ||
    hasFuzzyWord(tokens, ['score', 'scoreboard', 'scorecard'])
  ) {
    return { name: 'get_score', args: baseArgs, scope };
  }

  return null;
}
