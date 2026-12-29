# @ink-indexer/indexer

Follows Ink mainnet and writes InkyPump V2 launches, curve trades, bonds and Uniswap v4 swaps, NFT collections, drops, mints, listings, sales and stats, NFTX pools, sales, listings and floor-token auctions, and hourly totals for every Uniswap v4 pool, into Postgres as normalized events. AGPL-3.0-only.

    pnpm start                                  # backfill to head, then follow new blocks
    pnpm backfill --from <block> [--to <block>] # re-scan a range; safe to repeat
    pnpm backfill --from <block> --sources nft-sales,nft-launches
    pnpm backfill --from <block> --block-reads 2 # block reads in flight, 1 to 16 (default 4)
    pnpm nft:mark <contract> <real|filtered|continuous|drop|clear> [--max-supply <n>]
    pnpm nft:auction <auction> <contract>       # link an auction to a collection by hand
    pnpm quarantine clear <source>              # lift a source's live pause (see below)
    pnpm nft:collections-from-sales             # one-time: a collection row for each contract with sales and none

`--sources` limits a backfill to some source groups. The default is every source.

| Name | What it backfills |
| --- | --- |
| `hookit` | Hookit launches, Classic curve trades and graduations |
| `sentrylauncher` | Sentry V4 and V5 launches and their pools |
| `nft-mints` | ERC-721 and ERC-1155 mints and burns, SeaDrop logs |
| `nft-sales` | Seaport sales |
| `nftx` | NFTX collections, pool prices, sales, listings and auctions |
| `nft-launches` | Chimera campaigns, their tokens and their pools |
| `tsunami` | Tsunami launches, curve trades and graduations |
| `inkfun` | ink.fun launches, curve trades and migrations |
| `inkypump` | InkyPump launches, curve trades and bonds |
| `v4-swaps` | Swaps in the Uniswap v4 pools of tokens in the pool registry, and transfers of those tokens to the dead address and, for Hookit and Sentry tokens, to the zero address |
| `v4-hours` | Every Uniswap v4 pool creation and swap, for the hourly totals |
| `v4-pools` | Uniswap v4 pool creations only, for pools older than the `v4-hours` range |

The other commands:

- `nft:mark` sets a collection's verdict (`real`, `filtered`) or kind (`continuous`, `drop`) by hand, or `clear`s both, and re-evaluates it. `--max-supply <n>` also sets the collection's max supply for contracts that do not report one, which wins over the contract's own answer until the mark is cleared.
- `nft:auction` links a stored auction to a collection and keeps it, for an auction the automatic check missed. The running indexer announces it at its next batch, with no restart.
- `nft:collections-from-sales` creates the collection rows that sales from before ADR 0023 did not, logs how many, and leaves discovery to `start`. It writes no events, so it can run beside `start`.

`backfill` can run beside `start`. Each of its writes reads the chain head, confirms the rows below it and waits while a row it cannot confirm yet is below it, so readers of `where confirmed and id > $1` see every row in order.

- **One rule.** The platform (a name in `INDEXER_SOURCES`, such as `tsunami`) stays out of `INDEXER_SOURCES` while its own backfill runs. `start` follows only the curves and pools it loaded when it started, so a live platform would drop the trades of curves the backfill registers after that, and a reload after a failed batch would load history only as far as the backfill has got.
- **Overlap.** The backfill's source groups (`--sources`, such as `tsunami` and `v4-swaps`) may overlap what `start` writes: duplicate rows are dropped, the ath only rises, a dead balance is written only for a newer block, and `start` reads the dead balance (and, for a Hookit or Sentry token, the total supply) of a token again when it starts following it.
- **Hand-over.** Give the backfill a `--to` at or below the live cursor. When it is done, stop `start`, run `backfill --from <to + 1> --to <cursor block>` for the last blocks, add the platform to `INDEXER_SOURCES` and start again (ADR 0038).
- **Refused blocks.** A backfill that is refused a block the endpoint has not served yet retries it with a growing wait. After 10 minutes on one block it exits with code 1 and prints the `--from`, `--to` and `--sources` to resume with.
- **Load.** It logs the per-endpoint `rpc calls` summary like `start`, and `--block-reads` lowers the load on the endpoints.

### Skipped and paused sources

