# 0053. Hookit V3 launches

Date: 2026-12-19
Status: Accepted

## Context

Hookit's V3 factories launch a token into its pools the same way the Master factories do (ADR 0039), with other event signatures. A V3 pool's modules are plugins of its hook, so the launch bitmask does not cover all of them: Anti-MEV is a plugin. V3 factories revert on the views the source uses to read back a missing configuration. Hookit publishes its launches at `https://www.hookit.fun/api/launches`.

## Decision

- **Factories.** Five V3 factories are trusted for the V3 `TokenLaunched`, `MarketLaunched` and `LaunchConfigured`, and for `DevBuyExecuted`, whose signature is unchanged. A V3 event from a Master factory, and a Master event from a V3 factory, is ignored.
- **Same launch event.** Ticks and pair come from `MarketLaunched`, which V3 emits for a single market too. The fee and the module bitmask come from `LaunchConfigured`; the bitmask layout is the Master one. A V3 launch is written as a Master launch is.
- **Incomplete launches.** A launch without its `LaunchConfigured`, or without a `MarketLaunched` for each of its markets, is skipped with a warning and a report. The rest of the span is ingested.
- **Anti-MEV.** A launch has it when its own hook emits `PluginsAttached` for one of its pools with module id 47 (`AntiMevV2Plugin`), in the launch transaction.
- **`customHook`** is false: a V3 pool takes its hook from Hookit's hook registry.
- **Unknown factories.** While live, the source reads Hookit's launch list once an hour, without delaying the tick, and reports each factory it does not know, once. A new factory is added in code.
- **Metadata fallback.** When a launch's own metadata cannot be read, its logo, links and description come from `/api/launches/<token>`: one try, and only for the token asked about. This applies to every Master and Classic launch too.
- **API limits.** The host is fixed in code, redirects are refused, a request times out after 3 seconds, and the body is limited to 256 KB for one launch and 4 MB for the list, which holds every launch.

## Consequences

- A V3 launch adds no `eth_getLogs` request: the four new topics join the Hookit filter.
- A launch whose metadata cannot be read can wait up to 3 more seconds.
- A plugin added by a successor module id is not reported as Anti-MEV until the id is added.
