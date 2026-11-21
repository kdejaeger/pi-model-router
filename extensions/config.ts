import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type Api, type Model } from '@earendil-works/pi-ai';
import { getAgentDir, type ExtensionContext } from '@earendil-works/pi-coding-agent';
import type { ThinkingLevel } from '@earendil-works/pi-agent-core';
import type {
  RouterConfig,
  RouterProfile,
  RouterSessionIdentity,
  RoutedTierConfig,
  ConfigLoadResult,
  ParsedConfigFile,
  RouterTier,
  TierModelConfig,
  TierModelEntry,
} from './types';

export const ROUTER_TIERS = ['high', 'medium', 'low'] as const;

export const THINKING_LEVELS: readonly ThinkingLevel[] = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
export const ROUTER_PIN_VALUES = ['clear', 'high', 'medium', 'low'] as const;

export const isObjectRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

const isThinkingLevel = (value: unknown): value is ThinkingLevel =>
  typeof value === 'string' && THINKING_LEVELS.includes(value as ThinkingLevel);

/**
 * Returns true if value is a valid pin value.
 * 'clear' unpins; 'high'|'medium'|'low' pins to that tier.
 */
export const isPinValue = (value: string): value is (typeof ROUTER_PIN_VALUES)[number] =>
  (ROUTER_PIN_VALUES as readonly string[]).includes(value);

const validateNonNegativeInt = (
  val: unknown,
  label: string,
  fallback: number | undefined,
  warnings: string[],
): number | undefined => {
  if (val === undefined || val === null) return fallback;
  if (typeof val !== 'number' || !Number.isInteger(val) || val < 0) {
    warnings.push(`Invalid ${label} (${JSON.stringify(val)}). Must be a non-negative integer.`);
    return fallback;
  }
  return val;
};

const parseConfigFile = (path: string): ParsedConfigFile => {
  if (!existsSync(path)) {
    return { config: {}, warnings: [] };
  }

  try {
    const parsed = JSON.parse(readFileSync(path, 'utf-8')) as unknown;
    if (!isObjectRecord(parsed)) {
      return {
        config: {},
        warnings: [`Ignored router config at ${path}: expected a JSON object.`],
      };
    }
    return { config: parsed as Partial<RouterConfig>, warnings: [] };
  } catch (error) {
    return {
      config: {},
      warnings: [`Failed to parse router config at ${path}: ${error instanceof Error ? error.message : String(error)}`],
    };
  }
};

/** Merge raw tier objects; shape validation happens in `normalizeConfig`. */
const mergeTier = (existing: unknown, next: unknown): RoutedTierConfig | undefined => {
  // `normalizeTierConfig` treats these as untrusted; the cast only satisfies the profile shape.
  if (!isObjectRecord(next)) return isObjectRecord(existing) ? (existing as unknown as RoutedTierConfig) : undefined;
  if (!isObjectRecord(existing)) return next as unknown as RoutedTierConfig;
  return { ...existing, ...next } as unknown as RoutedTierConfig;
};

const mergeConfig = (base: RouterConfig, override: Partial<RouterConfig>): RouterConfig => {
  const mergedProfiles: Record<string, RouterProfile> = { ...base.profiles };
  for (const [name, profile] of Object.entries(override.profiles ?? {})) {
    if (!isObjectRecord(profile)) continue;
    const existing = mergedProfiles[name];
    const nextProfile = profile as Partial<RouterProfile>;
    mergedProfiles[name] = {
      high: mergeTier(existing?.high, nextProfile.high),
      medium: mergeTier(existing?.medium, nextProfile.medium),
      low: mergeTier(existing?.low, nextProfile.low),
    };
  }
  return {
    debug: override.debug ?? base.debug,
    classifierModels: override.classifierModels ?? base.classifierModels,
    classifierModelThinking: override.classifierModelThinking ?? base.classifierModelThinking,
    classifierRunOnceAfterToolCount: override.classifierRunOnceAfterToolCount ?? base.classifierRunOnceAfterToolCount,
    classifierRunAfterToolFailures: override.classifierRunAfterToolFailures ?? base.classifierRunAfterToolFailures,
    classifierInterval: override.classifierInterval ?? base.classifierInterval,
    defaultContextThresholdPercent: override.defaultContextThresholdPercent ?? base.defaultContextThresholdPercent,
    contextThresholdPercentOverrides: override.contextThresholdPercentOverrides ?? base.contextThresholdPercentOverrides,
    profiles: mergedProfiles,
  };
};

