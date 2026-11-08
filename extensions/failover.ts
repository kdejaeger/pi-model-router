export const DEFAULT_MODEL_COOLDOWN_MS = 5 * 60_000;
/** Upper bound for a single suspension so multi-day quota windows cannot bench a model for the rest of a long-lived session. */
export const MAX_MODEL_COOLDOWN_MS = 24 * 60 * 60 * 1000;
/** Cooldown after a transient provider/transport failure (5xx, timeouts, dropped connections). */
export const TRANSIENT_FAILURE_COOLDOWN_MS = DEFAULT_MODEL_COOLDOWN_MS;
/** Cooldown after a credential/model failure that a retry cannot fix (401/403/404, missing model). */
export const AUTH_FAILURE_COOLDOWN_MS = 10 * 60_000;

const getErrorText = (error: unknown): string => (error instanceof Error ? error.message : String(error ?? ''));

export const isRateLimitError = (error: unknown): boolean =>
  /\b429\b|rate[\s_-]*limit|too many requests|throttl|quota|usage[\s_-]*limit|out of budget|billing/i.test(getErrorText(error));

export type FailureKind = 'rate-limit' | 'transient' | 'auth' | 'context-overflow' | 'unknown';

const CONTEXT_OVERFLOW_PATTERN =
  /context[\s_-]*(?:length|window)|too many tokens|prompt is too long|maximum context|input is too long/i;
const TRANSIENT_PATTERN =
  /\b5\d{2}\b|timeout|timed out|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|socket hang up|fetch failed|network error|overloaded/i;
const AUTH_PATTERN = /\b(?:401|403|404)\b|unauthorized|forbidden|not found|no such model|model .* does not exist/i;

/**
 * What a failure says about the model's fitness for the next request. Only
 * rate-limit, transient and auth failures justify benching a model; a context
 * overflow means the transcript is too big, and an unknown error is retried as-is.
 */
export const classifyFailure = (error: unknown): FailureKind => {
  const text = getErrorText(error);
  if (CONTEXT_OVERFLOW_PATTERN.test(text)) return 'context-overflow';
  if (isRateLimitError(error)) return 'rate-limit';
  if (AUTH_PATTERN.test(text)) return 'auth';
  if (TRANSIENT_PATTERN.test(text)) return 'transient';
  return 'unknown';
};

const RETRY_PHRASE_PATTERN =
  /(?:retry[\s_-]*(?:after|in)|resets?[\s_-]*in|try[\s_-]*again\s+(?:in|after))\s*[:=]?\s*([^.\n]*(?:\.\d+[^.\n]*)*)/i;
const DURATION_PAIR_PATTERN = /(\d+(?:\.\d+)?)\s*(ms|s(?:ec(?:ond)?)?s?|m(?!o)(?:in(?:ute)?)?s?|h(?:r|our)?s?|d(?:ay)?s?)?/gi;

/**
 * Parses a humanized retry phrase — "retry after 2s", "Retry in 2hr 30min", "Resets in 1 day" —
 * into milliseconds. Consecutive whitespace-separated `<number><unit>` pairs are summed so
 * compound durations resolve correctly. A bare number is trusted only as a standalone first
 * token ("retry in 90"), never as a date/version fragment ("2026-02-11"), and any intervening
 * word ("2s and 5s") ends the duration. OpenCode's Zen/Go gateway uses this wording in 429
 * bodies when it does not send a usable header.
 */
export const parseHumanizedRetryMs = (text: string): number | undefined => {
  const phraseMatch = text.match(RETRY_PHRASE_PATTERN);
  if (!phraseMatch) return undefined;
  const segment = phraseMatch[1];

  let totalMs = 0;
  let sawNumber = false;
  let scanFrom = 0; // end of the previous accepted pair; pairs must be whitespace-separated
  for (const match of segment.matchAll(DURATION_PAIR_PATTERN)) {
    const at = match.index ?? 0;
    if (!/^\s*$/.test(segment.slice(scanFrom, at))) break; // a word intervened — the duration ended
    const value = Number(match[1]);
    if (!Number.isFinite(value)) continue; // guards absurdly long digit runs parsing to Infinity
    const unit = match[2]?.toLowerCase();
    let multiplier: number;
    if (unit === 'ms') {
      multiplier = 1;
    } else if (unit?.startsWith('d')) {
      multiplier = 86_400_000;
    } else if (unit?.startsWith('h')) {
      multiplier = 3_600_000;
    } else if (unit?.startsWith('m')) {
      multiplier = 60_000;
    } else {
      if (!unit) {
        const charAfterValue = segment[at + match[1].length];
        if (sawNumber || (charAfterValue !== undefined && /[^\s)\],;.!?'"]/.test(charAfterValue))) break;
      }
      multiplier = 1_000;
    }
    sawNumber = true;
    totalMs += value * multiplier;
    scanFrom = at + match[0].length;
  }
  return sawNumber ? totalMs : undefined;
};

export const getRateLimitCooldownMs = (error: unknown, defaultCooldownMs = DEFAULT_MODEL_COOLDOWN_MS): number => {
  const parsedMs = parseHumanizedRetryMs(getErrorText(error));
  if (parsedMs === undefined) return defaultCooldownMs;
  return Math.max(1_000, Math.ceil(parsedMs));
};

export interface SuspendModelOptions {
  now?: number;
}

/** Cooldown a failure justifies, or 0 when the model should stay in rotation. */
const cooldownMsForFailure = (error: unknown): number => {
  switch (classifyFailure(error)) {
    case 'rate-limit':
      return getRateLimitCooldownMs(error);
    case 'transient':
      return TRANSIENT_FAILURE_COOLDOWN_MS;
    case 'auth':
      return AUTH_FAILURE_COOLDOWN_MS;
    default:
      return 0;
  }
};

/**
 * Bench a model slug until a failure's cooldown expires. Returns the suspension in
 * seconds, or undefined when the failure does not justify one.
 */
export const suspendModel = (
  cooldowns: Map<string, number>,
  slug: string,
  error: unknown,
  options: SuspendModelOptions = {},
): number | undefined => {
  const rawMs = cooldownMsForFailure(error);
  if (rawMs <= 0) return undefined;
  const now = options.now ?? Date.now();
  const cooldownMs = Math.min(MAX_MODEL_COOLDOWN_MS, Math.max(1_000, rawMs));
  const until = now + Math.ceil(cooldownMs / 1_000) * 1_000;
  // Never shorten a cooldown another failure already recorded: a later, milder error
  // (e.g. pi's retry of a long quota delay) must not put the model back in rotation early.
  const existing = cooldowns.get(slug);
  const effectiveUntil = existing !== undefined && existing > until ? existing : until;
  cooldowns.set(slug, effectiveUntil);
  return Math.ceil((effectiveUntil - now) / 1_000);
};

export const isModelSuspended = (cooldowns: Map<string, number>, slug: string, now = Date.now()): boolean => {
  const until = cooldowns.get(slug);
  if (until === undefined) return false;
  if (until <= now) {
    cooldowns.delete(slug);
    return false;
  }
  return true;
};
