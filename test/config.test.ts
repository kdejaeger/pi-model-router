import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadRouterConfig, resolveOpenCodeAttrHeaders } from '../extensions/config.ts';

const withAgentDir = (config: unknown, run: (projectDir: string) => void) => {
  const agentDir = mkdtempSync(join(tmpdir(), 'router-agent-'));
  const projectDir = mkdtempSync(join(tmpdir(), 'router-project-'));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    writeFileSync(join(agentDir, 'model-router.json'), JSON.stringify(config));
    run(projectDir);
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(projectDir, { recursive: true, force: true });
  }
};

test('per-model thresholds above 100 are rejected with a warning', () => {
  withAgentDir(
    {
      contextThresholdPercentOverrides: { 'a/deep': 150, 'a/wide': 100, 'a/ok': 40 },
      profiles: {},
    },
    (projectDir) => {
      const { config, warnings } = loadRouterConfig(projectDir);

      assert.equal(config.contextThresholdPercentOverrides?.['a/ok'], 40);
      assert.equal(config.contextThresholdPercentOverrides?.['a/wide'], 100);
      assert.equal(config.contextThresholdPercentOverrides?.['a/deep'], undefined);
      assert.ok(warnings.some((warning) => warning.includes('between 1 and 100')));
    },
  );
});

test('an invalid default threshold falls back to 90 with a warning', () => {
  withAgentDir({ defaultContextThresholdPercent: 140, profiles: {} }, (projectDir) => {
    const { config, warnings } = loadRouterConfig(projectDir);
    assert.equal(config.defaultContextThresholdPercent, 90);
    assert.ok(warnings.some((warning) => warning.includes('between 1 and 100')));
  });
});

test('thresholds below 1 are rejected, matching the documented range', () => {
  withAgentDir(
    {
      defaultContextThresholdPercent: 0.5,
      contextThresholdPercentOverrides: { 'a/deep': 0.5, 'a/ok': 1 },
      profiles: {},
    },
    (projectDir) => {
      const { config, warnings } = loadRouterConfig(projectDir);

      assert.equal(config.defaultContextThresholdPercent, 90);
      assert.equal(config.contextThresholdPercentOverrides?.['a/ok'], 1);
      assert.equal(config.contextThresholdPercentOverrides?.['a/deep'], undefined);
      assert.ok(warnings.some((warning) => warning.includes('defaultContextThresholdPercent')));
      assert.ok(warnings.some((warning) => warning.includes('between 1 and 100')));
    },
  );
});

test('a non-numeric default threshold warns instead of disappearing silently', () => {
  withAgentDir({ defaultContextThresholdPercent: '90', profiles: {} }, (projectDir) => {
    const { config, warnings } = loadRouterConfig(projectDir);

    assert.equal(config.defaultContextThresholdPercent, 90);
    assert.ok(warnings.some((warning) => warning.includes('is not a number')));
  });
});

test('OpenCode attribution headers carry the session id when available', () => {
  assert.deepEqual(resolveOpenCodeAttrHeaders('session-1'), {
    'x-opencode-client': 'pi',
    'x-opencode-session': 'session-1',
  });
  assert.deepEqual(resolveOpenCodeAttrHeaders(undefined), { 'x-opencode-client': 'pi' });
});