export const parseCanonicalModelRef = (value: string): { provider: string; modelId: string } => {
  const slashIndex = value.indexOf('/');
  if (slashIndex === -1) {
    throw new Error(`Invalid model reference "${value}". Expected "provider/model".`);
  }
  const provider = value.slice(0, slashIndex).trim();
  const modelId = value.slice(slashIndex + 1).trim();
  if (!provider || !modelId) {
    throw new Error(`Invalid model reference "${value}". Expected "provider/model".`);
  }
  return { provider, modelId };
};

/**
 * Resolves a concrete model from a canonical reference string and a registry.
 */
export const resolveModelFromRef = (
  modelRef: string,
  modelRegistry: ExtensionContext['modelRegistry'] | undefined,
): Model<Api> | undefined => {
  if (!modelRegistry) return undefined;
  try {
    const { provider, modelId } = parseCanonicalModelRef(modelRef);
    return modelRegistry.find(provider, modelId);
  } catch {
    return undefined;
  }
};

export const tierModelRef = (entry: TierModelEntry): string => (typeof entry === 'string' ? entry : entry.model);

/** The entry's own thinking level; a bare string has none and inherits the tier default. */
export const tierModelThinking = (entry: TierModelEntry | undefined): ThinkingLevel | undefined =>
  typeof entry === 'object' ? entry.thinking : undefined;

/**
 * The thinking level for one candidate: the model's own level wins, then the tier default,
 * then whatever the caller had before. Shared so the routing decision and the routed
 * request cannot drift apart.
 */
export const resolveTierThinking = (
  tierConfig: RoutedTierConfig | undefined,
  modelRef: string,
  fallback: ThinkingLevel,
): ThinkingLevel => {
  const entry = tierConfig?.models.find((candidate) => tierModelRef(candidate) === modelRef);
  return tierModelThinking(entry) ?? tierConfig?.thinking ?? fallback;
};

const normalizeTierConfig = (
  value: unknown,
  profileName: string,
  tier: RouterTier,
  warnings: string[],
): RoutedTierConfig | undefined => {
  if (!isObjectRecord(value)) {
    return undefined;
  }

  if (value.model !== undefined || value.fallbacks !== undefined) {
    warnings.push(
      `Profile "${profileName}" ${tier} tier uses "model"/"fallbacks", which were replaced by a "models" array. The old keys are ignored.`,
    );
  }

  const thinking = isThinkingLevel(value.thinking) ? value.thinking : 'medium';
  if (value.thinking !== undefined && !isThinkingLevel(value.thinking)) {
    warnings.push(`Profile "${profileName}" ${tier} tier has invalid thinking level. Defaulting to medium.`);
  }

  if (!Array.isArray(value.models)) {
    warnings.push(`Profile "${profileName}" ${tier} tier is missing a "models" array. Tier disabled.`);
    return undefined;
  }

  const models: TierModelConfig[] = [];
  for (const rawEntry of value.models) {
    // Normalize the two accepted entry forms into the same pair before validating either.
    let rawModel: unknown;
    let rawThinking: unknown;
    if (typeof rawEntry === 'string') {
      rawModel = rawEntry;
    } else if (isObjectRecord(rawEntry)) {
      rawModel = rawEntry.model;
      rawThinking = rawEntry.thinking;
    } else {
      warnings.push(`Ignored entry in profile "${profileName}" ${tier} tier: expected a model ref or an object with one.`);
      continue;
    }

    const model = typeof rawModel === 'string' ? rawModel.trim() : '';
    if (!model) {
      warnings.push(`Ignored entry in profile "${profileName}" ${tier} tier: missing a "model" string.`);
      continue;
    }
    try {
      parseCanonicalModelRef(model);
    } catch (error) {
      warnings.push(
        `Profile "${profileName}" ${tier} tier: ${error instanceof Error ? error.message : String(error)} Entry skipped.`,
      );
      continue;
    }
    if (models.some((existing) => existing.model === model)) {
      warnings.push(`Profile "${profileName}" ${tier} tier lists "${model}" more than once. Keeping the first entry.`);
      continue;
    }
    if (rawThinking !== undefined && !isThinkingLevel(rawThinking)) {
      warnings.push(
        `Profile "${profileName}" ${tier} tier has invalid thinking level ${JSON.stringify(rawThinking)} for "${model}". Using the tier default.`,
      );
    }
    models.push(isThinkingLevel(rawThinking) ? { model, thinking: rawThinking } : { model });
  }

  if (models.length === 0) {
    warnings.push(`Profile "${profileName}" ${tier} tier has no valid models. Tier disabled.`);
    return undefined;
  }

  return { thinking, models };
};

