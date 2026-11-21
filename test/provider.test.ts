import assert from 'node:assert/strict';
import test from 'node:test';
import type { Api, Message, Model } from '@earendil-works/pi-ai';
import type { ExtensionAPI, ExtensionContext, ModelRouteRequest } from '@earendil-works/pi-coding-agent';
import { buildVirtualModelDefinition, registerRouterModels, routeRouterRequest } from '../extensions/provider.ts';
import type {
  RouterConfig,
  RouterProviderActions,
  RouterProviderState,
  RoutingDecision,
  VirtualRouterState,
} from '../extensions/types.ts';

type FakeRegistry = Pick<ExtensionContext['modelRegistry'], 'find' | 'hasConfiguredAuth'>;

const makeModel = (provider: string, id: string, overrides: Partial<Model<Api>> = {}): Model<Api> =>
  ({
    provider,
    id,
    name: id,
    api: 'test-api',
    baseUrl: `https://${provider}.test`,
    reasoning: false,
    input: ['text', 'image'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200_000,
    maxTokens: 8_000,
    ...overrides,
  }) as Model<Api>;

const makeRegistry = (models: Model<Api>[], unconfigured: string[] = []): FakeRegistry => ({
  find: (provider: string, modelId: string) => models.find((model) => model.provider === provider && model.id === modelId),
  hasConfiguredAuth: (model: Model<Api>) => !unconfigured.includes(`${model.provider}/${model.id}`),
});

const asRegistry = (registry: FakeRegistry): ExtensionContext['modelRegistry'] =>
  registry as unknown as ExtensionContext['modelRegistry'];

const makeState = (
  config: RouterConfig,
  registry: FakeRegistry,
  overrides: Partial<RouterProviderState> = {},
): RouterProviderState => ({
  lastLoadedModelKeys: '',
  registeredProfiles: [],
  currentConfig: config,
  currentModelRegistry: asRegistry(registry),
  selectedProfile: 'balanced',
  routerEnabled: true,
  lastDecision: undefined,
  pinnedTierByProfile: {},
  debugEnabled: false,
  modelCooldowns: new Map(),
  lastNonRouterModel: undefined,
  lastConfigWarnings: [],
  lastBenchedFailure: undefined,
  ...overrides,
});

const noopActions: RouterProviderActions = { updateStatus: () => {}, syncThinkingLevel: () => {} };

const virtualModel = (profileName = 'balanced'): Model<Api> => makeModel('router', profileName, { api: 'pi-virtual' });

const makeRequest = (overrides: Partial<ModelRouteRequest<VirtualRouterState>> = {}): ModelRouteRequest<VirtualRouterState> => ({
  model: virtualModel(),
  thinkingLevel: 'off',
  reason: 'user',
  messages: [{ role: 'user', content: 'hello', timestamp: 1 }],
  ...overrides,
});

const toolResultMessage = (): Message => ({
  role: 'toolResult',
  toolCallId: 'call-1',
  toolName: 'read',
  content: [{ type: 'text', text: 'ok' }],
  isError: false,
  timestamp: 2,
});

/** Shared zero-usage block: these fixtures test routing, not accounting. */
const zeroUsage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const assistantError = (
  provider: string,
  id: string,
  errorMessage?: string,
  timestamp = 3,
): Extract<Message, { role: 'assistant' }> => ({
  role: 'assistant',
  content: [],
  api: 'test-api',
  provider,
  model: id,
  usage: zeroUsage,
  stopReason: 'error',
  ...(errorMessage ? { errorMessage } : {}),
  timestamp,
});

const userMessage = (): Message => ({ role: 'user', content: 'hello', timestamp: 1 });

const assistantOk = (provider: string, id: string, timestamp = 4): Extract<Message, { role: 'assistant' }> => ({
  role: 'assistant',
  content: [],
  api: 'test-api',
  provider,
  model: id,
  usage: zeroUsage,
  stopReason: 'stop',
  timestamp,
});

const imageMessage = (): Message => ({
  role: 'user',
  content: [{ type: 'image', data: 'x', mimeType: 'image/png' }],
  timestamp: 1,
});

const imageToolResult = (): Message => ({
  role: 'toolResult',
  toolCallId: 'call-image',
  toolName: 'read',
  content: [{ type: 'image', data: 'x', mimeType: 'image/png' }],
  isError: false,
  timestamp: 2,
});

const makeDecision = (overrides: Partial<RoutingDecision> = {}): RoutingDecision => ({
  profile: 'balanced',
  tier: 'medium',
  targetProvider: 'a',
  targetModelId: 'primary',
  targetLabel: 'a/primary',
  reasoning: 'Classifier: medium work',
  thinking: 'off',
  timestamp: 1,
  lastClassifierRunToolCount: 0,
  ...overrides,
});

const balancedConfig = (models: { high?: string; medium?: string; low?: string; fallbacks?: string[] }): RouterConfig => ({
  profiles: {
    balanced: {
      ...(models.high ? { high: { models: [models.high] } } : {}),
      ...(models.medium ? { medium: { models: [models.medium, ...(models.fallbacks ?? [])] } } : {}),
      ...(models.low ? { low: { models: [models.low] } } : {}),
    },
  },
});

const fakeContext = (sessionId = 'abcdef123456', sessionName = 'my session'): ExtensionContext =>
  ({ sessionManager: { getSessionId: () => sessionId, getSessionName: () => sessionName } }) as unknown as ExtensionContext;

test('a profile advertises the union of its targets thinking levels, including max', () => {
  const registry = makeRegistry([
    makeModel('a', 'plain'),
    makeModel('b', 'deep', { reasoning: true, thinkingLevelMap: { max: 'max', xhigh: 'xhigh' } }),
  ]);
  const definition = buildVirtualModelDefinition(
    'balanced',
    { high: { models: [{ model: 'b/deep' }] }, low: { models: [{ model: 'a/plain' }] } },
    asRegistry(registry),
  );

  assert.equal(definition.provider, 'router');
  assert.equal(definition.id, 'balanced');
  assert.ok(definition.thinkingLevels?.includes('max'));
  assert.ok(definition.thinkingLevels?.includes('xhigh'));
  assert.equal(definition.contextWindow, 200_000);
});

test('a non-reasoning-only profile advertises off only', () => {
  const registry = makeRegistry([makeModel('a', 'plain')]);
  const definition = buildVirtualModelDefinition('balanced', { low: { models: ['a/plain'] } }, asRegistry(registry));
  assert.deepEqual(definition.thinkingLevels, ['off']);
});

test('each model in a tier resolves its own thinking level, else the tier default', async () => {
  const everyLevel = { off: 'off', minimal: 'minimal', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' };
  const deep = () => ({ reasoning: true, thinkingLevelMap: everyLevel });
  const registry = makeRegistry([
    makeModel('a', 'primary', deep()),
    makeModel('b', 'fallback', deep()),
    makeModel('c', 'inherits', deep()),
  ]);
  const config: RouterConfig = {
    profiles: {
      balanced: {
        medium: {
          thinking: 'medium',
          models: [{ model: 'a/primary', thinking: 'low' }, { model: 'b/fallback', thinking: 'xhigh' }, 'c/inherits'],
        },
      },
    },
  };

  // Capture the mirrored level: the footer must show the level actually sent.
  const synced: string[] = [];
  const actions: RouterProviderActions = { updateStatus: () => {}, syncThinkingLevel: (level) => synced.push(level) };
  const routeWithBenched = (benched: string[], reason: 'user' | 'direct' = 'user') =>
    routeRouterRequest(
      makeRequest({ reason }),
      undefined,
      makeState(config, registry, { modelCooldowns: new Map(benched.map((ref) => [ref, Date.now() + 60_000])) }),
      actions,
    );

  const primary = await routeWithBenched([]);
  assert.equal(primary.model.id, 'primary');
  assert.equal(primary.thinkingLevel, 'low');
  assert.equal(primary.state?.lastDecision?.isFallback, false);

  const fallback = await routeWithBenched(['a/primary']);
  assert.equal(fallback.model.id, 'fallback');
  assert.equal(fallback.thinkingLevel, 'xhigh');
  assert.equal(fallback.state?.lastDecision?.isFallback, true);

  const inherited = await routeWithBenched(['a/primary', 'b/fallback']);
  assert.equal(inherited.model.id, 'inherits');
  assert.equal(inherited.thinkingLevel, 'medium');

  // Direct requests resolve thinking from the chosen chain entry too, not the tier default.
  const direct = await routeWithBenched(['a/primary'], 'direct');
  assert.equal(direct.model.id, 'fallback');
  assert.equal(direct.thinkingLevel, 'xhigh');

  assert.deepEqual(synced, ['low', 'xhigh', 'medium']);
});

test('route picks the tier primary and clamps thinking up to what the target supports', async () => {
  const registry = makeRegistry([
    makeModel('a', 'deep', {
      reasoning: true,
      thinkingLevelMap: { off: null, minimal: null, low: null, medium: null, xhigh: null, max: null },
    }),
  ]);
  const state = makeState(balancedConfig({ medium: 'a/deep' }), registry);

  const route = await routeRouterRequest(makeRequest(), undefined, state, noopActions);

  assert.equal(route.model.provider, 'a');
  assert.equal(route.model.id, 'deep');
  // Only 'high' is supported, so a requested 'medium' clamps upward rather than off.
  assert.equal(route.thinkingLevel, 'high');
  assert.equal(state.lastDecision?.targetLabel, 'a/deep');
  assert.equal(state.lastDecision?.isFallback, false);
});

test('route skips a suspended model and falls back within the tier', async () => {
  const registry = makeRegistry([makeModel('a', 'primary'), makeModel('b', 'backup')]);
  const cooldowns = new Map([['a/primary', Date.now() + 60_000]]);
  const state = makeState(balancedConfig({ medium: 'a/primary', fallbacks: ['b/backup'] }), registry, {
    modelCooldowns: cooldowns,
  });

  const route = await routeRouterRequest(makeRequest(), undefined, state, noopActions);

  assert.equal(route.model.id, 'backup');
  assert.equal(state.lastDecision?.isFallback, true);
});

test('route ignores cooldowns when every candidate is suspended', async () => {
  const registry = makeRegistry([makeModel('a', 'primary')]);
  const cooldowns = new Map([['a/primary', Date.now() + 60_000]]);
  const state = makeState(balancedConfig({ medium: 'a/primary' }), registry, { modelCooldowns: cooldowns });

  const route = await routeRouterRequest(makeRequest(), undefined, state, noopActions);

  assert.equal(route.model.id, 'primary');
});

test('a retry skips the model that just failed and benches it', async () => {
  const registry = makeRegistry([makeModel('a', 'primary'), makeModel('b', 'backup')]);
  const state = makeState(balancedConfig({ medium: 'a/primary', fallbacks: ['b/backup'] }), registry, {
    lastDecision: makeDecision(),
  });

  const route = await routeRouterRequest(
    makeRequest({
      reason: 'retry',
      failed: {
        model: makeModel('a', 'primary'),
        thinkingLevel: 'off',
        message: assistantError('a', 'primary', 'HTTP 500 internal server error'),
      },
    }),
    undefined,
    state,
    noopActions,
  );

  assert.equal(route.model.id, 'backup');
  assert.equal(state.modelCooldowns.has('a/primary'), true);
});

test('a retry without an error message still skips the failed model', async () => {
  const registry = makeRegistry([makeModel('a', 'primary'), makeModel('b', 'backup')]);
  const state = makeState(balancedConfig({ medium: 'a/primary', fallbacks: ['b/backup'] }), registry, {
    lastDecision: makeDecision(),
  });

  const route = await routeRouterRequest(
    makeRequest({
      reason: 'retry',
      failed: { model: makeModel('a', 'primary'), thinkingLevel: 'off', message: assistantError('a', 'primary') },
    }),
    undefined,
    state,
    noopActions,
  );

  assert.equal(route.model.id, 'backup');
  // No error text means nothing to classify, so the model is not benched.
  assert.equal(state.modelCooldowns.has('a/primary'), false);
});

test('a transcript error is benched once, not again once its cooldown expires', async () => {
  const registry = makeRegistry([makeModel('a', 'primary'), makeModel('b', 'backup')]);
  const messages = [userMessage(), assistantError('a', 'primary', 'HTTP 500 internal server error')];
  const state = makeState(balancedConfig({ medium: 'a/primary', fallbacks: ['b/backup'] }), registry);

  const first = await routeRouterRequest(makeRequest({ messages }), undefined, state, noopActions);
  assert.equal(first.model.id, 'backup');
  assert.ok(state.modelCooldowns.get('a/primary'));

  // Cooldown expires: the stale error must not bench again, and the fallback keeps the lead.
  state.modelCooldowns.clear();
  const second = await routeRouterRequest(makeRequest({ messages, state: first.state }), undefined, state, noopActions);

  assert.equal(second.model.id, 'backup');
  assert.equal(state.modelCooldowns.has('a/primary'), false);
});

test('a working fallback is kept on the next turn even when the primary was never benched', async () => {
  const registry = makeRegistry([makeModel('a', 'primary'), makeModel('b', 'backup')]);
  // An unrecognised error benches nothing, so only routing memory keeps us off the primary.
  const messages = [userMessage(), assistantError('a', 'primary', 'unexpected upstream hiccup')];
  const state = makeState(balancedConfig({ medium: 'a/primary', fallbacks: ['b/backup'] }), registry);

  const first = await routeRouterRequest(makeRequest({ messages }), undefined, state, noopActions);
  assert.equal(first.model.id, 'backup');
  assert.equal(state.modelCooldowns.has('a/primary'), false);

  // The fallback answered, so the next turn sees no recent failure: only routing memory can
  // keep it off the primary.
  const next = await routeRouterRequest(
    makeRequest({ messages: [...messages, assistantOk('b', 'backup'), userMessage()], state: first.state }),
    undefined,
    state,
    noopActions,
  );

  assert.equal(next.model.id, 'backup');
});

test('a retry from a kept fallback advances to the next fallback, not the primary', async () => {
  const registry = makeRegistry([makeModel('a', 'primary'), makeModel('b', 'backup'), makeModel('c', 'last')]);
  const state = makeState(balancedConfig({ medium: 'a/primary', fallbacks: ['b/backup', 'c/last'] }), registry, {
    lastDecision: makeDecision({ targetModelId: 'backup', targetLabel: 'b/backup' }),
  });

  const route = await routeRouterRequest(
    makeRequest({
      reason: 'retry',
      failed: {
        model: makeModel('b', 'backup'),
        thinkingLevel: 'off',
        message: assistantError('b', 'backup', 'unexpected upstream hiccup'),
      },
    }),
    undefined,
    state,
    noopActions,
  );

  assert.equal(route.model.id, 'last');
});

test('a remembered model that its tier no longer lists does not lead the chain', async () => {
  const registry = makeRegistry([makeModel('a', 'primary'), makeModel('c', 'removed')]);
  const state = makeState(balancedConfig({ medium: 'a/primary' }), registry, {
    // Still resolvable and credentialed, but absent from the tier's configured chain.
    lastDecision: makeDecision({ targetModelId: 'removed', targetLabel: 'c/removed' }),
  });

  const route = await routeRouterRequest(makeRequest(), undefined, state, noopActions);

  assert.equal(route.model.id, 'primary');
});

test('a context overflow does not move a non-retry request off the model', async () => {
  const registry = makeRegistry([makeModel('a', 'primary'), makeModel('b', 'backup')]);
  const messages = [userMessage(), assistantError('a', 'primary', 'prompt is too long: 250000 tokens')];
  const state = makeState(balancedConfig({ medium: 'a/primary', fallbacks: ['b/backup'] }), registry);

  const route = await routeRouterRequest(makeRequest({ messages }), undefined, state, noopActions);

  assert.equal(route.model.id, 'primary');
});

test('a continuation keeps the remembered tier instead of reclassifying', async () => {
  const registry = makeRegistry([makeModel('a', 'deep'), makeModel('b', 'cheap', { contextWindow: 100_000 })]);
  const state = makeState(balancedConfig({ high: 'a/deep', low: 'b/cheap' }), registry, {
    lastDecision: makeDecision({
      tier: 'high',
      targetModelId: 'deep',
      targetLabel: 'a/deep',
      reasoning: 'Classifier: architecture work',
    }),
  });

  const route = await routeRouterRequest(
    makeRequest({ reason: 'continuation', messages: [toolResultMessage()] }),
    undefined,
    state,
    noopActions,
  );

  assert.equal(route.model.id, 'deep');
  assert.equal(state.lastDecision?.tier, 'high');
});

test('the Google thinking lock stays on the remembered model even when the primary is available', async () => {
  const registry = makeRegistry([makeModel('a', 'primary'), makeModel('google', 'gemini', { reasoning: true })]);
  const state = makeState(balancedConfig({ medium: 'a/primary' }), registry, {
    lastDecision: makeDecision({
      targetProvider: 'google',
      targetModelId: 'gemini',
      targetLabel: 'google/gemini',
      thinking: 'high',
    }),
  });

  const route = await routeRouterRequest(
    makeRequest({ reason: 'continuation', messages: [userMessage(), toolResultMessage()] }),
    undefined,
    state,
    noopActions,
  );

  assert.equal(route.model.provider, 'google');
  assert.equal(route.model.id, 'gemini');
});

test('a direct request reuses the remembered model and leaves routing state untouched', async () => {
  const registry = makeRegistry([makeModel('a', 'deep')]);
  const remembered = makeDecision({
    tier: 'high',
    targetModelId: 'deep',
    targetLabel: 'a/deep',
    reasoning: 'Classifier: architecture work',
  });
  const state = makeState(balancedConfig({ high: 'a/deep' }), registry, { lastDecision: remembered });

  const route = await routeRouterRequest(makeRequest({ reason: 'direct' }), undefined, state, noopActions);

  assert.equal(route.model.id, 'deep');
  assert.equal(route.state, undefined);
  assert.equal(state.lastDecision, remembered);
});

test('a direct request with an image skips a text-only model', async () => {
  const registry = makeRegistry([makeModel('a', 'text-only', { input: ['text'] }), makeModel('b', 'vision')]);
  const state = makeState(balancedConfig({ medium: 'a/text-only', fallbacks: ['b/vision'] }), registry);

  const route = await routeRouterRequest(
    makeRequest({ reason: 'direct', messages: [imageMessage()] }),
    undefined,
    state,
    noopActions,
  );

  assert.equal(route.model.id, 'vision');
});

test('the tier thinking level wins and is mirrored into pi', async () => {
  const synced: string[] = [];
  const registry = makeRegistry([makeModel('a', 'deep', { reasoning: true, thinkingLevelMap: { max: 'max' } })]);
  const state = makeState(balancedConfig({ medium: 'a/deep' }), registry);
  const actions: RouterProviderActions = {
    updateStatus: () => {},
    syncThinkingLevel: (level) => synced.push(level),
  };

  const route = await routeRouterRequest(makeRequest({ thinkingLevel: 'max' }), undefined, state, actions);

  // The manual session level is ignored; the tier's level is routed and mirrored.
  assert.equal(route.thinkingLevel, 'medium');
  assert.deepEqual(synced, ['medium']);
});

test('a model without configured credentials is skipped', async () => {
  const registry = makeRegistry([makeModel('a', 'primary'), makeModel('b', 'backup')], ['a/primary']);
  const state = makeState(balancedConfig({ medium: 'a/primary', fallbacks: ['b/backup'] }), registry);

  const route = await routeRouterRequest(makeRequest(), undefined, state, noopActions);

  assert.equal(route.model.id, 'backup');
});

test('an image forces a target that accepts image input', async () => {
  const registry = makeRegistry([makeModel('a', 'text-only', { input: ['text'] }), makeModel('b', 'vision')]);
  const state = makeState(balancedConfig({ medium: 'a/text-only', fallbacks: ['b/vision'] }), registry);

  const route = await routeRouterRequest(makeRequest({ messages: [imageMessage()] }), undefined, state, noopActions);

  assert.equal(route.model.id, 'vision');
});

test('routing state is only persisted when something routing-relevant changed', async () => {
  const registry = makeRegistry([makeModel('a', 'deep')]);
  const config = balancedConfig({ medium: 'a/deep' });
  const state = makeState(config, registry);

  const first = await routeRouterRequest(makeRequest(), undefined, state, noopActions);
  assert.ok(first.state);

  const second = await routeRouterRequest(makeRequest({ state: first.state }), undefined, state, noopActions);
  assert.equal(second.state, undefined);
});

test('registration registers each profile once and unregisters removed profiles', () => {
  const registry = makeRegistry([makeModel('a', 'deep'), makeModel('b', 'cheap')]);
  const state = makeState(balancedConfig({ high: 'a/deep', low: 'b/cheap' }), registry);
  const registered: string[] = [];
  const unregistered: string[] = [];
  const pi = {
    registerVirtualModel: (definition: { provider: string; id: string }) =>
      registered.push(`${definition.provider}/${definition.id}`),
    unregisterVirtualModel: (provider: string, id: string) => unregistered.push(`${provider}/${id}`),
  } as unknown as ExtensionAPI;

  registerRouterModels(pi, state, noopActions);
  assert.deepEqual(registered, ['router/balanced']);

  registerRouterModels(pi, state, noopActions);
  assert.deepEqual(registered, ['router/balanced']);

  const withoutProfiles: RouterProviderState = {
    ...state,
    currentConfig: { profiles: {} },
    lastLoadedModelKeys: state.lastLoadedModelKeys,
    registeredProfiles: [...state.registeredProfiles],
  };
  registerRouterModels(pi, withoutProfiles, noopActions);
  assert.deepEqual(unregistered, ['router/balanced']);
});

test('routing rejects an unknown profile', async () => {
  const registry = makeRegistry([makeModel('a', 'deep')]);
  const state = makeState(balancedConfig({ medium: 'a/deep' }), registry);

  await assert.rejects(
    () => routeRouterRequest(makeRequest({ model: virtualModel('missing') }), undefined, state, noopActions),
    /Unknown router profile: missing/,
  );
});

test('routing rejects a request when the model registry is unavailable', async () => {
  const state: RouterProviderState = {
    ...makeState(balancedConfig({ medium: 'a/deep' }), makeRegistry([makeModel('a', 'deep')])),
    currentModelRegistry: undefined,
  };

  await assert.rejects(() => routeRouterRequest(makeRequest(), undefined, state, noopActions), /registry is unavailable/);
});

test('routing rejects a request when no configured model is resolvable', async () => {
  const registry = makeRegistry([]);
  const state = makeState(balancedConfig({ medium: 'a/missing', fallbacks: ['b/also-missing'] }), registry);

  await assert.rejects(() => routeRouterRequest(makeRequest(), undefined, state, noopActions), /No usable model/);
});

test('a direct request skips a benched low tier and escalates to the next tier', async () => {
  const registry = makeRegistry([makeModel('a', 'low'), makeModel('a', 'mid'), makeModel('a', 'high')]);
  const state = makeState(
    {
      profiles: {
        balanced: {
          low: { models: ['a/low'] },
          medium: { models: ['a/mid'] },
          high: { models: ['a/high'] },
        },
      },
    },
    registry,
    {
      lastDecision: makeDecision({ tier: 'low', targetProvider: 'a', targetModelId: 'low', targetLabel: 'a/low' }),
      modelCooldowns: new Map([['a/low', Date.now() + 60_000]]),
    },
  );

  const route = await routeRouterRequest(makeRequest({ reason: 'direct' }), undefined, state, noopActions);

  // Ascending escalation (low -> medium -> high); the old order would have picked high.
  assert.equal(route.model.id, 'mid');
});

test('a direct request falls back to a benched model when nothing else can serve it', async () => {
  const registry = makeRegistry([makeModel('a', 'low')]);
  const state = makeState({ profiles: { balanced: { medium: { models: ['a/low'] } } } }, registry, {
    lastDecision: makeDecision({ tier: 'medium', targetProvider: 'a', targetModelId: 'low', targetLabel: 'a/low' }),
    modelCooldowns: new Map([['a/low', Date.now() + 60_000]]),
  });

  const route = await routeRouterRequest(makeRequest({ reason: 'direct' }), undefined, state, noopActions);

  assert.equal(route.model.id, 'low');
});

test('a direct request rejects when no configured model is resolvable', async () => {
  const registry = makeRegistry([]);
  const state = makeState(balancedConfig({ medium: 'a/missing' }), registry);

  await assert.rejects(
    () => routeRouterRequest(makeRequest({ reason: 'direct' }), undefined, state, noopActions),
    /no routed model with configured credentials/,
  );
});

test('a malformed persisted tier is sanitized instead of crashing routing', async () => {
  const registry = makeRegistry([makeModel('a', 'primary')]);
  const state = makeState(balancedConfig({ medium: 'a/primary' }), registry);
  const malformed = {
    pinByProfile: { balanced: 'ultra' },
    lastDecision: { ...makeDecision(), tier: 'ultra' },
  } as unknown as VirtualRouterState;

  const route = await routeRouterRequest(makeRequest({ state: malformed }), undefined, state, noopActions);

  assert.equal(route.model.id, 'primary');
  assert.equal(route.state?.lastDecision?.tier, 'medium');
});

test('a pin set before a retry wins over retry stickiness', async () => {
  const registry = makeRegistry([makeModel('a', 'deep'), makeModel('a', 'primary')]);
  const state = makeState(balancedConfig({ high: 'a/deep', medium: 'a/primary' }), registry, {
    lastDecision: makeDecision(),
    pinnedTierByProfile: { balanced: 'high' },
  });

  const route = await routeRouterRequest(makeRequest({ reason: 'retry' }), undefined, state, noopActions);

  assert.equal(route.model.id, 'deep');
  assert.equal(state.lastDecision?.tier, 'high');
});

test('a later transcript failure with identical text benches the model again', async () => {
  const registry = makeRegistry([makeModel('a', 'primary'), makeModel('b', 'backup')]);
  const state = makeState(balancedConfig({ medium: 'a/primary', fallbacks: ['b/backup'] }), registry);
  const failure = (timestamp: number) => ({
    messages: [userMessage(), assistantError('a', 'primary', 'HTTP 500 internal server error', timestamp)],
  });

  const first = await routeRouterRequest(makeRequest(failure(3)), undefined, state, noopActions);
  assert.equal(first.model.id, 'backup');
  state.modelCooldowns.clear();

  const second = await routeRouterRequest(makeRequest(failure(99)), undefined, state, noopActions);
  assert.equal(second.model.id, 'backup');
  assert.equal(state.modelCooldowns.has('a/primary'), true);
});

test('the Google lock rejects when the locked model is unavailable', async () => {
  const registry = makeRegistry([makeModel('a', 'primary')]);
  const remembered = makeDecision({
    targetProvider: 'google',
    targetModelId: 'gemini',
    targetLabel: 'google/gemini',
    thinking: 'high',
  });
  const state = makeState(balancedConfig({ medium: 'a/primary' }), registry, { lastDecision: remembered });

  await assert.rejects(
    () =>
      routeRouterRequest(
        makeRequest({ reason: 'continuation', messages: [userMessage(), toolResultMessage()] }),
        undefined,
        state,
        noopActions,
      ),
    /requires google\/gemini, which is unavailable/,
  );
});

test('an image in a tool result still restricts routing to vision models', async () => {
  const registry = makeRegistry([makeModel('a', 'text-only', { input: ['text'] }), makeModel('b', 'vision')]);
  const state = makeState(balancedConfig({ medium: 'a/text-only', fallbacks: ['b/vision'] }), registry);

  const route = await routeRouterRequest(
    makeRequest({ messages: [userMessage(), imageToolResult()] }),
    undefined,
    state,
    noopActions,
  );

  assert.equal(route.model.id, 'vision');
});

test('pins stay independent per profile', async () => {
  const registry = makeRegistry([makeModel('a', 'large'), makeModel('b', 'cheap')]);
  const state = makeState(
    {
      profiles: {
        balanced: { high: { models: ['a/large'] }, medium: { models: ['b/cheap'] } },
        cheap: { low: { models: ['b/cheap'] } },
      },
    },
    registry,
    { pinnedTierByProfile: { cheap: 'low' } },
  );

  const route = await routeRouterRequest(makeRequest(), undefined, state, noopActions);

  // The cheap profile's pin must not leak into balanced.
  assert.equal(route.model.id, 'cheap');
  assert.equal(state.lastDecision?.tier, 'medium');
});

test('a direct request prefers the pinned tier over the remembered tier', async () => {
  const registry = makeRegistry([makeModel('a', 'large'), makeModel('a', 'primary')]);
  const state = makeState(balancedConfig({ high: 'a/large', medium: 'a/primary' }), registry, {
    lastDecision: makeDecision(),
    pinnedTierByProfile: { balanced: 'high' },
  });

  const route = await routeRouterRequest(makeRequest({ reason: 'direct' }), undefined, state, noopActions);

  assert.equal(route.model.id, 'large');
});
