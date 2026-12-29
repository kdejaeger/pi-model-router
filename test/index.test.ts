import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Api, Model } from '@earendil-works/pi-ai';
import {
  VIRTUAL_MODEL_STATE_ENTRY,
  type ExtensionAPI,
  type ExtensionContext,
  type ModelRoute,
  type ModelRouteRequest,
  type VirtualModelDefinition,
} from '@earendil-works/pi-coding-agent';
import registerExtension from '../extensions/index.ts';
import type { VirtualRouterState } from '../extensions/types.ts';

type Handler = (event: unknown, ctx: ExtensionContext) => unknown;

/** pi calls `route(request)`; the extension registers a two-argument closure. */
type RegisteredDefinition = Omit<VirtualModelDefinition<VirtualRouterState>, 'route'> & {
  route: (request: ModelRouteRequest<VirtualRouterState>, ctx?: ExtensionContext) => Promise<ModelRoute<VirtualRouterState>>;
};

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

const virtualModel = (profileName: string): Model<Api> => makeModel('router', profileName, { api: 'pi-virtual' });

const CONFIG = {
  profiles: {
    balanced: {
      high: { thinking: 'high', models: ['a/large'] },
      medium: { thinking: 'medium', models: ['a/primary'] },
      low: { thinking: 'low', models: ['a/small'] },
    },
    orx: {
      high: { thinking: 'high', models: ['openrouter/vendor/large'] },
      medium: { thinking: 'medium', models: ['openrouter/vendor/model'] },
      low: { thinking: 'low', models: ['openrouter/vendor/small'] },
    },
    oc: {
      high: { thinking: 'high', models: ['opencode-go/model'] },
      medium: { thinking: 'medium', models: ['opencode-go/model'] },
      low: { thinking: 'low', models: ['opencode-go/model'] },
    },
  },
  contextThresholdPercentOverrides: { 'a/primary': 10 },
};

const MODELS = [
  makeModel('a', 'large', { reasoning: true }),
  makeModel('a', 'primary', { reasoning: true }),
  makeModel('a', 'small', { reasoning: true }),
  makeModel('openrouter', 'vendor/model', { reasoning: true }),
  makeModel('openrouter', 'vendor/large', { reasoning: true }),
  makeModel('openrouter', 'vendor/small', { reasoning: true }),
  makeModel('opencode-go', 'model', { reasoning: true }),
];

const decision = (
  overrides: Partial<VirtualRouterState['lastDecision']> = {},
): NonNullable<VirtualRouterState['lastDecision']> => ({
  profile: 'balanced',
  tier: 'medium',
  targetProvider: 'a',
  targetModelId: 'primary',
  targetLabel: 'a/primary',
  reasoning: 'Classifier: medium work',
  thinking: 'medium',
  timestamp: 1,
  ...overrides,
});

const stateEntry = (state: VirtualRouterState): unknown => ({
  type: 'custom',
  customType: VIRTUAL_MODEL_STATE_ENTRY,
  data: { provider: 'router', modelId: 'balanced', state },
});

interface HarnessOptions {
  state?: VirtualRouterState;
  activeProfile?: string;
  usagePercent?: number;
  compactionEnabled?: boolean;
  idle?: boolean;
}

