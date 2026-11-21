import {
  type Api,
  clampThinkingLevel,
  type Context,
  getSupportedThinkingLevels,
  type Message,
  type Model,
} from '@earendil-works/pi-ai';
import type { ThinkingLevel } from '@earendil-works/pi-agent-core';
import type {
  ExtensionAPI,
  ExtensionContext,
  ModelRoute,
  ModelRouteRequest,
  VirtualModelDefinition,
} from '@earendil-works/pi-coding-agent';
import type {
  RouterPinByProfile,
  RouterProfile,
  RouterProviderActions,
  RouterProviderState,
  RouterTier,
  RoutingDecision,
  RoutedTierConfig,
  VirtualRouterState,
} from './types';
import {
  parseCanonicalModelRef,
  profileNames,
  resolveModelFromRef,
  ROUTER_TIERS,
  resolveTierThinking,
  THINKING_LEVELS,
  tierModelRef,
} from './config';
import { buildRoutingDecision, countToolResultsSinceLastUserPrompt, runClassifier, shouldRunClassifier } from './routing';
import { ROUTER_PROVIDER, sanitizeRouterState } from './state';
import { formatDecision, formatDuration } from './ui';
import { classifyFailure, isModelSuspended, suspendModel } from './failover';

/**
 * The tier's candidate refs, primary first. `lastUsed` — the model that served this tier
 * last turn — is rotated to the front, the rest keeping configured order, so a fallback
 * that works is not dropped back to the primary that made it necessary. A ref the tier no
 * longer lists is ignored: the configuration stays the source of truth for which models a
 * tier may use.
 */
const getTierChain = (tierConfig: RoutedTierConfig | undefined, lastUsed?: string): string[] => {
  const chain = tierConfig ? [...new Set(tierConfig.models.map(tierModelRef))] : [];
  const position = lastUsed ? chain.indexOf(lastUsed) : -1;
  if (position <= 0) return chain;
  return [...chain.slice(position), ...chain.slice(0, position)];
};

const primaryRefOf = (tierConfig: RoutedTierConfig | undefined): string | undefined => {
  const primary = tierConfig?.models[0];
  return primary === undefined ? undefined : tierModelRef(primary);
};

const hasRecentImage = (context: Context): boolean => {
  // Only check the last 6 messages (typically covers the last 3 full turns) to detect
  // images relevant to the current turn: direct uploads, tool results from screenshot
  // reads, and assistant messages with images — without firing on stale images.
  const recentMessages = context.messages.slice(-6);
  return recentMessages.some(
    (message) => Array.isArray(message.content) && message.content.some((part) => part.type === 'image'),
  );
};

/**
 * Clamp the routed thinking level to what the target model supports. pi-ai searches
 * upwards first, so a model that only offers `high` reports `high`, never `off`.
 */
const resolveRouteThinking = (model: Model<Api>, requested: ThinkingLevel): ThinkingLevel =>
  model.reasoning ? clampThinkingLevel(model, requested) : 'off';

const pickRememberedDecision = (
  persisted: RoutingDecision | undefined,
  inMemory: RoutingDecision | undefined,
  profileName: string,
): RoutingDecision | undefined => {
  if (persisted?.profile === profileName) return persisted;
  if (inMemory?.profile === profileName) return inMemory;
  return undefined;
};

/** Compare routing-relevant state only: the decision timestamp changes every request. */
const stateSignature = (state: VirtualRouterState | undefined): string =>
  JSON.stringify(state ?? null, (key, value) => (key === 'timestamp' ? 0 : value));

const sameVirtualState = (a: VirtualRouterState | undefined, b: VirtualRouterState): boolean =>
  stateSignature(a) === stateSignature(b);

interface FailedModel {
  ref: string;
  /** Absent when the failure carried no text; the model is still excluded from a retry. */
  message?: string;
  /** Message timestamp: distinguishes a later failure with identical text. */
  at?: number;
}

/**
 * The model that just failed, if any. On an automatic retry pi hands the failed request to
 * `route()`. Otherwise only the latest assistant message can describe a failure, so an old
 * error followed by a successful response never benches a healthy model.
 */
const findFailedModel = (request: ModelRouteRequest<VirtualRouterState>): FailedModel | undefined => {
  if (request.reason === 'retry' && request.failed) {
    const { model, message } = request.failed;
    return { ref: `${model.provider}/${model.id}`, message: message.errorMessage, at: message.timestamp };
  }

  const lastAssistant = request.messages.findLast(
    (message): message is Extract<Message, { role: 'assistant' }> => message.role === 'assistant',
  );
  if (lastAssistant?.stopReason !== 'error') return undefined;
  return {
    ref: `${lastAssistant.provider}/${lastAssistant.model}`,
    message: lastAssistant.errorMessage,
    at: lastAssistant.timestamp,
  };
};

