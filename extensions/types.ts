import type { ThinkingLevel } from '@earendil-works/pi-agent-core';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';

export type RouterTier = 'high' | 'medium' | 'low';
export type RouterPinByProfile = Partial<Record<string, RouterTier>>;

export interface TierModelConfig {
  model: string;
  /** Overrides the tier's thinking level for this model. */
  thinking?: ThinkingLevel;
}

/**
 * A tier candidate, as written in the config file: a bare ref is shorthand for
 * `{ model: ref }` and inherits the tier's thinking level.
 */
export type TierModelEntry = TierModelConfig | string;

export interface RoutedTierConfig {
  /** Thinking level for every model in the tier that does not set its own. */
  thinking?: ThinkingLevel;
  /** Ordered candidates: the first serves the tier, the rest are fallbacks. */
  models: TierModelEntry[];
}

export interface RouterProfile {
  high?: RoutedTierConfig;
  medium?: RoutedTierConfig;
  low?: RoutedTierConfig;
}

export interface RouterConfig {
  debug?: boolean;
  classifierModels?: string[];
  classifierModelThinking?: ThinkingLevel;
  /** Run the classifier once after this many tool continuations. Default: 5. */
  classifierRunOnceAfterToolCount?: number;
  /** Run the classifier after this many consecutive tool failures in a single turn. Default: 3. */
  classifierRunAfterToolFailures?: number;
  /** Run the classifier every Nth tool continuation during long chains. Default: 15. */
  classifierInterval?: number;
  /**
   * Proactive compaction threshold as a percentage of the routed model's context window.
   * Default: 90. Pi's own `compaction.reserveTokens` is a complementary backstop.
   */
  defaultContextThresholdPercent?: number;
  /** Per-model proactive compaction thresholds, keyed by "provider/model". */
  contextThresholdPercentOverrides?: Record<string, number>;
  profiles: Record<string, RouterProfile>;
}

export interface RoutingDecision {
  profile: string;
  tier: RouterTier;
  targetProvider: string;
  targetModelId: string;
  targetLabel: string;
  reasoning: string;
  thinking: ThinkingLevel;
  timestamp: number;
  isFallback?: boolean;
  /** Tool-continuation count when the classifier last ran */
  lastClassifierRunToolCount?: number;
}

/**
 * Router state stored on the session branch by pi's virtual-model state mechanism
 * (`pi.virtual-model-state`). Selection is the virtual model; this holds what the
 * transcript does not record.
 */
export interface VirtualRouterState {
  pinByProfile: RouterPinByProfile;
  lastDecision?: RoutingDecision;
  lastNonRouterModel?: string;
  debugEnabled?: boolean;
}

/** Structural subset of pi's session manager used for session attribution. */
export interface RouterSessionIdentity {
  getSessionId(): string;
  getSessionName(): string | undefined;
}

/**
 * Single mutable session view shared by `route()`, the provider hooks and the commands.
 * It is one object on purpose: duplicating these fields across closures invites the
 * state to drift, and the hooks need the value `route()` just computed.
 */
export interface RouterProviderState {
  lastLoadedModelKeys: string;
  registeredProfiles: string[];
  currentConfig: RouterConfig;
  currentModelRegistry: ExtensionContext['modelRegistry'] | undefined;
  selectedProfile: string | undefined;
  routerEnabled: boolean;
  lastDecision: RoutingDecision | undefined;
  pinnedTierByProfile: RouterPinByProfile;
  debugEnabled: boolean;
  readonly modelCooldowns: Map<string, number>;
  lastNonRouterModel: string | undefined;
  lastConfigWarnings: string[];
  /** Last transcript failure already benched, so one failure cannot bench forever. */
  lastBenchedFailure: string | undefined;
}

export interface RouterProviderActions {
  updateStatus: (ctx: ExtensionContext) => void;
  /** Mirror the routed thinking level into pi so the footer/picker stay truthful. */
  syncThinkingLevel: (level: ThinkingLevel) => void;
}

export interface RouterCommandActions {
  persistState: () => void;
  updateStatus: (ctx: ExtensionContext) => void;
  reloadConfig: (ctx?: ExtensionContext, options?: { preserveDebug?: boolean }) => void;
  ensureValidActiveRouterProfile: (ctx: ExtensionContext) => Promise<void>;
  switchToRouterProfile: (profileName: string, ctx: ExtensionContext, strict?: boolean) => Promise<boolean>;
}

export interface ConfigLoadResult {
  config: RouterConfig;
  warnings: string[];
}

export interface ParsedConfigFile {
  config: Partial<RouterConfig>;
  warnings: string[];
}
