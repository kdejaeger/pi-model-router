import type { ContextUsage } from '@earendil-works/pi-coding-agent';
import type { RouterConfig } from './types';

/** Compaction threshold for a routed model: per-model override, then the profile default. */
export const resolveContextThresholdPercent = (config: RouterConfig, modelRef?: string): number => {
  const override = modelRef ? config.contextThresholdPercentOverrides?.[modelRef] : undefined;
  return override ?? config.defaultContextThresholdPercent ?? 90;
};

/**
 * Override keys that name no model in the registry. They can never apply, so the
 * config loader reports them instead of letting a typo hide in the config.
 */
export const findUnknownThresholdOverrides = (config: RouterConfig, isKnownModel: (modelRef: string) => boolean): string[] =>
  Object.keys(config.contextThresholdPercentOverrides ?? {}).filter((modelRef) => !isKnownModel(modelRef));

export interface CompactionGate {
  /** pi's `compaction.enabled`. `ctx.compact()` ignores it, so the router honours it. */
  piCompactionEnabled: boolean;
  /** Compaction only makes sense once the agent is idle. */
  idle: boolean;
}

/**
 * Whether the session should be compacted now. The threshold is a percentage of the
 * routed model's own window, so one policy scales across models with different windows.
 * pi's absolute `compaction.reserveTokens` is complementary: it can fire before this
 * percentage on small windows and after it on large ones.
 */
export const shouldProactivelyCompact = (
  usage: Pick<ContextUsage, 'percent'> | undefined,
  config: RouterConfig,
  modelRef?: string,
): boolean => {
  if (!usage || usage.percent === null) return false;
  return usage.percent >= resolveContextThresholdPercent(config, modelRef);
};

/**
 * Everything that has to hold before the router compacts: pi allows compaction, the agent
 * is idle, and the routed model's usage is at or above its threshold.
 */
export const shouldCompactSession = (
  usage: Pick<ContextUsage, 'percent'> | undefined,
  config: RouterConfig,
  modelRef: string | undefined,
  gate: CompactionGate,
): boolean => gate.piCompactionEnabled && gate.idle && shouldProactivelyCompact(usage, config, modelRef);