const setupExtension = (options: HarnessOptions = {}) => {
  const agentDir = mkdtempSync(join(tmpdir(), 'router-agent-'));
  const projectDir = mkdtempSync(join(tmpdir(), 'router-project-'));
  writeFileSync(join(agentDir, 'model-router.json'), JSON.stringify(CONFIG));

  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;

  const handlers = new Map<string, Handler[]>();
  const commands = new Map<string, { handler?: (args: string, ctx: ExtensionContext) => Promise<void> }>();
  const registered = new Map<string, RegisteredDefinition>();
  const entries: unknown[] = [];
  const notifications: { message: string; level: string }[] = [];
  const statuses: string[] = [];
  const setModelCalls: Model<Api>[] = [];
  const thinkingLevels: string[] = [];
  const branch: unknown[] = options.state ? [stateEntry(options.state)] : [];
  const settings = {
    usagePercent: options.usagePercent ?? 10,
    compactionEnabled: options.compactionEnabled ?? true,
    idle: options.idle ?? true,
    compactionCalls: 0,
  };

  const activeModel = options.activeProfile ? virtualModel(options.activeProfile) : MODELS[1];

  const pi = {
    registerCommand: (name: string, command: { handler?: (args: string, ctx: ExtensionContext) => Promise<void> }) => {
      commands.set(name, command);
    },
    on: (event: string, handler: Handler) => {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
      return () => {};
    },
    appendEntry: (customType: string, data: unknown) => {
      entries.push({ type: 'custom', customType, data });
    },
    registerVirtualModel: (definition: VirtualModelDefinition<VirtualRouterState>) => {
      registered.set(definition.id, definition as RegisteredDefinition);
    },
    unregisterVirtualModel: (_provider: string, id: string) => {
      registered.delete(id);
    },
    setModel: async (model: Model<Api>) => {
      setModelCalls.push(model);
      return true;
    },
    getSettings: () => ({ compaction: { enabled: settings.compactionEnabled } }),
    setThinkingLevel: (level: string) => {
      thinkingLevels.push(level);
    },
  } as unknown as ExtensionAPI;

  const context = {
    cwd: projectDir,
    model: activeModel,
    modelRegistry: {
      find: (provider: string, id: string) =>
        provider === 'router' ? virtualModel(id) : MODELS.find((model) => model.provider === provider && model.id === id),
      hasConfiguredAuth: () => true,
    },
    sessionManager: {
      getBranch: () => branch,
      getSessionId: () => 'abcdef123456',
      getSessionName: () => 'session one',
    },
    ui: {
      notify: (message: string, level: string) => notifications.push({ message, level }),
      setStatus: (_key: string, value: string) => statuses.push(value),
      setHiddenThinkingLabel: () => {},
      theme: { fg: (_token: string, text: string) => text },
    },
    isIdle: () => settings.idle,
    getContextUsage: () => ({ tokens: 0, contextWindow: 200_000, percent: settings.usagePercent }),
    compact: () => {
      settings.compactionCalls += 1;
    },
  };
  const ctx = context as unknown as ExtensionContext;

  registerExtension(pi);

  const emit = async (type: string, payload: unknown = {}) => {
    // pi updates the session model before emitting model_select.
    if (type === 'model_select') context.model = (payload as { model: Model<Api> }).model;
    let result: unknown;
    for (const handler of handlers.get(type) ?? []) result = await handler(payload, ctx);
    return result;
  };

  const route = async (profileName: string, options: { state?: VirtualRouterState; reason?: 'user' | 'direct' } = {}) => {
    const definition = registered.get(profileName);
    assert.ok(definition, `profile ${profileName} is registered`);
    return definition.route(
      {
        model: virtualModel(profileName),
        thinkingLevel: 'medium',
        reason: options.reason ?? 'user',
        messages: [{ role: 'user', content: 'hello', timestamp: 1 }],
        state: options.state,
      },
      ctx,
    );
  };

  const cleanup = () => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(projectDir, { recursive: true, force: true });
  };

  return {
    emit,
    route,
    registered,
    commands,
    ctx,
    entries,
    notifications,
    statuses,
    setModelCalls,
    thinkingLevels,
    branch,
    settings,
    cleanup,
  };
};

test('session_start registers profiles and restores the branch pin', async (t) => {
  const harness = setupExtension({
    activeProfile: 'balanced',
    state: {
      pinByProfile: { balanced: 'low' },
      lastDecision: {
        profile: 'balanced',
        tier: 'high',
        targetProvider: 'a',
        targetModelId: 'large',
        targetLabel: 'a/large',
        reasoning: 'Classifier: heavy work',
        thinking: 'high',
        timestamp: 1,
      },
    },
  });
  t.after(harness.cleanup);

  await harness.emit('session_start');

  assert.deepEqual([...harness.registered.keys()].sort(), ['balanced', 'oc', 'orx']);
  assert.equal(harness.setModelCalls.at(-1)?.id, 'balanced');

  const routed = await harness.route('balanced');
  assert.equal(`${routed.model.provider}/${routed.model.id}`, 'a/small');
  assert.equal(routed.thinkingLevel, 'low');
  assert.deepEqual(harness.thinkingLevels, ['low']);
});

