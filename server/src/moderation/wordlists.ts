/**
 * Local moderation wordlists (English, Hindi, Tamil — native scripts & transliterated).
 * Kept in a dedicated data module for easy auditing and updates.
 * Note: Cricket criticism of play ("rubbish shot", "pathetic bowling", "awful drop")
 * is intentionally NOT included here.
 */

export const ENGLISH_PROFANITY_AND_SLURS: readonly string[] = [
  'fuck',
  'fucker',
  'fucking',
  'motherfucker',
  'mofo',
  'shithead',
  'bullshit',
  'asshole',
  'arsehole',
  'bitch',
  'bastard',
  'cunt',
  'dickhead',
  'douchebag',
  'retard',
  'retarded',
  'faggot',
  'nigger',
  'nigga',
  'whore',
  'slut',
  'rapist',
  'kike',
  'chink',
  'spic',
  'scumbag',
  'pieceofshit',
  'sonofabitch',
];

export const HINDI_ABUSE_TRANSLITERATED: readonly string[] = [
  'madarchod',
  'mc',
  'bhenchod',
  'behenchod',
  'bc',
  'chutiya',
  'chutiye',
  'bhosdike',
  'bhosdi',
  'gaandu',
  'gandu',
  'harami',
  'kamina',
  'kamine',
  'randi',
  'lauda',
  'loda',
  'chinal',
  'jhant',
];

export const HINDI_ABUSE_NATIVE: readonly string[] = [
  'मादरचोद',
  'बहनचोद',
  'चूतिया',
  'भोसडीके',
  'गांडू',
  'हरामी',
  'रंडी',
  'कमीना',
  'लौड़ा',
];

export const TAMIL_ABUSE_TRANSLITERATED: readonly string[] = [
  'otha',
  'oombu',
  'punda',
  'pundai',
  'thevdiya',
  'thevidiya',
  'sunni',
  'koothi',
  'baadu',
  'myiru',
  'mairu',
  'potta',
  'naaye',
  'thayoli',
  'lavada',
];

export const TAMIL_ABUSE_NATIVE: readonly string[] = [
  'ஓத்தா',
  'ஊம்பு',
  'புண்டை',
  'தேவடியா',
  'சுண்ணி',
  'கூத்தி',
  'மயிரு',
  'தாயோளி',
  'நாயே',
];

export const SHORT_EXACT_TOKENS = new Set(['mc', 'bc']);

export const ALL_TRANSLITERATED_AND_EN: readonly string[] = [
  ...ENGLISH_PROFANITY_AND_SLURS,
  ...HINDI_ABUSE_TRANSLITERATED.filter((w) => !SHORT_EXACT_TOKENS.has(w)),
  ...TAMIL_ABUSE_TRANSLITERATED,
];

export const ALL_NATIVE_ABUSE: readonly string[] = [
  ...HINDI_ABUSE_NATIVE,
  ...TAMIL_ABUSE_NATIVE,
];

export const SECOND_PERSON_INSULT_PATTERNS: readonly RegExp[] = [
  /\b(?:you|u|ur|youre)\s+(?:are|r|is)?\s*(?:a|an|such\s+a|so)?\s*(?:worthless|stupid|dumb|useless|pathetic|disgusting|filthy)?\s*(?:idiot|moron|loser|scum|trash|garbage|clown|fool|pig|dog|vermin|creep|pervert|bitch|bastard|asshole)\b/i,
  /\bshut\s*(?:the\s*)?up\s+(?:you\s+)?(?:idiot|moron|fool|loser|bitch)\b/i,
  /\bgo\s+back\s+to\s+your\s+country\b/i,
  /\bsend\s+nudes\b/i,
];

export const THREAT_PATTERNS: readonly RegExp[] = [
  /\b(?:i\s+will|i'll|ill|im\s+going\s+to|gonna)\s+(?:kill|murder|stab|shoot|beat|rape|destroy|hurt|hunt|find)\s+(?:you|u|your|him|her|them)\b/i,
  /\b(?:hope|wish)\s+(?:you|u|he|she|they)\s+(?:die|dies|break\s+your\s+legs|get\s+killed|burn|rot)\b/i,
  /\bdrop\s+dead\b/i,
  /\bkill\s+yourself\b/i,
  /\bkys\b/i,
];

export const DOXXING_PATTERNS: readonly RegExp[] = [
  // Phone numbers (10-13 digits, optionally separated by spaces/dashes/dots)
  /(?:\+?\d[\s\-().]*){10,13}/,
  // Email addresses posted in chat
  /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i,
];

export const SPAM_LINK_PATTERNS: readonly RegExp[] = [
  /\bhttps?:\/\/\S+/i,
  /\bwww\.\S+/i,
  /\b(?:bit\.ly|tinyurl\.com|t\.me|wa\.me|discord\.gg)\/\S+/i,
];
