import assert from 'node:assert/strict';
import test from 'node:test';
import type { AssistantMessageEventStream, Context, Message, Model } from '@earendil-works/pi-ai';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { runClassifier, shouldRunClassifier } from '../extensions/routing.ts';
import { AUTH_FAILURE_COOLDOWN_MS, DEFAULT_MODEL_COOLDOWN_MS, isModelSuspended } from '../extensions/failover.ts';
import type { RouterConfig, RoutingDecision } from '../extensions/types.ts';

const model = (id = 'classifier'): Model<'test-api'> =>
  ({
    provider: 'a',
    id,
    name: id,
    api: 'test-api',
    baseUrl: 'https://a.test',
    reasoning: false,
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200_000,
    maxTokens: 8_000,
  }) as unknown as Model<'test-api'>;

const context: Context = { messages: [{ role: 'user', content: 'hello', timestamp: 1 }] };

const config: RouterConfig = { profiles: {}, classifierModels: ['a/classifier'] };

const ctx = {
  ui: { notify: () => {} },
  sessionManager: { getSessionId: () => 'session-1', getSessionName: () => 'test' },
} as unknown as ExtensionContext;

const failingRegistry = (errorMessage: string): ExtensionContext['modelRegistry'] =>
  ({
    find: () => model(),
    hasConfiguredAuth: () => true,
    streamSimple: () =>
      (async function* () {
        yield { type: 'error', error: { errorMessage } };
      })() as unknown as AssistantMessageEventStream,
  }) as unknown as ExtensionContext['modelRegistry'];

test('a classifier rate-limit failure benches the model', async () => {
  const cooldowns = new Map<string, number>();
  const before = Date.now();

  const result = await runClassifier(config, failingRegistry('HTTP 429 rate limited'), context, undefined, cooldowns, ctx);

  assert.equal(result, undefined);
  assert.equal(isModelSuspended(cooldowns, 'a/classifier'), true);
  const until = cooldowns.get('a/classifier');
  assert.ok(
    until !== undefined && until >= before + DEFAULT_MODEL_COOLDOWN_MS && until <= before + DEFAULT_MODEL_COOLDOWN_MS + 1_000,
  );
});

test('a classifier auth failure benches the model instead of retrying every trigger', async () => {
  const cooldowns = new Map<string, number>();
  const before = Date.now();

  const result = await runClassifier(config, failingRegistry('HTTP 401 unauthorized'), context, undefined, cooldowns, ctx);

  assert.equal(result, undefined);
  assert.equal(isModelSuspended(cooldowns, 'a/classifier'), true);
  const until = cooldowns.get('a/classifier');
  assert.ok(
    until !== undefined && until >= before + AUTH_FAILURE_COOLDOWN_MS && until <= before + AUTH_FAILURE_COOLDOWN_MS + 1_000,
  );
});

const toolMessages = (count: number, isError = false): Context['messages'] => [
  { role: 'user', content: 'go', timestamp: 1 },
  ...Array.from(
    { length: count },
    (_, index): Message => ({
      role: 'toolResult',
      toolCallId: `call-${index}`,
      toolName: 'read',
      content: [{ type: 'text', text: 'ok' }],
      isError,
      timestamp: index + 2,
    }),
  ),
];

const gatingConfig: RouterConfig = {
  profiles: {},
  classifierRunOnceAfterToolCount: 5,
  classifierRunAfterToolFailures: 3,
  classifierInterval: 15,
};

const decision = (lastClassifierRunToolCount: number): RoutingDecision => ({
  profile: 'balanced',
  tier: 'medium',
  targetProvider: 'a',
  targetModelId: 'primary',
  targetLabel: 'a/primary',
  reasoning: 'Classifier: medium work',
  thinking: 'medium',
  timestamp: 1,
  lastClassifierRunToolCount,
});

test('classifier gating follows user turns and the configured tool triggers', () => {
  const userContext: Context = { messages: [{ role: 'user', content: 'hello', timestamp: 1 }] };

  assert.equal(shouldRunClassifier(gatingConfig, userContext, undefined, false, 0), true);
  assert.equal(shouldRunClassifier(gatingConfig, { messages: toolMessages(4) }, undefined, true, 4), false);
  assert.equal(shouldRunClassifier(gatingConfig, { messages: toolMessages(5) }, undefined, true, 5), true);
  assert.equal(shouldRunClassifier(gatingConfig, { messages: toolMessages(5) }, decision(5), true, 5), false);
  assert.equal(shouldRunClassifier(gatingConfig, { messages: toolMessages(15) }, decision(5), true, 15), true);
  assert.equal(shouldRunClassifier(gatingConfig, { messages: toolMessages(3, true) }, undefined, true, 3), true);
  const mixedFailures: Context = {
    messages: [
      { role: 'user', content: 'go', timestamp: 1 },
      {
        role: 'toolResult',
        toolCallId: 'a',
        toolName: 'read',
        content: [{ type: 'text', text: 'ok' }],
        isError: true,
        timestamp: 2,
      },
      {
        role: 'toolResult',
        toolCallId: 'b',
        toolName: 'read',
        content: [{ type: 'text', text: 'ok' }],
        isError: false,
        timestamp: 3,
      },
      {
        role: 'toolResult',
        toolCallId: 'c',
        toolName: 'read',
        content: [{ type: 'text', text: 'ok' }],
        isError: true,
        timestamp: 4,
      },
    ],
  };
  // Only consecutive failures count; a success resets the streak.
  assert.equal(shouldRunClassifier(gatingConfig, mixedFailures, undefined, true, 3), false);
  assert.equal(
    shouldRunClassifier(
      { ...gatingConfig, classifierRunOnceAfterToolCount: 0, classifierInterval: 0 },
      { messages: toolMessages(20) },
      undefined,
      true,
      20,
    ),
    false,
  );
});

test('classifier falls back when every configured model fails', async () => {
  const cooldowns = new Map<string, number>();
  const multiConfig: RouterConfig = { profiles: {}, classifierModels: ['a/one', 'a/two'] };
  const registry = {
    find: (provider: string, id: string) => (provider === 'a' ? model(id) : undefined),
    hasConfiguredAuth: () => true,
    streamSimple: () =>
      (async function* () {
        yield { type: 'error', error: { errorMessage: 'HTTP 503 overloaded' } };
      })() as unknown as AssistantMessageEventStream,
  } as unknown as ExtensionContext['modelRegistry'];

  const result = await runClassifier(multiConfig, registry, context, undefined, cooldowns, ctx);

  assert.equal(result, undefined);
  assert.equal(isModelSuspended(cooldowns, 'a/one'), true);
  assert.equal(isModelSuspended(cooldowns, 'a/two'), true);
});