test('model_select disables the router, records the model and persists it', async (t) => {
  const harness = setupExtension({ activeProfile: 'balanced', state: { pinByProfile: {} } });
  t.after(harness.cleanup);

  await harness.emit('session_start');
  const modelsSetBefore = harness.setModelCalls.length;

  await harness.emit('model_select', { model: MODELS[1], previousModel: virtualModel('balanced'), source: 'set' });

  assert.equal(harness.setModelCalls.length, modelsSetBefore, 'model_select must not re-set the model');
  const persisted = harness.entries.at(-1) as { data: { state: VirtualRouterState } };
  assert.equal(persisted.data.state.lastNonRouterModel, 'a/primary');
  assert.match(String(harness.statuses.at(-1)), /off/);
});

test('agent_settled compacts only when pi allows it and usage is above the threshold', async (t) => {
  const harness = setupExtension({ activeProfile: 'balanced', usagePercent: 95 });
  t.after(harness.cleanup);

  await harness.emit('session_start');

  await harness.emit('agent_settled');
  assert.equal(harness.settings.compactionCalls, 1);

  harness.settings.compactionEnabled = false;
  await harness.emit('agent_settled');
  assert.equal(harness.settings.compactionCalls, 1, 'pi compaction disabled');

  harness.settings.compactionEnabled = true;
  harness.settings.usagePercent = 50;
  await harness.emit('agent_settled');
  assert.equal(harness.settings.compactionCalls, 1, 'below threshold');

  harness.settings.usagePercent = 95;
  harness.settings.idle = false;
  await harness.emit('agent_settled');
  assert.equal(harness.settings.compactionCalls, 1, 'agent is busy');
});

test('session_tree adopts the pins of the branch that became active', async (t) => {
  const harness = setupExtension({ activeProfile: 'balanced', state: { pinByProfile: { balanced: 'high' } } });
  t.after(harness.cleanup);

  await harness.emit('session_start');
  assert.equal((await harness.route('balanced')).model.id, 'large');

  harness.branch.length = 0;
  harness.branch.push(stateEntry({ pinByProfile: { balanced: 'low' } }));
  await harness.emit('session_tree');

  assert.equal((await harness.route('balanced')).model.id, 'small');
});

test('static attribution headers are applied to every provider request', async (t) => {
  const harness = setupExtension({ activeProfile: 'balanced' });
  t.after(harness.cleanup);

  await harness.emit('session_start');
  const headers: Record<string, string> = { accept: 'application/json' };
  await harness.emit('before_provider_headers', { headers });

  assert.equal(headers.accept, 'application/json');
  assert.equal(headers['x-opencode-client'], 'pi');
  assert.equal(headers['x-opencode-session'], 'abcdef123456');
  assert.equal(headers['HTTP-Referer'], 'https://pi.dev');
  assert.equal(headers['X-OpenRouter-Title'], 'pi');
});

test('the OpenRouter session id is injected only for a routed OpenRouter request', async (t) => {
  const routed = setupExtension({ activeProfile: 'orx' });
  t.after(routed.cleanup);
  await routed.emit('session_start');
  await routed.route('orx');
  assert.deepEqual(await routed.emit('before_provider_request', { payload: { model: 'x' } }), {
    model: 'x',
    session_id: 'session-one-abcdef12',
  });

  const local = setupExtension({ activeProfile: 'balanced' });
  t.after(local.cleanup);
  await local.emit('session_start');
  await local.route('balanced');
  assert.equal(await local.emit('before_provider_request', { payload: { model: 'x' } }), undefined);
});

test('turn_end refreshes the status without touching the model', async (t) => {
  const harness = setupExtension({ activeProfile: 'balanced', state: { pinByProfile: {} } });
  t.after(harness.cleanup);

  await harness.emit('session_start');
  const modelsSetBefore = harness.setModelCalls.length;
  const statusesBefore = harness.statuses.length;

  await harness.emit('turn_end', {
    message: { role: 'assistant', content: [], stopReason: 'stop', timestamp: 2 },
    toolResults: [],
  });

  assert.equal(harness.setModelCalls.length, modelsSetBefore);
  assert.equal(harness.statuses.length, statusesBefore + 1);
});

