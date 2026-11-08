import { VIRTUAL_MODEL_STATE_ENTRY, type ExtensionAPI, type ExtensionContext } from '@earendil-works/pi-coding-agent';
import type { RouterCommandActions, RouterProviderActions, RouterProviderState, VirtualRouterState } from './types';
import {
  isObjectRecord,
  loadRouterConfig,
  OPENROUTER_ATTR_HEADERS,
  profileNames,
  resolveModelFromRef,
  resolveOpenCodeAttrHeaders,
  resolveOpenRouterSessionId,
  resolveProfileName,
} from './config';
import { readRouterState, ROUTER_PROVIDER } from './state';
import { updateStatus } from './ui';
import { registerCommands } from './commands';
import { registerRouterModels } from './provider';
import { findUnknownThresholdOverrides, shouldCompactSession } from './compaction';

type RouterActions = RouterCommandActions & RouterProviderActions & { registerRouterModels: () => void };

const routerExtension = (pi: ExtensionAPI) => {
  let currentCwd = process.cwd();
  let isInitialized = false;
  let isRouterDelegating = false;
  let lastTurnFailed = false;

  /**
   * Single mutable session view shared by `route()`, the provider hooks and the
   * commands. Keeping one object (instead of mirrored closure variables plus accessor
   * shims) is what stops the fields from drifting apart.
   */
  const providerState: RouterProviderState = {
    lastLoadedModelKeys: '',
    registeredProfiles: [],
    currentConfig: { profiles: {} },
    currentModelRegistry: undefined,
    selectedProfile: undefined,
    routerEnabled: false,
    lastDecision: undefined,
    pinnedTierByProfile: {},
    debugEnabled: false,
    modelCooldowns: new Map<string, number>(),
    lastNonRouterModel: undefined,
    lastConfigWarnings: [],
    lastBenchedFailure: undefined,
  };

  const setModelInternally = async (model: NonNullable<ExtensionContext['model']>) => {
    isRouterDelegating = true;
    try {
      return await pi.setModel(model);
    } catch {
      // Extension context may be stale after session teardown.
      return false;
    } finally {
      isRouterDelegating = false;
    }
  };

  const buildPersistedState = (): VirtualRouterState => ({
    pinByProfile: { ...providerState.pinnedTierByProfile },
    lastDecision: providerState.lastDecision,
    lastNonRouterModel: providerState.lastNonRouterModel,
    debugEnabled: providerState.debugEnabled,
  });

  /**
   * Persist router decisions that pi does not record itself (pins, debug toggle,
   * last non-router model). Route state is written by pi from `route()` returns.
   */
  const persistState = () => {
    if (!providerState.selectedProfile) return;
    try {
      pi.appendEntry(VIRTUAL_MODEL_STATE_ENTRY, {
        provider: ROUTER_PROVIDER,
        modelId: providerState.selectedProfile,
        state: buildPersistedState(),
      });
    } catch {
      // Defensive fallback: session_shutdown or teardown may have invalidated context.
    }
  };

  const actions: RouterActions = {
    persistState,
    updateStatus: (ctx: ExtensionContext) =>
      updateStatus(
        ctx,
        providerState.routerEnabled,
        providerState.selectedProfile,
        providerState.pinnedTierByProfile,
        providerState.lastDecision,
      ),
    // The router owns the thinking level; mirroring it into pi keeps the footer and
    // picker truthful. There is no thinking_level_select handler, so this cannot echo.
    syncThinkingLevel: (level) => {
      try {
        pi.setThinkingLevel(level);
      } catch {
        // Stale extension context after session teardown.
      }
    },
    reloadConfig: (ctx?: ExtensionContext, options?: { preserveDebug?: boolean }) => {
      const loaded = loadRouterConfig(currentCwd);
      providerState.currentConfig = loaded.config;
      providerState.lastConfigWarnings = [...loaded.warnings];

      // Override keys can only be checked against the live model registry.
      if (providerState.currentModelRegistry) {
        const unknown = findUnknownThresholdOverrides(providerState.currentConfig, (modelRef) =>
          Boolean(resolveModelFromRef(modelRef, providerState.currentModelRegistry!)),
        );
        if (unknown.length > 0) {
          providerState.lastConfigWarnings.push(
            `Ignored contextThresholdPercentOverrides for unknown models: ${unknown.join(', ')}`,
          );
        }
      }
      if (!options?.preserveDebug) {
        providerState.debugEnabled = providerState.currentConfig.debug ?? false;
      }
      const prevSelectedProfile = providerState.selectedProfile;
      providerState.selectedProfile = resolveProfileName(providerState.currentConfig, providerState.selectedProfile);
      if (!providerState.selectedProfile && prevSelectedProfile && providerState.routerEnabled) {
        ctx?.ui.notify(`Router profile "${prevSelectedProfile}" is no longer configured. Router disabled.`, 'warning');
        providerState.routerEnabled = false;
      }
      actions.registerRouterModels();
      if (ctx) {
        actions.updateStatus(ctx);
      }
    },
    ensureValidActiveRouterProfile: async (ctx: ExtensionContext) => {
      if (ctx.model?.provider !== ROUTER_PROVIDER) {
        return;
      }
      if (providerState.currentConfig.profiles[ctx.model.id]) {
        providerState.selectedProfile = ctx.model.id;
        providerState.routerEnabled = true;
        return;
      }

      ctx.ui.notify(`Router profile "${ctx.model.id}" is no longer configured.`, 'warning');
      providerState.routerEnabled = false;
      providerState.selectedProfile = undefined;
    },
    switchToRouterProfile: async (profileName: string, ctx: ExtensionContext, strict = true) => {
      if (!providerState.currentConfig.profiles[profileName]) {
        if (strict) {
          ctx.ui.notify(`Unknown router profile: ${profileName}`, 'error');
        }
        return false;
      }

      // Ensure the virtual model is registered with the current capabilities.
      actions.registerRouterModels();

      const routerModel = ctx.modelRegistry.find(ROUTER_PROVIDER, profileName);
      if (!routerModel) {
        ctx.ui.notify(`Unknown router profile: ${profileName}`, 'error');
        return false;
      }
      if (ctx.model && ctx.model.provider !== ROUTER_PROVIDER) {
        providerState.lastNonRouterModel = `${ctx.model.provider}/${ctx.model.id}`;
      }
      const success = await setModelInternally(routerModel);
      if (!success) {
        ctx.ui.notify(`Failed to switch to router/${profileName}`, 'error');
        return false;
      }
      providerState.selectedProfile = profileName;
      providerState.routerEnabled = true;
      persistState();
      actions.updateStatus(ctx);
      return true;
    },
    registerRouterModels: () => registerRouterModels(pi, providerState, actions),
  };

  actions.reloadConfig();

  /**
   * Derive "is the router active, and for which profile" from the session's active
   * model. Used on session start, branch switches and model switches.
   */
  const syncActiveModel = (ctx: ExtensionContext): string | undefined => {
    const activeRouterProfile = ctx.model?.provider === ROUTER_PROVIDER ? ctx.model.id : undefined;
    providerState.routerEnabled = activeRouterProfile !== undefined;
    providerState.selectedProfile = resolveProfileName(
      providerState.currentConfig,
      activeRouterProfile ?? providerState.selectedProfile,
    );
    return activeRouterProfile;
  };

  /**
   * Adopt pins, decision, debug mode and the last non-router model from the current
   * branch. Used on session start and whenever pi switches branches (session_tree).
   */
  const adoptBranchState = (ctx: ExtensionContext) => {
    const branch = ctx.sessionManager.getBranch();
    const savedState = readRouterState(branch, providerState.selectedProfile) ?? readRouterState(branch);
    // A branch without router state must not inherit the previous branch's debug mode or
    // remembered model; like the pins, those belong to the branch.
    providerState.pinnedTierByProfile = savedState ? { ...savedState.pinByProfile } : {};
    providerState.lastDecision = savedState?.lastDecision;
    providerState.debugEnabled = savedState?.debugEnabled ?? providerState.currentConfig.debug ?? false;
    providerState.lastNonRouterModel = savedState?.lastNonRouterModel;
  };

  const restoreStateFromSession = async (ctx: ExtensionContext) => {
    providerState.currentModelRegistry = ctx.modelRegistry;
    currentCwd = ctx.cwd;
    actions.reloadConfig();

    const activeRouterProfile = syncActiveModel(ctx);
    if (ctx.model && activeRouterProfile === undefined) {
      providerState.lastNonRouterModel = `${ctx.model.provider}/${ctx.model.id}`;
    }

    adoptBranchState(ctx);
    await actions.ensureValidActiveRouterProfile(ctx);

    if (providerState.routerEnabled && providerState.selectedProfile) {
      const routerModel = ctx.modelRegistry.find(ROUTER_PROVIDER, providerState.selectedProfile);
      if (routerModel) {
        const success = await setModelInternally(routerModel);
        if (!success) {
          ctx.ui.notify(`Failed to restore router/${providerState.selectedProfile} after relaunch.`, 'warning');
          providerState.routerEnabled = false;
        }
      } else {
        ctx.ui.notify(`Unable to restore router/${providerState.selectedProfile}; model is unavailable.`, 'warning');
        providerState.routerEnabled = false;
        ctx.ui.setHiddenThinkingLabel?.();
      }
    } else {
      ctx.ui.setHiddenThinkingLabel?.();
    }

    actions.updateStatus(ctx);
  };

  registerCommands(pi, providerState, actions);

  // The header hook does not identify the provider, so the static attribution headers go
  // on every request: OpenCode Go requires its session headers, and OpenRouter's headers
  // are harmless elsewhere. Other providers ignore unknown headers.
  pi.on('before_provider_headers', (event, ctx) => {
    Object.assign(event.headers, OPENROUTER_ATTR_HEADERS, resolveOpenCodeAttrHeaders(ctx.sessionManager?.getSessionId()));
  });

  // The body-level OpenRouter session id cannot be sent to every provider (unknown fields
  // may be rejected). This hook only runs for agent-loop requests, so scope it to the
  // request the router just dispatched to OpenRouter.
  pi.on('before_provider_request', (event, ctx) => {
    const { lastDecision, routerEnabled } = providerState;
    if (!routerEnabled || ctx.model?.provider !== ROUTER_PROVIDER) return;
    if (lastDecision?.profile !== ctx.model.id || lastDecision.targetProvider !== 'openrouter') return;
    if (!isObjectRecord(event.payload)) return;
    const sessionId = resolveOpenRouterSessionId(ctx.sessionManager);
    if (!sessionId) return;
    return { ...event.payload, session_id: sessionId };
  });

  const ensureInitializedFromContext = (ctx: ExtensionContext) => {
    if (!providerState.currentModelRegistry) {
      providerState.currentModelRegistry = ctx.modelRegistry;
      currentCwd = ctx.cwd;
      actions.reloadConfig(ctx);
    }
  };

  pi.on('session_start', async (_event, ctx) => {
    await restoreStateFromSession(ctx);
    isInitialized = true;

    if (providerState.lastConfigWarnings.length > 0) {
      ctx.ui.notify(`Router config warnings:\n${providerState.lastConfigWarnings.join('\n')}`, 'warning');
    }

    if (providerState.debugEnabled) {
      ctx.ui.notify(`Router initialized with profiles: ${profileNames(providerState.currentConfig).join(', ')}`, 'info');
    }
  });

  pi.on('session_tree', async (_event, ctx) => {
    ensureInitializedFromContext(ctx);
    syncActiveModel(ctx);
    adoptBranchState(ctx);
    actions.updateStatus(ctx);
  });

  pi.on('turn_start', async (_event, ctx) => {
    ensureInitializedFromContext(ctx);
    lastTurnFailed = false;
    // Follow models that appeared since the last turn (e.g. a llama.cpp server loading
    // one): registration returns early while the model signature is unchanged.
    actions.registerRouterModels();
  });

  pi.on('model_select', async (event, ctx) => {
    ensureInitializedFromContext(ctx);
    if (!isInitialized || isRouterDelegating) return;

    if (event.model.provider === ROUTER_PROVIDER) {
      const profileName = resolveProfileName(providerState.currentConfig, event.model.id);
      if (!profileName) {
        ctx.ui.notify(`Unknown router profile: ${event.model.id}`, 'error');
        return;
      }

      // If the selected model has stale capacities (e.g. from the initial registration),
      // re-apply the model from the registry to force a TUI refresh.
      const registryModel = ctx.modelRegistry.find(ROUTER_PROVIDER, profileName);
      if (
        registryModel &&
        (registryModel.contextWindow !== event.model.contextWindow || registryModel.maxTokens !== event.model.maxTokens)
      ) {
        await setModelInternally(registryModel);
      }
      syncActiveModel(ctx);
    } else {
      syncActiveModel(ctx);
      providerState.lastNonRouterModel = `${event.model.provider}/${event.model.id}`;
      ctx.ui.setHiddenThinkingLabel?.();
    }
    persistState();
    actions.updateStatus(ctx);
  });

  pi.on('agent_settled', async (_event, ctx) => {
    if (!providerState.routerEnabled || !providerState.selectedProfile) return;
    // Context usage is measured against the latest successful response. After a failed
    // turn that window belongs to a different model than lastDecision, so its override
    // would not apply; skip until the next successful turn.
    if (lastTurnFailed) return;

    const { lastDecision, selectedProfile, currentConfig } = providerState;
    const targetLabel = lastDecision?.profile === selectedProfile ? lastDecision.targetLabel : undefined;
    const gate = { piCompactionEnabled: pi.getSettings().compaction?.enabled !== false, idle: ctx.isIdle() };
    if (!shouldCompactSession(ctx.getContextUsage(), currentConfig, targetLabel, gate)) return;

    try {
      ctx.compact({
        onError: (error: Error) => {
          try {
            ctx.ui.notify(`Router auto-compaction failed: ${error.message}`, 'warning');
          } catch {
            // Stale context
          }
        },
      });
    } catch {
      // Stale context or compaction unavailable.
    }
  });

  pi.on('turn_end', async (event, ctx) => {
    lastTurnFailed = event.message.role === 'assistant' && event.message.stopReason === 'error';
    // Refresh the status line: context and pins may have changed during the turn.
    try {
      actions.updateStatus(ctx);
    } catch {
      // Stale context
    }
  });
};

export default routerExtension;
