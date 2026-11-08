import assert from 'node:assert/strict';
import test from 'node:test';
import { VIRTUAL_MODEL_STATE_ENTRY } from '@earendil-works/pi-coding-agent';
import { readRouterState } from '../extensions/state.ts';
import type { RoutingDecision, VirtualRouterState } from '../extensions/types.ts';

const decision = (overrides: Partial<RoutingDecision> = {}): RoutingDecision => ({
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

const entry = (state: unknown, modelId = 'balanced', provider = 'router'): unknown => ({
  type: 'custom',
  customType: VIRTUAL_MODEL_STATE_ENTRY,
  data: { provider, modelId, state },
});

test('reads the latest state for the requested profile', () => {
  const first: VirtualRouterState = { pinByProfile: {}, lastDecision: decision({ tier: 'low' }) };
  const second: VirtualRouterState = { pinByProfile: { balanced: 'high' }, lastDecision: decision({ tier: 'high' }) };

  const state = readRouterState([{ type: 'message' }, entry(first), entry({}, 'other'), entry(second)], 'balanced');

  assert.deepEqual(state?.pinByProfile, { balanced: 'high' });
  assert.equal(state?.lastDecision?.tier, 'high');
});

test('falls back to the latest router state when no profile is requested', () => {
  const state = readRouterState([entry({ pinByProfile: { cheap: 'low' } }, 'cheap')]);
  assert.deepEqual(state?.pinByProfile, { cheap: 'low' });
});

test('ignores entries from other providers or unrelated custom types', () => {
  assert.equal(readRouterState([entry({ pinByProfile: {} }, 'balanced', 'other')]), undefined);
  assert.equal(readRouterState([{ type: 'custom', customType: 'something-else', data: {} }]), undefined);
});

test('reads legacy router-state entries so upgrades keep their pins', () => {
  const legacy = {
    type: 'custom',
    customType: 'router-state',
    data: {
      enabled: true,
      selectedProfile: 'balanced',
      pinByProfile: { balanced: 'high' },
      debugEnabled: true,
      lastNonRouterModel: 'a/primary',
      timestamp: 1,
    },
  };

  const state = readRouterState([legacy]);

  assert.deepEqual(state, {
    pinByProfile: { balanced: 'high' },
    lastNonRouterModel: 'a/primary',
    debugEnabled: true,
  });
});

test('drops a malformed decision but keeps valid pins and fields', () => {
  const state = readRouterState([
    entry({
      pinByProfile: { balanced: 'high', cheap: 'bogus' },
      lastDecision: { ...decision(), tier: 'ultra' },
      debugEnabled: 'yes',
      lastNonRouterModel: 'a/primary',
    }),
  ]);

  assert.deepEqual(state, {
    pinByProfile: { balanced: 'high' },
    lastNonRouterModel: 'a/primary',
  });
});

test('drops a decision with an invalid thinking level', () => {
  const state = readRouterState([entry({ pinByProfile: {}, lastDecision: { ...decision(), thinking: 'extreme' } })]);
  assert.deepEqual(state, { pinByProfile: {} });
});

test('rejects state without a pin map', () => {
  assert.equal(readRouterState([entry({ lastDecision: decision() })]), undefined);
  assert.equal(readRouterState([entry(null)]), undefined);
});