test('a branch without router state resets branch-scoped debug and model', async (t) => {
  const harness = setupExtension({
    activeProfile: 'balanced',
    state: { pinByProfile: {}, debugEnabled: true, lastNonRouterModel: 'a/primary' },
  });
  t.after(harness.cleanup);
  await harness.emit('session_start');

  harness.branch.length = 0;
  await harness.emit('session_tree');
  await harness.commands.get('router')?.handler?.('status', harness.ctx);

  const status = harness.notifications.at(-1)?.message ?? '';
  assert.match(status, /Debug: off/);
  assert.match(status, /Last non-router model: none/);
});

test('agent_settled honours the per-model compaction override of the routed model', async (t) => {
  const harness = setupExtension({
    activeProfile: 'balanced',
    usagePercent: 50,
    state: { pinByProfile: {}, lastDecision: decision({ targetLabel: 'a/primary' }) },
  });
  t.after(harness.cleanup);

  await harness.emit('session_start');
  await harness.emit('agent_settled');

  assert.equal(harness.settings.compactionCalls, 1);
});

test('state returned by route() can be persisted and replayed without a rewrite', async (t) => {
  const harness = setupExtension({ activeProfile: 'balanced' });
  t.after(harness.cleanup);

  await harness.emit('session_start');
  const first = await harness.route('balanced');
  assert.ok(first.state);

  harness.branch.push({
    type: 'custom',
    customType: VIRTUAL_MODEL_STATE_ENTRY,
    data: { provider: 'router', modelId: 'balanced', state: first.state },
  });
  await harness.emit('session_tree');

  const second = await harness.route('balanced', { state: first.state });
  assert.equal(second.model.id, first.model.id);
  assert.equal(second.state, undefined, 'unchanged routing state is not rewritten');
});

test('/router profile switches to another registered profile', async (t) => {
  const harness = setupExtension({ activeProfile: 'balanced' });
  t.after(harness.cleanup);
  await harness.emit('session_start');

  await harness.commands.get('router')?.handler?.('profile oc', harness.ctx);

  assert.equal(harness.setModelCalls.at(-1)?.id, 'oc');
  assert.match(harness.notifications.at(-1)?.message ?? '', /Switched to router profile: oc/);
});

test('session_start disables a router profile that disappeared from the config', async (t) => {
  const harness = setupExtension({ activeProfile: 'gone' });
  t.after(harness.cleanup);

  await harness.emit('session_start');

  assert.equal(harness.setModelCalls.length, 0);
  assert.ok(harness.notifications.some((entry) => entry.message.includes('no longer configured')));
  assert.match(String(harness.statuses.at(-1)), /off/);
});

test('agent_settled does not compact after a failed turn', async (t) => {
  const harness = setupExtension({ activeProfile: 'balanced', usagePercent: 95 });
  t.after(harness.cleanup);
  await harness.emit('session_start');

  await harness.emit('turn_start');
  await harness.emit('turn_end', {
    message: { role: 'assistant', content: [], stopReason: 'error', timestamp: 1 },
    toolResults: [],
  });
  await harness.emit('agent_settled');

  assert.equal(harness.settings.compactionCalls, 0);
});

test('/router why explains the last decision and the tier ladder', async (t) => {
  const harness = setupExtension({
    activeProfile: 'balanced',
    state: { pinByProfile: { balanced: 'medium' }, lastDecision: decision() },
  });
  t.after(harness.cleanup);
  await harness.emit('session_start');

  await harness.commands.get('router')?.handler?.('why', harness.ctx);

  const out = harness.notifications.at(-1)?.message ?? '';
  assert.match(out, /medium -> a\/primary \(medium\) - Classifier: medium work/);
  assert.match(out, /Tiers in router\/balanced:/);
  assert.match(out, /high\s+ a\/large \(high\)/);
  assert.match(out, /medium\s+ a\/primary \(medium\) <- last/);
  assert.match(out, /low\s+ a\/small \(low\)/);
  assert.match(out, /Pin: medium/);
});