/**
 * Route one request for a router/<profile> virtual model. Called by pi before every
 * request; returns the physical model, its thinking level, and the branch state.
 */
export const routeRouterRequest = async (
  request: ModelRouteRequest<VirtualRouterState>,
  ctx: ExtensionContext | undefined,
  state: RouterProviderState,
  actions: RouterProviderActions,
): Promise<ModelRoute<VirtualRouterState>> => {
  const registry = ctx?.modelRegistry ?? state.currentModelRegistry;
  if (!registry) throw new Error('Router model registry is unavailable.');

  const profileName = request.model.id;
  const profile = state.currentConfig.profiles[profileName];
  if (!profile) throw new Error(`Unknown router profile: ${profileName}`);

  // Branch state comes from the session file without validation; sanitize before use or
  // a hand-edited/older tier can throw inside buildRoutingDecision.
  const persisted = sanitizeRouterState(request.state);
  const pinByProfile: RouterPinByProfile = { ...state.pinnedTierByProfile, ...(persisted?.pinByProfile ?? {}) };
  const pinnedTier = pinByProfile[profileName];
  const remembered = pickRememberedDecision(persisted?.lastDecision, state.lastDecision, profileName);

  const resolve = (ref: string): Model<Api> | undefined => resolveModelFromRef(ref, registry);
  const hasCredentials = (model: Model<Api>): boolean => registry.hasConfiguredAuth(model);

  const context: Context = { messages: [...request.messages] };
  const lastMessage = request.messages.findLast((message) => message.role !== 'system');
  const lastMsgWasTool = lastMessage?.role === 'toolResult';
  const toolResultsCount = countToolResultsSinceLastUserPrompt(context);
  const imageAttached = hasRecentImage(context);

  // Direct requests (compaction summaries, extension calls) never classify and never
  // change routing state: they prefer the remembered tier and escalate upwards.
  if (request.reason === 'direct') {
    const preferredTier: RouterTier = pinnedTier ?? remembered?.tier ?? 'medium';
    const tierOrder = [...ROUTER_TIERS.slice(0, ROUTER_TIERS.indexOf(preferredTier) + 1)].reverse();
    const pickDirect = (respectCooldowns: boolean) => {
      for (const tier of tierOrder) {
        for (const ref of getTierChain(profile[tier])) {
          if (respectCooldowns && isModelSuspended(state.modelCooldowns, ref)) continue;
          const model = resolve(ref);
          if (!model || !hasCredentials(model)) continue;
          if (imageAttached && !model.input.includes('image')) continue;
          return { model, tier, modelRef: ref };
        }
      }
      return undefined;
    };
    // Benched models are only used when nothing else can serve the summary.
    const chosen = pickDirect(true) ?? pickDirect(false);
    if (!chosen) {
      throw new Error(`Profile "${profileName}" has no routed model with configured credentials.`);
    }
    return {
      model: chosen.model,
      thinkingLevel: resolveRouteThinking(chosen.model, resolveTierThinking(profile[chosen.tier], chosen.modelRef, chosen.tier)),
    };
  }

  // A changed pin must win over retry and continuation stickiness, or the user cannot
  // change the tier mid-turn.
  const pinChanged = pinnedTier !== undefined && pinnedTier !== remembered?.tier;
  const googleThinkingLock =
    lastMsgWasTool && !pinChanged && remembered?.targetProvider === 'google' && remembered.thinking !== 'off';

  let decision: RoutingDecision;
  let freshClassification = false;

  if (googleThinkingLock && remembered) {
    // Google signs its thinking blocks; a different model cannot continue the turn.
    decision = {
      ...remembered,
      timestamp: Date.now(),
      reasoning: `Preserved ${remembered.targetLabel} for Google tool-result continuation.`,
    };
  } else if (request.reason === 'retry' && remembered && !pinChanged) {
    // Keep the tier across automatic retries; only the failed model is benched below.
    decision = { ...remembered, timestamp: Date.now() };
  } else if (pinnedTier) {
    decision = buildRoutingDecision(profileName, profile, pinnedTier, `Pinned to ${pinnedTier} tier.`, toolResultsCount);
  } else {
    const classifierDue =
      (state.currentConfig.classifierModels?.length ?? 0) > 0 &&
      shouldRunClassifier(state.currentConfig, context, remembered, lastMsgWasTool, toolResultsCount, state.debugEnabled, ctx);
    const classifierResult = classifierDue
      ? await runClassifier(state.currentConfig, registry, context, remembered, state.modelCooldowns, ctx, state.debugEnabled)
      : undefined;
    freshClassification = Boolean(classifierResult);

    const tier = classifierResult?.tier ?? remembered?.tier ?? 'medium';
    let reasoning = 'No classifier result yet, defaulting to medium.';
    if (classifierResult) {
      reasoning = `Classifier: ${classifierResult.reasoning}`;
    } else if (remembered) {
      reasoning = remembered.reasoning;
    }
    decision = buildRoutingDecision(profileName, profile, tier, reasoning, toolResultsCount);
  }

  // Bench the model that just failed. Retries are new failures and always re-bench; a
  // transcript failure is benched once, or its cooldown could never expire.
  const failedModel = findFailedModel(request);
  const failedOnRetry = request.reason === 'retry' ? failedModel : undefined;
  if (failedModel?.message) {
    const benchKey = `${failedModel.ref}\u0000${failedModel.at ?? 0}\u0000${failedModel.message}`;
    if (failedOnRetry || state.lastBenchedFailure !== benchKey) {
      state.lastBenchedFailure = benchKey;
      const seconds = suspendModel(state.modelCooldowns, failedModel.ref, failedModel.message);
      if (seconds) {
        try {
          ctx?.ui.notify(`Model ${failedModel.ref} failed: suspended for ${formatDuration(seconds)}.`, 'warning');
        } catch {
          // Stale extension context.
        }
      }
    }
  }

  // Start at the decided tier, then escalate upwards when it has no usable model.
  const tiersToTry = [...ROUTER_TIERS.slice(0, ROUTER_TIERS.indexOf(decision.tier) + 1)].reverse();
  const failures: string[] = [];
  // Only the decided tier was in use last turn, so only it has a model to keep in front.
  const lastUsedRef = remembered?.tier === decision.tier ? remembered.targetLabel : undefined;

  // Skip the most recent failure while another candidate can serve the request, even when the
  // cooldown rules left it unbenched. A context overflow is exempt: it says nothing about the
  // model, since pi compacts and retries instead of switching.
  let skipFailedRef: string | undefined;
  if (failedOnRetry) {
    skipFailedRef = failedOnRetry.ref;
  } else if (failedModel && classifyFailure(failedModel.message) !== 'context-overflow') {
    skipFailedRef = failedModel.ref;
  }

  /** The resolved model, or why this candidate cannot serve the request. */
  const inspectCandidate = (modelRef: string, respectCooldowns: boolean): { model: Model<Api> } | { rejection: string } => {
    if (respectCooldowns && modelRef === skipFailedRef) return { rejection: 'failed most recently' };
    const model = resolve(modelRef);
    if (!model) return { rejection: 'not found' };
    if (respectCooldowns && isModelSuspended(state.modelCooldowns, modelRef)) {
      return { rejection: 'suspended after a failure' };
    }
    if (imageAttached && !model.input.includes('image')) return { rejection: 'does not support images' };
    if (!hasCredentials(model)) return { rejection: 'has no configured credentials' };
    return { model };
  };

  const selectCandidate = (respectCooldowns: boolean): { model: Model<Api>; modelRef: string; tier: RouterTier } | undefined => {
    for (const tier of tiersToTry) {
      const chain = getTierChain(profile[tier], tier === decision.tier ? lastUsedRef : undefined);
      for (const modelRef of chain) {
        const inspection = inspectCandidate(modelRef, respectCooldowns);
        if ('rejection' in inspection) {
          failures.push(`${modelRef} ${inspection.rejection}`);
          continue;
        }
        return { model: inspection.model, modelRef, tier };
      }
    }
    return undefined;
  };

  // A locked Google continuation must stay on the model that signed the thinking blocks.
  let chosen: { model: Model<Api>; modelRef: string; tier: RouterTier } | undefined;
  if (googleThinkingLock && remembered) {
    const lockedModel = resolve(remembered.targetLabel);
    if (lockedModel && hasCredentials(lockedModel) && (!imageAttached || lockedModel.input.includes('image'))) {
      chosen = { model: lockedModel, modelRef: remembered.targetLabel, tier: decision.tier };
    }
  } else {
    // Benched and failed models are only used when nothing else can serve the request,
    // so a single-model tier still gets a chance instead of failing outright.
    chosen = selectCandidate(true) ?? selectCandidate(false);
  }
  if (!chosen) {
    throw new Error(
      googleThinkingLock && remembered
        ? `Google thinking continuation requires ${remembered.targetLabel}, which is unavailable.`
        : `No usable model for ${profileName} (${decision.tier} tier)${failures.length > 0 ? `: ${[...new Set(failures)].join('; ')}` : ''}.`,
    );
  }

  // The classifier picks the tier and the tier owns the thinking level; a manual
  // shift+tab / /thinking level does not override routed requests.
  const thinking = resolveRouteThinking(
    chosen.model,
    resolveTierThinking(profile[chosen.tier], chosen.modelRef, decision.thinking),
  );

  try {
    actions.syncThinkingLevel(thinking);
  } catch {
    // Stale extension context after session teardown.
  }

  const { provider: targetProvider, modelId: targetModelId } = parseCanonicalModelRef(chosen.modelRef);
  const nextDecision: RoutingDecision = {
    ...decision,
    tier: chosen.tier,
    targetProvider,
    targetModelId,
    targetLabel: chosen.modelRef,
    thinking,
    isFallback: chosen.modelRef !== primaryRefOf(profile[chosen.tier]),
    lastClassifierRunToolCount: freshClassification ? toolResultsCount : decision.lastClassifierRunToolCount,
  };

  state.lastDecision = nextDecision;
  state.selectedProfile = profileName;
  state.routerEnabled = true;

  try {
    if (state.debugEnabled && freshClassification && ctx) ctx.ui.notify(`Decision ${formatDecision(nextDecision)}`, 'info');
    if (ctx) actions.updateStatus(ctx);
  } catch {
    // Stale extension context after session teardown.
  }

  const nextState: VirtualRouterState = {
    pinByProfile,
    lastDecision: nextDecision,
    lastNonRouterModel: persisted?.lastNonRouterModel ?? state.lastNonRouterModel,
    debugEnabled: persisted?.debugEnabled ?? state.debugEnabled,
  };

  return {
    model: chosen.model,
    thinkingLevel: thinking,
    // Only write branch state when something routing-relevant changed.
    state: sameVirtualState(persisted, nextState) ? undefined : nextState,
  };
};