const normalizeConfig = (raw: RouterConfig): ConfigLoadResult => {
  const warnings: string[] = [];
  const normalizedProfiles: Record<string, RouterProfile> = {};

  for (const [name, profile] of Object.entries(raw.profiles ?? {})) {
    const trimmedName = name.trim();
    if (!trimmedName) {
      warnings.push('Ignored profile with empty name.');
      continue;
    }
    if (trimmedName !== name) {
      warnings.push(`Profile name "${name}" has leading/trailing whitespace. Using "${trimmedName}".`);
    }
    const high = normalizeTierConfig(profile?.high, trimmedName, 'high', warnings);
    const medium = normalizeTierConfig(profile?.medium, trimmedName, 'medium', warnings);
    const low = normalizeTierConfig(profile?.low, trimmedName, 'low', warnings);

    if (!high && !medium && !low) {
      warnings.push(`Profile "${trimmedName}" has no valid tiers. Skipped.`);
      continue;
    }
    if (!high) {
      warnings.push(
        `Profile "${trimmedName}" is missing the "high" tier. All three tiers (high, medium, low) are required. Skipped.`,
      );
      continue;
    }
    if (!medium) {
      warnings.push(
        `Profile "${trimmedName}" is missing the "medium" tier. All three tiers (high, medium, low) are required. Skipped.`,
      );
      continue;
    }
    if (!low) {
      warnings.push(
        `Profile "${trimmedName}" is missing the "low" tier. All three tiers (high, medium, low) are required. Skipped.`,
      );
      continue;
    }

    normalizedProfiles[trimmedName] = { high, medium, low };
  }

  if (Object.keys(normalizedProfiles).length === 0) {
    warnings.push('No router profiles configured. Define at least one profile in your config.');
  }

  let defaultContextThresholdPercent = 90;
  const rawDefaultThreshold: unknown = raw.defaultContextThresholdPercent;
  if (rawDefaultThreshold !== undefined) {
    if (typeof rawDefaultThreshold !== 'number') {
      warnings.push(
        `defaultContextThresholdPercent (${JSON.stringify(rawDefaultThreshold)}) is not a number. Falling back to 90.`,
      );
    } else if (rawDefaultThreshold < 1 || rawDefaultThreshold > 100) {
      warnings.push(`defaultContextThresholdPercent (${rawDefaultThreshold}) must be between 1 and 100. Falling back to 90.`);
    } else {
      defaultContextThresholdPercent = rawDefaultThreshold;
    }
  }

  const contextThresholdPercentOverrides = isObjectRecord(raw.contextThresholdPercentOverrides)
    ? Object.fromEntries(
        Object.entries(raw.contextThresholdPercentOverrides).flatMap(([key, val]) => {
          const trimmed = key.trim();
          if (!trimmed) return [];
          try {
            parseCanonicalModelRef(trimmed);
          } catch (error) {
            warnings.push(
              `Ignored contextThresholdPercentOverride "${key}": invalid model reference — ${error instanceof Error ? error.message : String(error)}`,
            );
            return [];
          }
          if (typeof val !== 'number' || val < 1 || val > 100) {
            warnings.push(
              `Ignored contextThresholdPercentOverride "${key}" (${JSON.stringify(val)}): expected a percentage between 1 and 100.`,
            );
            return [];
          }
          return [[trimmed, val] as [string, number]];
        }),
      )
    : undefined;

  let classifierModels: string[] | undefined = undefined;
  if (Array.isArray(raw.classifierModels)) {
    classifierModels = [];
    for (const rawCM of raw.classifierModels) {
      if (typeof rawCM === 'string') {
        const trimmedCM = rawCM.trim();
        if (!trimmedCM) continue;
        try {
          parseCanonicalModelRef(trimmedCM);
          classifierModels.push(trimmedCM);
        } catch (error) {
          warnings.push(`Invalid classifierModels entry "${rawCM}": ${error instanceof Error ? error.message : String(error)}`);
        }
      } else {
        warnings.push(`Ignored non-string classifierModels entry: ${JSON.stringify(rawCM)}`);
      }
    }
    if (classifierModels.length === 0) {
      classifierModels = undefined;
    }
  }

  const classifierModelThinking = isThinkingLevel(raw.classifierModelThinking) ? raw.classifierModelThinking : 'off';
  if (raw.classifierModelThinking !== undefined && !isThinkingLevel(raw.classifierModelThinking)) {
    warnings.push(`Invalid classifierModelThinking value "${raw.classifierModelThinking}". Falling back to "off".`);
  }

  const classifierRunOnceAfterToolCount = validateNonNegativeInt(
    raw.classifierRunOnceAfterToolCount,
    'classifierRunOnceAfterToolCount',
    5,
    warnings,
  );
  const classifierRunAfterToolFailures = validateNonNegativeInt(
    raw.classifierRunAfterToolFailures,
    'classifierRunAfterToolFailures',
    3,
    warnings,
  );
  const classifierInterval = validateNonNegativeInt(raw.classifierInterval, 'classifierInterval', 15, warnings);

  return {
    config: {
      debug: typeof raw.debug === 'boolean' ? raw.debug : false,
      classifierModels,
      classifierModelThinking,
      classifierRunOnceAfterToolCount,
      classifierRunAfterToolFailures,
      classifierInterval,
      defaultContextThresholdPercent,
      contextThresholdPercentOverrides,
      profiles: normalizedProfiles,
    },
    warnings,
  };
};

