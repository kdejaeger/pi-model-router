import assert from 'node:assert/strict';
import test from 'node:test';
import {
  findUnknownThresholdOverrides,
  resolveContextThresholdPercent,
  shouldCompactSession,
  shouldProactivelyCompact,
} from '../extensions/compaction.ts';
import type { RouterConfig } from '../extensions/types.ts';

const config = (overrides: Partial<RouterConfig> = {}): RouterConfig => ({ profiles: {}, ...overrides });

test('the threshold is a percentage of the routed model window', () => {
  assert.equal(resolveContextThresholdPercent(config()), 90);
  assert.equal(resolveContextThresholdPercent(config({ defaultContextThresholdPercent: 75 })), 75);
  assert.equal(
    resolveContextThresholdPercent(
      config({ defaultContextThresholdPercent: 90, contextThresholdPercentOverrides: { 'a/deep': 40 } }),
      'a/deep',
    ),
    40,
  );
});

test('per-model overrides win over the default, and unknown models use the default', () => {
  const cfg = config({ defaultContextThresholdPercent: 80, contextThresholdPercentOverrides: { 'a/deep': 40 } });
  assert.equal(resolveContextThresholdPercent(cfg, 'a/deep'), 40);
  assert.equal(resolveContextThresholdPercent(cfg, 'b/other'), 80);
  assert.equal(resolveContextThresholdPercent(cfg, undefined), 80);
});

test('compaction triggers at or above the threshold and never without usage', () => {
  const cfg = config({ defaultContextThresholdPercent: 90 });
  assert.equal(shouldProactivelyCompact(undefined, cfg), false);
  assert.equal(shouldProactivelyCompact({ percent: null }, cfg), false);
  assert.equal(shouldProactivelyCompact({ percent: 89 }, cfg), false);
  assert.equal(shouldProactivelyCompact({ percent: 90 }, cfg), true);
  assert.equal(shouldProactivelyCompact({ percent: 99 }, cfg), true);
  assert.equal(
    shouldProactivelyCompact({ percent: 45 }, config({ contextThresholdPercentOverrides: { 'a/deep': 40 } }), 'a/deep'),
    true,
  );
});

test('override keys that name unknown models are reported and known ones are not', () => {
  const cfg = config({ contextThresholdPercentOverrides: { 'a/deep': 40, 'b/missing': 60 } });
  const known = new Set(['a/deep']);

  assert.deepEqual(
    findUnknownThresholdOverrides(cfg, (modelRef) => known.has(modelRef)),
    ['b/missing'],
  );
  assert.deepEqual(
    findUnknownThresholdOverrides(config(), () => true),
    [],
  );
});

test('session compaction requires pi enabled, an idle agent and the threshold', () => {
  const cfg = config({ defaultContextThresholdPercent: 90 });
  const usage = { percent: 95 };

  assert.equal(shouldCompactSession(usage, cfg, undefined, { piCompactionEnabled: true, idle: true }), true);
  assert.equal(shouldCompactSession(usage, cfg, undefined, { piCompactionEnabled: false, idle: true }), false);
  assert.equal(shouldCompactSession(usage, cfg, undefined, { piCompactionEnabled: true, idle: false }), false);
  assert.equal(shouldCompactSession({ percent: 50 }, cfg, undefined, { piCompactionEnabled: true, idle: true }), false);
  assert.equal(shouldCompactSession(undefined, cfg, undefined, { piCompactionEnabled: true, idle: true }), false);
});