export const buildVirtualModelDefinition = (
  profileName: string,
  profile: RouterProfile,
  registry?: ExtensionContext['modelRegistry'],
): Omit<VirtualModelDefinition<VirtualRouterState>, 'route'> => {
  const models = ROUTER_TIERS.flatMap((tier) => getTierChain(profile[tier]))
    .map((ref) => resolveModelFromRef(ref, registry))
    .filter((model): model is Model<Api> => Boolean(model));
  const widest = models.reduce<Model<Api> | undefined>(
    (best, model) => ((model.contextWindow ?? 0) > (best?.contextWindow ?? 0) ? model : best),
    undefined,
  );
  const supportedLevels = new Set(models.flatMap((model) => getSupportedThinkingLevels(model)));
  const thinkingLevels = THINKING_LEVELS.filter((level) => supportedLevels.has(level));

  return {
    provider: ROUTER_PROVIDER,
    id: profileName,
    name: `⇋ ${profileName}`,
    ...(thinkingLevels.length > 0 ? { thinkingLevels } : {}),
    ...(widest?.contextWindow ? { contextWindow: widest.contextWindow } : {}),
    ...(widest?.maxTokens ? { maxTokens: widest.maxTokens } : {}),
    input: ['text', 'image'],
  };
};

/**
 * Register every configured profile as a pi virtual model. Re-registration is cheap
 * and idempotent, so this runs on config reload and at every turn start (that is how
 * capabilities follow models that appear later, e.g. a llama.cpp server loading one).
 */
export const registerRouterModels = (pi: ExtensionAPI, state: RouterProviderState, actions: RouterProviderActions): void => {
  const profiles = profileNames(state.currentConfig);
  const definitions = profiles.map((name) =>
    buildVirtualModelDefinition(name, state.currentConfig.profiles[name], state.currentModelRegistry),
  );
  const signature = JSON.stringify(
    definitions.map((definition) => [
      definition.id,
      definition.contextWindow ?? 0,
      definition.maxTokens ?? 0,
      definition.thinkingLevels ?? [],
    ]),
  );
  if (signature === state.lastLoadedModelKeys) return;

  for (const definition of definitions) {
    pi.registerVirtualModel<VirtualRouterState>({
      ...definition,
      route: (request, ctx) => routeRouterRequest(request, ctx, state, actions),
    });
  }
  for (const previous of state.registeredProfiles) {
    if (!profiles.includes(previous)) pi.unregisterVirtualModel(ROUTER_PROVIDER, previous);
  }

  state.registeredProfiles = profiles;
  state.lastLoadedModelKeys = signature;
};