export const loadRouterConfig = (cwd: string): ConfigLoadResult => {
  const globalPath = join(getAgentDir(), 'model-router.json');
  const projectPath = join(cwd, '.pi', 'model-router.json');
  const globalResult = parseConfigFile(globalPath);
  const projectResult = parseConfigFile(projectPath);
  const baseConfig: RouterConfig = { profiles: {} };
  const merged = mergeConfig(mergeConfig(baseConfig, globalResult.config), projectResult.config);
  const normalized = normalizeConfig(merged);
  return {
    config: normalized.config,
    warnings: [...globalResult.warnings, ...projectResult.warnings, ...normalized.warnings],
  };
};

export const profileNames = (config: RouterConfig): string[] => {
  return Object.keys(config.profiles).sort();
};

/**
 * OpenRouter attribution headers required for API usage tracking.
 * These identify the app to OpenRouter's analytics.
 */
export const OPENROUTER_ATTR_HEADERS: Readonly<Record<string, string>> = {
  'HTTP-Referer': 'https://pi.dev',
  'X-OpenRouter-Title': 'pi',
  'X-OpenRouter-Categories': 'cli-agent',
};

/**
 * OpenCode Go requires `x-opencode-session` on every inference request (missing it can
 * return 400 MissingSessionID and breaks prompt caching); `x-opencode-client` identifies
 * the client. pi's header hook has no provider identity, so the extension sends these on
 * all requests — other providers ignore unknown headers.
 */
export const resolveOpenCodeAttrHeaders = (sessionId: string | undefined): Readonly<Record<string, string>> => ({
  'x-opencode-client': 'pi',
  ...(sessionId ? { 'x-opencode-session': sessionId } : {}),
});

/**
 * OpenRouter groups a conversation by `session_id`. Prefer the labelled form pi uses
 * elsewhere (session name plus a short id) and fall back to the raw session id.
 */
export const resolveOpenRouterSessionId = (sessionProvider?: RouterSessionIdentity): string | undefined => {
  const rawId = sessionProvider?.getSessionId();
  const name = sessionProvider?.getSessionName();
  return name && rawId ? `${name.replace(/\s+/g, '-')}-${rawId.slice(0, 8)}` : rawId;
};

/** Create an onPayload handler that injects session_id for OpenRouter session tracking. */
export const createOpenRouterOnPayload = (
  sessionProvider?: RouterSessionIdentity,
  origOnPayload?: (payload: unknown, model: Model<Api>) => unknown | Promise<unknown>,
): ((payload: unknown, model: Model<Api>) => Promise<unknown>) | undefined => {
  const sessionId = resolveOpenRouterSessionId(sessionProvider);
  if (!sessionId) return undefined;
  return async (p: unknown, m: Model<Api>) => {
    const payload = origOnPayload ? ((await origOnPayload(p, m)) ?? p) : p;
    return typeof payload === 'object' && payload !== null ? { ...payload, session_id: sessionId } : payload;
  };
};

export const resolveProfileName = (config: RouterConfig, requested?: string): string | undefined =>
  requested && config.profiles[requested] ? requested : undefined;