When the database refuses one source's rows as bad data (a data exception or an integrity violation), the indexer reruns the span without that source, so the other sources keep it, and records a skip of the source and its blocks. If the same source fails again within its next two spans that carried its data, or an event refers to a launch that is not stored, the source is paused: live ticks leave it out, a restart keeps it out, and the others keep running.

- **Records.** Each skip and pause is a row in `indexer.quarantine` with the source, the kind (`skip` or `pause`), the mode (`live` or `backfill`), the first and last block, the SQLSTATE, the database message, the sources a replay covers and `cleared_at`. The log line and the error report for each row carry the replay steps.
- **Replaying `inkypump`, `v4`, `v4totals` or `nft`.** Run `pnpm backfill --from <first block> --to <last block> --sources <replay sources>` beside `start`. For `inkypump`, also run `pnpm backfill --from <first block> --to <a block at or below the live cursor> --sources v4-swaps`.
- **Replaying `inkfun`, `tsunami`, `hookit`, `sentrylauncher` or `nftx`.** These sources follow only the curves or collections they loaded, so the replay runs to the cursor:
  1. Run `pnpm backfill --from <first block> --to <a block at or below the live cursor> --sources <replay sources>` beside `start`.
  2. Stop `start`.
  3. Run `pnpm backfill --from <that --to + 1> --to <the cursor block> --sources <replay sources>`.
  4. Run `start` again.
- **Handling a pause.** Deploy the fixed release (the source stays paused through the restart), run the same backfill beside `start`, stop `start`, run the final `pnpm backfill` to the cursor block, run `pnpm quarantine clear <source>` and start again.
- **`pnpm quarantine clear <source>`.** It takes `inkypump`, `inkfun`, `tsunami`, `hookit`, `sentrylauncher`, `v4`, `v4totals`, `nft` or `nftx`, lifts that source's open live pause and logs `quarantine cleared` with the pause's first block and creation time, or `no open pause`. Skips and backfill rows are not touched.
- **Backfill rows.** A backfill records its own rows too: a skip or a source left out of the run, with the blocks it missed. Those rows are resume notes. A skip of a source that follows only what it loaded (`inkfun`, `tsunami`, `hookit`, `sentrylauncher`, `nftx`), and a skip of InkyPump (recorded with `inkypump,v4-swaps` for its pool swaps), records the range through the end of the backfill. A skip of `v4`, `v4totals` or `nft` records the skipped span. The line `resume with pnpm backfill --from <first block> --to <last block> --sources <replay sources>` is the command that covers them.

Under a supervisor (systemd, launchd, a container) run the entry point directly, from the repository root, so signals reach the process and the exit code is the process's own. `--env-file` fails if `.env` is missing (`pnpm start` tolerates that):

    node --env-file=.env --import tsx apps/indexer/src/main.ts start

Environment variables. All are optional except `DATABASE_URL`. An invalid value is logged as a warning and its default is used.

