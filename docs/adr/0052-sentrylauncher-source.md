# 0052. Sentry launchpad source

Date: 2026-12-19
Status: Accepted

## Context

Sentry (sentry.trading) is a token launchpad with two factories: V4 (block 52,014,353, pools in Uniswap's PoolManager) and V5 (block 63,876,573, pools in Calamari's). A launch puts the whole supply into one pool position and the token trades at once. Pairs are not only ETH: V4 allows nine, and either factory can add more. Token contracts carry no metadata. Sentry also lists two tokens, IKA and QWIRE, that no factory launched. Both factories are upgradeable, and V5's source is not published.

The name `sentry` already means the error monitor in this repository, so the launchpad is `sentrylauncher` in code, settings and logs.

## Decision

- **Trust.** A launch counts only when one of the two factories emits it and its pool is in that factory's PoolManager. The pair, hook and tick range come from the `Initialize` and `ModifyLiquidity` logs of the launch transaction. When V5 names a pair, it must match. A launch that fails a check is skipped with a warning and a report.
- **Any pair.** The indexer keeps no pair list.
- **IKA and QWIRE** are matched by token and pool id, from the logs of their pool's block, because QWIRE's liquidity came in a second transaction. The creator is the sender of the `Initialize` transaction.
- **Pool logs.** The source reads `Initialize` and `ModifyLiquidity` of both PoolManagers with a standing filter, unlike Chimera (ADR 0050), which reads them per campaign. The filter is bound to addresses, so it merges with the other address filters and adds no request (ADR 0021).
- **The hook's own swaps.** As for Hookit (ADR 0039), a swap whose sender is the pool's hook moves the price and is not a trade, and transfers to the zero address lower a token's supply.
- **Images and links** come from Sentry's token API at launch, asked again while the API does not know the token or has no logo. A failed request leaves the launch without them and never stops ingestion. The host is fixed in code, redirects are refused, the body is limited to 256 KB, every field is checked, and only token addresses are sent. A backfill waits out HTTP 429; the live loop does not.
- **Warnings.** While live, a factory's pair change or upgrade is reported. A factory launch log that does not decode is reported as for other trusted contracts.

## Consequences

- A launch block adds one multicall for supplies, one for names, a block read and at least one API request.
- A token the API never knows costs three requests, one second apart.
- A pool that a hook deepens later is valued with its launch range, the limit Hookit pools have.
- V3 tokens that Sentry lists are not indexed.
