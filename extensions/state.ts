import { VIRTUAL_MODEL_STATE_ENTRY } from '@earendil-works/pi-coding-agent';
import { isObjectRecord, ROUTER_TIERS, THINKING_LEVELS } from './config';
import type { RouterPinByProfile, RouterTier, RoutingDecision, VirtualRouterState } from './types';

/** Provider id the router registers its virtual models under. */
export const ROUTER_PROVIDER = 'router';

/** Entry type the pre-virtual-model router used; still read so upgrades keep their pins. */
const LEGACY_STATE_ENTRY = 'router-state';

const isRouterTier = (value: unknown): value is RouterTier =>
  typeof value === 'string' && (ROUTER_TIERS as readonly string[]).includes(value);

const isThinkingLevel = (value: unknown): boolean =>
  typeof value === 'string' && (THINKING_LEVELS as readonly string[]).includes(value);

const isRoutingDecision = (value: unknown): value is RoutingDecision =>
  isObjectRecord(value) &&
  typeof value.profile === 'string' &&
  isRouterTier(value.tier) &&
  typeof value.targetProvider === 'string' &&
  typeof value.targetModelId === 'string' &&
  typeof value.targetLabel === 'string' &&
  typeof value.reasoning === 'string' &&
  isThinkingLevel(value.thinking) &&
  typeof value.timestamp === 'number';

/**
 * Sanitize persisted state instead of trusting it: session files can outlive a config
 * change or be edited by hand, and a malformed `lastDecision.tier` would crash routing.
 * Known-good fields survive; malformed ones are dropped.
 */
export const sanitizeRouterState = (value: unknown): VirtualRouterState | undefined => {
  if (!isObjectRecord(value) || !isObjectRecord(value.pinByProfile)) return undefined;

  const pinByProfile: RouterPinByProfile = {};
  for (const [profile, tier] of Object.entries(value.pinByProfile)) {
    if (isRouterTier(tier)) pinByProfile[profile] = tier;
  }

  return {
    pinByProfile,
    ...(isRoutingDecision(value.lastDecision) ? { lastDecision: value.lastDecision } : {}),
    ...(typeof value.lastNonRouterModel === 'string' ? { lastNonRouterModel: value.lastNonRouterModel } : {}),
    ...(typeof value.debugEnabled === 'boolean' ? { debugEnabled: value.debugEnabled } : {}),
  };
};

/**
 * Latest router state stored on a session branch, as written by pi when `route()`
 * returns state or by our own commands via `pi.appendEntry`.
 */
export const readRouterState = (entries: readonly unknown[], modelId?: string): VirtualRouterState | undefined => {
  let latest: VirtualRouterState | undefined;
  for (const entry of entries) {
    if (!isObjectRecord(entry) || entry.type !== 'custom') continue;
    let rawState: unknown;
    if (entry.customType === VIRTUAL_MODEL_STATE_ENTRY) {
      const data = entry.data;
      if (!isObjectRecord(data) || data.provider !== ROUTER_PROVIDER) continue;
      if (modelId !== undefined && data.modelId !== modelId) continue;
      rawState = data.state;
    } else if (entry.customType === LEGACY_STATE_ENTRY) {
      // Legacy entries stored the state object directly and were session-global.
      rawState = entry.data;
    } else {
      continue;
    }
    const state = sanitizeRouterState(rawState);
    if (state) latest = state;
  }
  return latest;
};
