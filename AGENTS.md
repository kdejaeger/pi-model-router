# Pi Model Router: Core Mandates

## Project Overview

The `pi-model-router` is an extension-first model router for the `pi` coding agent. It registers each configured profile as a **pi virtual model** (`router/balanced`, `router/cheap`, …) via `pi.registerVirtualModel`. Pi keeps the selection on the virtual model and calls `route(request, ctx)` before every request, which returns the physical model and thinking level to dispatch to. Routing accounts for task complexity, conversation history, and manual pins.

## Architectural Principles

- **Extension-First**: All functionality must be implemented as a `pi` extension without modifying `pi` core.
- **Native Virtual Models**: Never register a delegating `router` provider or proxy provider streams. Use `pi.registerVirtualModel` and return `{ model, thinkingLevel, state }` from `route()`. Pi owns dispatch, retries, compaction and session state; assistant messages record the physical model, which keeps replay, `/session` cost and cache behaviour native. Pi replaces the returned model with its canonical catalog entry, so per-request attribution is applied through hooks instead. Because pi's header hook carries no provider identity, `before_provider_headers` adds the static OpenRouter and OpenCode attribution headers to every provider request (other providers ignore them); OpenCode Go requires `x-opencode-session` in particular. The body-level OpenRouter `session_id` is only injected for an agent-loop request the router actually routed to OpenRouter, since unknown body fields may be rejected. The classifier sets its own provider-specific headers directly. pi does not expose response headers for failed requests, so cooldowns are derived from the failure text.
- **Modularized Design**: Strictly follow this module layout:
  - `extensions/types.ts`: Shared interfaces and type definitions.
  - `extensions/config.ts`: Configuration loading, normalization, and merging.
  - `extensions/routing.ts`: Core routing logic (classifier, gating).
  - `extensions/failover.ts`: Failure classification and per-model-slug cooldowns.
  - `extensions/provider.ts`: Virtual-model definitions and `route()` (tier/model selection, cooldowns, image filtering, thinking clamping).
  - `extensions/compaction.ts`: Percentage-based proactive compaction policy.
  - `extensions/state.ts`: Reads `pi.virtual-model-state` entries from the session branch.
  - `extensions/ui.ts`: Status line rendering.
  - `extensions/commands.ts`: CLI command registrations and completions.
  - `extensions/index.ts`: Main entry point (orchestrator).

## Routing Decision Logic

Routing follows a tiered system (`high`, `medium`, `low`) and an ordered decision flow:

### Phase 1: Intent Analysis

1. **Manual Pin**: Use tier pinned via `/router pin` if set.
2. **Google Thinking Lock**: Preserve the exact model/tier when a Google tool-result continuation is detected.
3. **LLM Classifier (Optional)**: Call `classifierModels` for intent categorization. Has final say unless overridden by a pin. It runs on new user turns and on configured tool-continuation triggers (count, consecutive failures, interval).
4. **Remembered tier**: Without a classifier decision, reuse the tier of the previous decision; fall back to `medium` when there is none.
5. **Router-owned thinking**: The chosen model's own `thinking` wins over the tier's `thinking` default, and that level is mirrored into pi (`pi.setThinkingLevel`) so the footer/picker stay truthful. A manual level (`shift+tab`, `/thinking`) does not override routed requests.

### Phase 2: Requirement Matching (in `provider.ts`)

The router walks the candidate chain of the chosen tier (its `models` array in order, primary first), escalating to higher tiers only when a tier has no usable model, and skips:

1. **Images**: models whose `input` lacks `image` when the recent context contains one.
2. **Cooldowns**: slugs benched by `failover.ts` (rate limit, transient, auth failures).
3. **Credentials**: models whose provider has no configured auth (`modelRegistry.hasConfiguredAuth`).
4. **Failed model**: the model carried by `request.failed`, or else by the last failed assistant message. Skipped even when its failure was never benched, which keeps an unclassified error from costing a request every turn.
5. **Rotation**: within the decided tier, the last-used model (`lastDecision.targetLabel`) leads and the rest keep configured order, so a working fallback stays in use until the tier changes.

If no candidate complies, a benched or just-failed model is used as a last resort instead of failing the request.

Context fit is pi's job: it compacts before sending a request that does not fit the routed model. The router only adds proactive compaction on top, via the percentage policy in `compaction.ts`.

### Phase 3: Execution

The thinking level is clamped with pi-ai's `clampThinkingLevel` (upwards first), so a target that only supports higher levels is never dumbed down. `direct` requests (compaction summaries, extension calls) never classify and never mutate persisted routing state.

## Coding Standards

- **TypeScript**: Strictly adhere to TypeScript. NEVER use the `any` type; prefer specific types or `unknown`.
- **Functions**: Always use arrow functions (`const myFunc = () => ...`) instead of function statements (`function myFunc() ...`) for consistency and lexical scoping.
- **Imports**: Use top-level static imports over inline `import()` or `require()` calls for consistency and cleaner ESM code.
- **State Management**: Return state from `route()` (pi stores it as a `pi.virtual-model-state` entry on the branch); append the same entry type from `/router` commands that change state outside a request. State changes on every request are waste — return `undefined` when nothing routing-relevant changed.
- **Error Handling**: Bench a failed model slug via `failover.ts` and let pi retry; never loop inside the router. Context overflow must not bench a model.

## Documentation Reference

- `docs/ARCHITECTURE.md`: Detailed architectural deep dive.
- `README.md`: Usage and installation guide.
- `extensions/` source is the reference for configuration structure (`extensions/config.ts` + README config fields).
