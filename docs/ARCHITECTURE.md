# Architecture: Pi Model Router Extension

The `pi-model-router` registers each configured profile as a **pi virtual model** (`router/balanced`, `router/cheap`, …). Selection stays on the virtual model while pi dispatches each request to a concrete physical model chosen by `route(request, ctx)`. The virtual model is never sent to a provider.

Virtual models are pi's native mechanism for this, and they give the router for free what a delegating provider has to reimplement: replay safety (assistant messages name the physical model), per-model `/session` cost, pre-request compaction against the routed model's window, retries that can change model, and branch-scoped state.

> For the decision pipeline, fallback/cooldown rules and compaction policy, see [How Routing Works](../README.md#how-routing-works) in the README.

## Module Architecture

The extension is modularized for maintainability:

- **`extensions/index.ts`**: Orchestrator. Manages state, hooks into `pi` events, registers the virtual models, and wires modules together.
- **`extensions/provider.ts`**: Virtual-model definitions and `route()` — tier selection, failure handling, cooldown checks, image filtering and thinking clamping.
- **`extensions/routing.ts`**: Core decision logic, classifier, and gating.
- **`extensions/config.ts`**: Loads, merges, and normalizes the JSON configuration.
- **`extensions/commands.ts`**: Registers all `/router` subcommands and their autocompletions.
- **`extensions/ui.ts`**: Manages the status line.
- **`extensions/state.ts`**: Reads router state from pi's `pi.virtual-model-state` session entries.
- **`extensions/failover.ts`**: Classifies failures, computes bounded cooldowns, and tracks suspended model slugs.
- **`extensions/compaction.ts`**: Percentage-based proactive compaction policy at the settled-session boundary.
- **`extensions/types.ts`**: Centralized interface and type definitions.

### Data Flow

```
session_start / session_tree / model_select / turn_start / agent_settled (index.ts)
      pi runtime calls route() before every request
            │
            ▼
      provider.ts routeRouterRequest
            │
            ├─→ direct request (compaction summary, extension call)
            │     └─ reuse the remembered tier, never classify, never mutate persisted state
            ├─→ Google lock → preserve exact model for tool continuation
            ├─→ retry → keep the remembered tier, skip/bench the failed model
            ├─→ routing.ts
            ├─→ Classifier gating (only when classifierModels is configured):
            │     ├─ New user message? → run classifier (final say)
            │     ├─ Tool count ≥ classifierRunOnceAfterToolCount? → run once
            │     ├─ Consecutive tool failures ≥ classifierRunAfterToolFailures? → run
            │     ├─ Tool count crosses a classifierInterval bucket? → run
            │     └─ Otherwise → reuse the previous decision
            │
            ├─→ Rotate the decided tier's chain so its last-used model leads, then apply the
            │   image, model-slug cooldown and credential filters
            ├─→ Thinking level: the chosen model's own `thinking` or the tier default,
            │   clamped to the target, mirrored into pi
            ├─→ Return { model, thinkingLevel, state }
            │
            ▼
      before_provider_headers adds the static OpenRouter + OpenCode attribution headers
      (OpenCode Go requires x-opencode-session) on every request; the hook has no provider
      identity, and other providers ignore unknown headers. before_provider_request adds
      the OpenRouter body session_id only for an agent request routed to OpenRouter.

      pi dispatches to the physical model (providers, retries, compaction are pi's)
      ui.ts (update status line)
      state.ts (branch state read back on session_start)

      agent_settled → percentage-based proactive compaction (compaction.ts)
```

## Config Merging Order

Config is loaded from two locations and **merged**:

| Location | Scope       | Path                            |
| -------- | ----------- | ------------------------------- |
| Global   | User-wide   | `~/.pi/agent/model-router.json` |
| Project  | Per-project | `.pi/model-router.json`         |

The merge order is: **Base defaults ← Global config ← Project config**.

Project config values override global values, which override built-in defaults. Profiles are merged **deeply** — if you define only a `high` tier override for a profile in your project config, the `medium` and `low` tiers are inherited from the global config.

**When no config file exists**, the router loads with an empty profile list and no active models.

### Why Two Config Locations?

- **Global config** (`~/.pi/agent/model-router.json`) lets you set cross-project defaults — profile definitions, classifier preferences, and compaction thresholds you want everywhere.
- **Project config** (`.pi/model-router.json`) lets you override per-project — different profile choices, tighter context budgets, or debug flags for development.

### Config Validation

On reload/startup, `extensions/config.ts` validates the merged result and reports warnings in the UI:

- Profile model refs are in `provider/model` format
- Thinking levels are valid (`off` → `max`)
- `defaultContextThresholdPercent` is a percentage between 1 and 100
- `contextThresholdPercentOverrides` keys are canonical model refs with percentages between 1 and 100; keys that name no loaded model are reported as a config warning

## State & Persistence

Pi stores the state a virtual model returns from `route()` as a `pi.virtual-model-state` custom entry on the session branch, and passes it back as `request.state`. The router also appends the same entry type when `/router` commands change something outside a request (pins, debug mode, last non-router model). This allows the router to:

- Restore pins, debug mode and the last decision across agent relaunches.
- Maintain independent state for different conversation branches via `sessionManager.getBranch()`.
- Stay correct through forks, `/tree` navigation and compaction, because the state lives on the branch.

### Persisted Fields

| Field                | Type                         | Description                                |
| -------------------- | ---------------------------- | ------------------------------------------ |
| `pinByProfile`       | `Record<string, RouterTier>` | Manual tier pins per profile               |
| `lastDecision`       | `RoutingDecision`            | Most recent routing decision               |
| `debugEnabled`       | `boolean`                    | Debug mode state                           |
| `lastNonRouterModel` | `string`                     | Last model used before switching to router |

> **Branch safety**: state is stored per branch, so switching branches restores the pins and decision that were active on that branch. `session_tree` re-reads the branch state for the same reason.
>
> **Not persisted**: model cooldowns (`modelCooldowns`) are intentionally in-memory, per-process state — short-lived, shared across branches, and reset on restart.

### Debug Mode

Use `/router debug on` to enable debug notifications for routing decisions and classifier runs.
