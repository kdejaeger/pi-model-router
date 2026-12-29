# Changelog

All notable changes to `@kdejaeger/pi-model-router` are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this
project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

<!--
Pi shows the headings newer than the last recorded version at the start of a non-resumed
session (nothing on a first install), then records the version from package.json. A release
therefore has to change the version and add a matching `## [x.y.z]` heading together: rename
`[Unreleased]` and bump the version in the same commit. Keep `CHANGELOG.md` in the package.json
`files` array, or installed copies will not ship it. Write absolute links: pi does not rewrite
extension changelog links (only its own), so a relative link resolves to nothing.
-->

## [Unreleased]

### Added

- `/router why` explains the last routed decision — model, thinking level and the
  classifier's reasoning — and prints the active profile's tier ladder with the tier that
  served last marked, the active pin and how to change it.

## [0.6.0] - 2026-11-21

### Changed

- The classifier prompt notes that switching tiers might also swap the model, so the prompt
  cache already built for the current one would not be reused.
- **Breaking:** a tier lists its candidates in a `models` array instead of `model` +
  `fallbacks`. The first entry serves the tier, the rest are fallbacks. `model` and
  `fallbacks` are no longer read; a config that still uses them warns with the tier name,
  and a tier left without a `models` array is disabled.
- Each model entry accepts its own `thinking`, so a fallback can think at a different level
  than the primary. The tier's `thinking` remains the default for entries that omit it. An
  entry may be a bare `"provider/model"` string, shorthand for an entry without `thinking`.
- Requires pi `^1.5.2` (peer dependency); older pi versions are no longer supported.

### Fixed

- A working fallback stays in use instead of returning to the primary on the next turn of
  the same tier: the chain is rotated so the last-used model leads, and a retry from a
  fallback advances to the _next_ fallback rather than back to the model that failed first.
- A model whose failure the cooldown rules do not classify is no longer retried on the next
  request; a context overflow keeps the model, since pi compacts and retries instead of
  switching. Previously only retries skipped it, so an unrecognised error cost one failed
  request per turn for the rest of the conversation.

## [0.5.0] - 2026-11-08

### Changed

- **Breaking:** profiles are registered as native pi virtual models
  (`pi.registerVirtualModel`), so pi owns dispatch, retries, compaction and session state.
  The delegating `router` provider is gone; assistant messages record the physical model,
  which keeps replay, `/session` cost and prompt caching native. Configuration is unchanged.