| Variable | Description |
| --- | --- |
| `DATABASE_URL` | Postgres connection string. Required. |
| `INK_RPC_WS_URLS` | RPC endpoints, comma-separated. Defaults to Ink's public endpoints. |
| `LOG_LEVEL` | Minimum log level. Default `info`. |
| `SENTRY_DSN` | [sentry.io](https://sentry.io) DSN for fatal and stall exits and for warnings about launches that cannot be indexed in full. Empty turns error reporting off. |
| `SENTRY_RELEASE` | Release name reported to sentry.io, normally the deployed git tag. |
| `INDEXER_SOURCES` | Platforms to run, comma-separated. Defaults to all. An unknown or repeated name stops the start. |
| `OPENSEA_API_KEY` | OpenSea API key. Without it, only the chain sources run. |
| `OPENSEA_REQUESTS_PER_HOUR` | Hourly request budget, shared by every process using the key. Default 500. |
| `OPENSEA_MIN_INTERVAL_MS` | Shortest gap between two requests on the key. Default 300. |
| `NFT_HISTORY_START_BLOCK` | Block the mint backfill started from. Defaults to the first stored mint. |
| `TICK_MIN_INTERVAL_MS` | Shortest time between the starts of two live ticks, 0 to 60000. Default 0. |
| `IPFS_GATEWAY` | HTTPS origin of the gateway for ink.fun metadata and images. |
| `TSUNAMI_IPFS_GATEWAY` | HTTPS origin of the gateway for Tsunami metadata. |
| `HOOKIT_IPFS_GATEWAY` | HTTPS origin of the gateway for Hookit metadata. |

The default gateways are listed in [`.env.example`](../../.env.example). `backfill` without `--sources` covers the enabled platforms.

| Platform | `INDEXER_SOURCES` | Backfill names |
| --- | --- | --- |
| Hookit.fun | `hookit` | `hookit`, `v4-swaps`, `v4-hours` |
| Sentry | `sentrylauncher` | `sentrylauncher`, `v4-swaps`, `v4-hours` |
| OpenSea | `opensea` | `nft-mints`, `nft-sales` |
| NFTX | `nftx` | `nftx` |
| Chimera | `chimera` | `nft-launches`, `v4-swaps`, `v4-hours` |
| Tsunami | `tsunami` | `tsunami`, `v4-swaps`, `v4-hours` |
| ink.fun | `inkfun` | `inkfun`, `v4-swaps`, `v4-hours` |
| InkyPump | `inkypump` | `inkypump`, `v4-swaps`, `v4-hours` |

The NFTX source follows its contracts from the block they were deployed at and needs no setting. Collection names in NFTX's web addresses come from its public API, at most three lookups per batch; a failed lookup is retried after five minutes and never stops ingestion.

NFT rows are pruned daily at 03:30 UTC: mints, burns and SeaDrop mints after 8 days, sales after 90 days, stats after 8 days, expired listing state, ranks after 7 days, and `nft.listing` events after 48 hours. Before deleting, the prune writes each finished day's last floor, owners, listed count, supply and mint count per collection to `indexer.nft_days`, which is kept.

Hourly price and volume of every Uniswap v4 pool is in `indexer.v4_pool_hours`, and `indexer.v4_pool_hours_all` adds the hours still being collected (ADR 0056). `sqrtPriceX96` and amounts are in the pool's raw units; `zero_for_one` swaps pay `currency0`. It runs with any platform that reads `v4-swaps`.

Endpoints:

- **HTTP form.** Each `ws://` or `wss://` entry also gives an HTTP URL (same host, port, path and query, `https` for `wss`). An `https://` or `http://` entry is used as given for reads. Every host must serve HTTP RPC at that URL, and a keyed path may differ between the two forms, so write the HTTP form if it does.
- **What uses which.** Reads and `getLogs` use HTTP. `ws(s)` entries are used for new-head notifications, and with only `http(s)` entries the indexer polls for heads every second.
- **Failure handling.** Every request has a 15 second limit including its body and moves to the next endpoint on failure. Repeated failures are logged at error level and retried. A log endpoint that cannot be reached is skipped for 60 seconds.
- **Ordering.** Reads follow recent success and latency, not the listed order; the order breaks ties for `getLogs`.
- **Stale heads.** A tick whose head is not above the cursor reads every endpoint's own head and uses the highest. An endpoint that is stuck on an old block is logged once as `stale head from <host>`.

Exit codes:

- `0`: after SIGINT or SIGTERM (the running tick finishes first, up to 10 seconds) or a finished `backfill`. Only `start` handles signals: `backfill` has no signal handler, so SIGTERM ends it with exit code 143 and no cleanup.
- `1`: on data or database errors, when a backfill is refused one block for 10 minutes, and when `start` stalls. A stall is the stored cursor staying behind the chain head for 5 minutes, no chain head being fetched for 5 minutes, or no tick completing without error for 5 minutes while the cursor is not moving (for example a read endpoint stuck behind the cursor). Restart it with a supervisor.
- `2`: bad usage or missing configuration.

How it works: `docs/adr/0008-ingestion-loop-and-reorgs.md`, `0009-hook-discovery.md`, `0010-log-range-routing.md`, `0011-progress-from-curve.md`, `0014-http-reads-and-stall-exit.md`, `0033-uniswap-v4-swaps-and-pool-registry.md` and `0034-events-schema-version-2.md` and `0035-inkfun-source.md`. NFTs: `0016-nft-chain-sources.md`, `0017-opensea-source.md`, `0026-gate-1-shared-links-and-copies.md`, `0018-off-chain-events.md` and `0019-opensea-shared-budget.md`. NFTX: `0041-nftx-source.md`, `0042-combined-floor.md`, `0043-mint-milestones-for-every-real-collection.md` and `0044-floor-token-auctions.md`.
