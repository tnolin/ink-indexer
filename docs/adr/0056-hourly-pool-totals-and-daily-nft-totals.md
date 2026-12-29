# 0056. Hourly pool totals and daily NFT totals

Date: 2026-12-29
Status: Accepted

## Context

Charts need price and volume over time.

- The `v4` source keeps the swaps of registered launchpad tokens only (ADR 0033). The other pools' swaps are in the same responses (ADR 0051) and are dropped.
- `nft_stats` and the mint rows are deleted after 8 days (the prune).

## Decision

**A separate source.** `v4totals` reads `Initialize` and `Swap` from both PoolManagers. It runs whenever `v4-swaps` does, with no setting, and shares the swap request (ADR 0021). The `v4` source, its events and `indexer.trades` are unchanged.

| Table | Rows |
| --- | --- |
| `v4_pools` | Every pool created: manager, pool id, currencies, hook, block |
| `v4_swaps` | Swaps not yet summed |
| `v4_covered` | The block ranges whose swaps have been read |
| `v4_pool_hours` | One row per pool and UTC hour: open, high, low and close `sqrtPriceX96`, and per direction the swap count and amounts in and out |
| `v4_pool_hours_all` (view) | `v4_pool_hours` and the hours still being collected, the current one included |

- **Hour from the block number.** On Ink a block's Unix time is its number plus 1733498411, so no block is read for it.
- **Trades.** A swap sent by the pool's own hook moves the price and is not counted.
- **When an hour is written.** Its whole block range has been read, by the live loop or a backfill, and the range reaches 600 blocks past its end. The raw swaps are deleted in the same transaction. A written hour is not rewritten: reading its blocks again stores nothing.
- **Backfills stop at the cursor.** A rollback starts from the live cursor, so a backfill stores no swap, pool or read range above it. The live loop reads those blocks. With no cursor yet, the whole range is stored.
- **Unknown pools.** A swap of a pool whose creation has not been read stays in `v4_swaps` until it is, because the hook decides whether it is a trade.
- **Reorgs.** A rollback deletes swaps and pools above the fork and cuts the read ranges back to it.
- **Reorg detection.** Each span lists one log block, the newest, so the stored block hashes cover as many spans as before. The loop no longer reads a block again when that log block is the span's last.

**Backfill names.** `v4-hours` reads every pool creation and swap. `v4-pools` reads creations only, for pools older than the range the swaps are wanted for.

**Daily NFT totals.** The daily prune first writes `nft_days`: per collection and finished UTC day the last floor, owner count, listed count and supply, and the mint quantity (capped at the largest value the column takes). The rows are kept. A day's mints are null when some of its mint rows may already be gone. Migration 0023 fills past days from the `nft.stats` events.

## Consequences

- No extra `eth_getLogs` request per span. A live tick may read one more block, to check the hash of a swap block below the span's end.
- A reorg deeper than 600 blocks would leave a written hour with removed swaps.
- An hour that is only partly read stays in `v4_swaps` until the rest is read: the hour of the first start after the upgrade, until the backfill covers it.
- Without the `v4-pools` backfill, swaps of older pools accumulate in `v4_swaps`.
- The daily NFT totals are written by the prune, which runs with the `opensea` platform.

## Measured

On the public endpoints, one day of 374,000 trades took 2 minutes and 75 log requests and added 10,900 hourly rows (5.5 MB). Reading every earlier pool creation took 42 minutes and about 6,500 requests and found 38,000 pools (19 MB). Ninety days comes to about 4 hours and 0.5 GB.
