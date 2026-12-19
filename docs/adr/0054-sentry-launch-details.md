# 0054. Fee, starting market cap and late details for Sentry launches

Date: 2026-12-19
Status: Accepted

Adds to [0052](0052-sentrylauncher-source.md). Amends [0018](0018-off-chain-events.md) with a third id namespace.

## Context

Readers of a Sentry `launchpad.launch` need the fee the token takes on each trade and the value it started at. Sentry's token API can take from 30 seconds to 5 minutes to list a new token, so many launches are stored without a logo and links.

## Decision

- **`feeBps`.** A V5 token's fee is the sum of the shares that `schedule(token)` returns on `0x279B9c78E9D2D64bAe92F7eB0FF3519D958EFF6c`. It is read at the launch block, in the multicall that reads the token's name and symbol, so a launch block adds no request. A failed or empty answer, or a sum above 10,000, gives null and the launch is stored. V4 tokens have null.
- **`startMarketCap`.** The price in the pool's `Initialize` log times the total supply, in quote base units.
- **Both fields are optional** on `LaunchEvent`, so the schema version does not change.
- **`launchpad.details`.** While the indexer runs under `start`, it reads the Sentry launches of the last 10 minutes that have no logo and no details event, and asks the API for all of them in one request every 15 seconds. A token gets one event when its logo appears, or at 10 minutes when the API has links its launch lacks. The list comes from the database, so a restart rebuilds it. A backfill does not look details up.
- **The launch row is not rewritten.** Readers follow new rows by id, so a change to an earlier row would not reach them.
- **Synthetic id.** The event has no transaction: its `txHash` is `launchpad:details:<token>` with `logIndex` 0. It is written as an off-chain event (ADR 0018), so it is stamped with the cursor block, and a rollback moves it instead of deleting it. The id also limits a token to one such event.

## Consequences

- The lookup has its own timer and takes the store lock only to write, so it does not delay the live loop.
- A token the API lists after 10 minutes, or one still waiting when the indexer has been stopped for 10 minutes, gets no logo.
- A launch removed by a reorg can leave its details event. If the same token launches again, that event still describes it.
