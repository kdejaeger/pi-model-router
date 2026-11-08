import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AUTH_FAILURE_COOLDOWN_MS,
  DEFAULT_MODEL_COOLDOWN_MS,
  MAX_MODEL_COOLDOWN_MS,
  TRANSIENT_FAILURE_COOLDOWN_MS,
  classifyFailure,
  getRateLimitCooldownMs,
  isModelSuspended,
  isRateLimitError,
  parseHumanizedRetryMs,
  suspendModel,
} from '../extensions/failover.ts';

test('rate-limited model slugs stay out of routing until their cooldown expires', () => {
  const cooldowns = new Map<string, number>();
  const now = 1_000_000;

  assert.equal(isRateLimitError(new Error('HTTP 429: too many requests')), true);
  assert.equal(isRateLimitError(new Error('GoUsageLimitError: monthly usage limit reached')), true);
  assert.equal(isRateLimitError(new Error('provider returned 503')), false);

  const suspendedFor = suspendModel(cooldowns, 'provider-a/model-a', new Error('429 rate limit exceeded; retry after 2s'), {
    now,
  });
  assert.equal(suspendedFor, 2);
  assert.equal(isModelSuspended(cooldowns, 'provider-a/model-a', now + 1_999), true);
  assert.equal(isModelSuspended(cooldowns, 'provider-a/model-a', now + 2_000), false);

  const defaultSuspension = suspendModel(cooldowns, 'provider-b/model-b', 'rate limit exceeded', { now });
  assert.equal(defaultSuspension, DEFAULT_MODEL_COOLDOWN_MS / 1_000);
});

test('transient, auth and quota failures each bench a model for their own cooldown', () => {
  const cooldowns = new Map<string, number>();
  const now = 1_000_000;

  assert.equal(
    suspendModel(cooldowns, 'a/transient', 'HTTP 500 internal server error', { now }),
    TRANSIENT_FAILURE_COOLDOWN_MS / 1_000,
  );
  assert.equal(suspendModel(cooldowns, 'a/auth', 'HTTP 404 model not found', { now }), AUTH_FAILURE_COOLDOWN_MS / 1_000);
  assert.equal(suspendModel(cooldowns, 'a/quota', 'monthly usage limit reached', { now }), DEFAULT_MODEL_COOLDOWN_MS / 1_000);
});

test('a request timeout uses the five-minute default suspension', () => {
  const cooldowns = new Map<string, number>();
  const now = 1_000_000;

  assert.equal(DEFAULT_MODEL_COOLDOWN_MS, 5 * 60_000);
  assert.equal(
    suspendModel(cooldowns, 'opencode-go/deepseek-v4.1-flash', new Error('Request timed out.'), { now }),
    DEFAULT_MODEL_COOLDOWN_MS / 1_000,
  );
});

test('a context overflow or an unknown error never benches the model', () => {
  const cooldowns = new Map<string, number>();
  assert.equal(suspendModel(cooldowns, 'a/context', 'context length exceeded: maximum context is 200000 tokens'), undefined);
  assert.equal(suspendModel(cooldowns, 'a/unknown', 'something odd happened'), undefined);
  assert.equal(cooldowns.size, 0);
});

test('failure classification distinguishes overflow, rate limits, auth and transport errors', () => {
  assert.equal(classifyFailure(new Error('prompt is too long for this model')), 'context-overflow');
  assert.equal(classifyFailure(new Error('HTTP 429 slow down')), 'rate-limit');
  assert.equal(classifyFailure(new Error('HTTP 401 unauthorized')), 'auth');
  assert.equal(classifyFailure(new Error('HTTP 501 not implemented')), 'transient');
  assert.equal(classifyFailure(new Error('fetch failed: ECONNRESET')), 'transient');
  assert.equal(classifyFailure(new Error('unexpected')), 'unknown');
});

test('parseHumanizedRetryMs handles compound and unitless durations', () => {
  assert.equal(parseHumanizedRetryMs('Rate limited. Retry after 2s'), 2_000);
  assert.equal(parseHumanizedRetryMs('Resets in 2 hr 30 min'), 9_000_000);
  assert.equal(parseHumanizedRetryMs('try again in 90'), 90_000);
  assert.equal(parseHumanizedRetryMs('retry after 500ms'), 500);
  assert.equal(parseHumanizedRetryMs('retry in 2s and 5s'), 2_000);
  assert.equal(parseHumanizedRetryMs('quota exhausted on 2026-02-11'), undefined);
  assert.equal(parseHumanizedRetryMs('resets in 1 day'), 86_400_000);
  assert.equal(parseHumanizedRetryMs('nothing to see here'), undefined);
});

test('a sub-second delay is clamped to one second of cooldown', () => {
  assert.equal(getRateLimitCooldownMs(new Error('rate limited, retry after 0')), 1_000);
  assert.equal(getRateLimitCooldownMs(new Error('rate limited, retry after 500ms')), 1_000);
});

test('the cooldown parsed from the failure text is capped for multi-day quota windows', () => {
  const cooldowns = new Map<string, number>();
  const seconds = suspendModel(cooldowns, 'a/quota', 'out of budget, resets in 2 days');
  assert.equal(seconds, MAX_MODEL_COOLDOWN_MS / 1_000);
});

test('a later failure never shortens an existing cooldown', () => {
  const cooldowns = new Map<string, number>();
  const now = 1_000_000;
  suspendModel(cooldowns, 'a/model', 'rate limited, retry after 600s', { now });
  const until = cooldowns.get('a/model');
  assert.ok(until !== undefined);

  const seconds = suspendModel(cooldowns, 'a/model', 'HTTP 500 internal server error', { now });

  assert.equal(cooldowns.get('a/model'), until);
  assert.equal(seconds, 600);
});

test('getRateLimitCooldownMs falls back to the default when no duration is stated', () => {
  assert.equal(getRateLimitCooldownMs(new Error('rate limited')), DEFAULT_MODEL_COOLDOWN_MS);
  assert.equal(getRateLimitCooldownMs(new Error('rate limited, retry after 3s')), 3_000);
});
