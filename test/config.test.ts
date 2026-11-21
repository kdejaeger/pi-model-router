import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

test('the replaced model/fallbacks keys warn and disable a tier with no models array', () => {
  withAgentDir(
    {
      profiles: {
        balanced: {
          high: { thinking: 'high', models: [{ model: 'a/big' }] },
          medium: { model: 'a/mid', fallbacks: ['b/backup'] },
          low: { thinking: 'low', models: [{ model: 'a/small' }] },
        },
      },
    },
    (projectDir) => {
      const { config, warnings } = loadRouterConfig(projectDir);

      assert.equal(config.profiles.balanced, undefined);
      assert.ok(warnings.some((warning) => warning.includes('replaced by a "models" array')));
    },
  );
});

test('per-model thinking survives normalization and defaults to the tier level', () => {
  withAgentDir(
    {
      profiles: {
        balanced: {
          high: {
            thinking: 'medium',
            models: [{ model: 'a/big', thinking: 'max' }, 'b/backup', { model: 'c/typo', thinking: 'ultra' }],
          },
          medium: { models: ['a/mid'] },
          low: { models: ['a/small', 'a/small'] },
        },
      },
    },
    (projectDir) => {
      const { config, warnings } = loadRouterConfig(projectDir);
      const balanced = config.profiles.balanced;

      assert.equal(balanced?.high?.thinking, 'medium');
      // A bare ref is shorthand for an entry without its own level.
      assert.deepEqual(balanced?.high?.models, [{ model: 'a/big', thinking: 'max' }, { model: 'b/backup' }, { model: 'c/typo' }]);
      assert.ok(warnings.some((warning) => warning.includes('invalid thinking level') && warning.includes('c/typo')));
      assert.equal(balanced?.medium?.thinking, 'medium');
      assert.deepEqual(balanced?.low?.models, [{ model: 'a/small' }]);
      assert.ok(warnings.some((warning) => warning.includes('more than once')));
    },
  );
});

test('a bad entry is skipped without disabling the tier, and an empty tier disables the profile', () => {
  withAgentDir(
    {
      profiles: {
        mixed: {
          high: { thinking: 'high', models: ['a/ok', 'not-a-ref', { thinking: 'high' }, 42] },
          medium: { models: ['a/mid'] },
          low: { models: ['a/small'] },
        },
        broken: {
          high: { models: ['also-bad'] },
          medium: { models: ['a/mid'] },
          low: { models: ['a/small'] },
        },
      },
    },
    (projectDir) => {
      const { config, warnings } = loadRouterConfig(projectDir);

      // One bad fallback costs that entry, not the tier: routing indexes models[0] blindly.
      assert.deepEqual(config.profiles.mixed?.high?.models, [{ model: 'a/ok' }]);
      assert.equal(config.profiles.mixed?.high?.thinking, 'high');
      assert.equal(warnings.filter((warning) => warning.includes('Ignored entry')).length, 2);
      assert.ok(warnings.some((warning) => warning.includes('Entry skipped')));

      assert.equal(config.profiles.broken, undefined);
      assert.ok(warnings.some((warning) => warning.includes('has no valid models')));
    },
  );
});

test('the README example config loads without warnings', () => {
  const readme = readFileSync(join(import.meta.dirname, '..', 'README.md'), 'utf-8');
  const sample = readme.split('```json')[1].split('```')[0];

  withAgentDir(JSON.parse(sample), (projectDir) => {
    const { config, warnings } = loadRouterConfig(projectDir);

    assert.deepEqual(warnings, []);
    assert.ok(Object.keys(config.profiles).length > 0);
  });
});

test('OpenCode attribution headers carry the session id when available', () => {
  assert.deepEqual(resolveOpenCodeAttrHeaders('session-1'), {
    'x-opencode-client': 'pi',
    'x-opencode-session': 'session-1',
  });
  assert.deepEqual(resolveOpenCodeAttrHeaders(undefined), { 'x-opencode-client': 'pi' });
});
