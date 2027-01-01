# 0050. Chimera token supply

Date: 2026-12-10
Status: Accepted. The accepted pool hooks and PoolManagers are set by [ADR 0057](0057-chimera-pool-hooks-and-skip-reports.md).

## Context

A Chimera token is an ERC-404 pair. Activating an NFT burns `unit()` tokens to the zero address and makes the NFT permanent; redeeming it mints them back. `totalSupply()` alone therefore moves with every activation (WIRED reads 164 of 999), and a market cap valued on it would be wrong by the share of tokens held as NFTs.

Until now the indexer read a Chimera campaign for its collection only. The token and its Uniswap v4 pool were not registered, so no Chimera trade was indexed.

## Decision

- **Constant supply.** A Chimera token's market cap uses `totalSupply + permanentSupply × unit`, which activating or redeeming an NFT does not change. It is read once, in one multicall, when the pool is registered, at the block the `v4` source reads state at, and is never lowered by transfers to the zero address. The dead-address subtraction every token gets stays.
- **One decoder for the campaign.** The `nft` source decodes `CampaignCreated`. Besides `nft.launch` and the `nft_launches` row it writes the `indexer.tokens` row, registers the pool and emits `launchpad.launch` under its own `sub` (`token`), because `nft.launch` already holds that log under the empty one and the events table is unique on the log and its `sub`.
- **Pool key and launch range from one `getLogs`.** At the campaign's block, the PoolManager's `Initialize` gives the currencies and the hook, and the first `ModifyLiquidity` that adds liquidity gives the launch range, which the pool is registered with so the quote side is not valued as full range. There is no standing `Initialize` filter on the PoolManager. A campaign whose pool hook is not ChimeraHook404, whose currencies do not include the token, with no liquidity, or whose supply read reverts is skipped with a warning and keeps its `nft.launch`.
- **Order.** The `nft` source runs before the `v4` source, so a campaign's pool is registered when the span's swaps are read and its `tokens` row is written before their `trades` rows.
- **Rollback.** The supply is stamped with the campaign's block, so a rollback never refreshes a Chimera token from its plain `totalSupply()`.
- **Platform.** The `chimera` platform includes the `v4-swaps` group. Migration 0021 adds the `chimera` hook kind and ChimeraHook404's `indexer.hooks` row.

## Consequences

- Each campaign costs one `getLogs` and, per span, one multicall.
- **Adding the existing tokens:** run `pnpm backfill --from 58346281 --sources nft-launches,v4-swaps` beside `start` with `chimera` out of `INDEXER_SOURCES`, then the final stop of ADR 0038. Replaying `nft-launches` marks the collections `verdict_dirty`, which only reruns their verdict. Replaying `v4-swaps` from that block re-reads every registered pool; duplicates are dropped, so it costs time, not correctness.
- A skipped or paused `nft` span that holds a Chimera campaign is replayed with `--sources nft-launches,v4-swaps`; the printed replay steps name only the `nft` groups, so `v4-swaps` is added by hand. The running process registers a replayed pool at its next reload, so the final stop (ADR 0038) or a restart follows the replay; until then the live loop does not index that token's swaps.
