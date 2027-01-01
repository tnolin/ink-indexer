# Changelog

Notable changes are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and versions follow [Semantic Versioning](https://semver.org/).

## Unreleased

## [indexer-v0.14.4] - 2027-01-01

### Fixed

- Indexer: the page of a collection just launched on Chimera is read every minute for up to an hour until it has a name and an image.

## [indexer-v0.14.3] - 2027-01-01

### Fixed

- Indexer: the default endpoint `rpc-qnd.inkonchain.com`, which no longer answers, is replaced by `rpc-ten.inkonchain.com`.

## [indexer-v0.14.2] - 2027-01-01

### Fixed

- Indexer: tokens launched on Chimera's new pool hook are indexed, with their trades.
- Indexer: skipped launches and changed launchpad contracts are reported to Sentry as errors.

### Security

- `ws` updated to 8.23.4 for GHSA-rx28-c24h-x234, GHSA-w7p6-25gg-jppr, GHSA-8862-65x6-997w and GHSA-25qv-j4h4-x525.

## [indexer-v0.14.1] - 2026-12-30

### Fixed

- Indexer: a backfill no longer scans the whole events table on every step.
- Indexer: the farm wallet check for NFT mints reads fewer rows.
- Indexer: a backfill start skips tokens newer than the backfill when it reloads all-time highs.

## [indexer-v0.14.0] - 2026-12-29

### Added

- Indexer: every Uniswap v4 pool on Ink, and its price and volume per hour, in `indexer.v4_pool_hours` (`v4_pool_hours_all` includes the current hour). See ADR 0056.
- Indexer: daily floor, owners, listed count, supply and mints per NFT collection, kept in `indexer.nft_days`.
- Indexer: backfill sources `v4-hours` and `v4-pools`.

### Upgrading

- Migration `0023` runs at the first start and fills past NFT floors and owners.
- Past pool hours need two backfills, which can run beside `start`. Run them in this order, with a `<first block>` for the history you want and a `<cursor block>` at or below the live cursor, taken after the new release has started (a `v4-pools` or `v4-hours` backfill stores nothing above the live cursor):
  1. `pnpm backfill --from 1 --to <first block> --sources v4-pools`
  2. `pnpm backfill --from <first block> --to <cursor block> --sources v4-hours`
- Until the first backfill is done, swaps of older pools are held in `indexer.v4_swaps` and are not in the totals.

## [indexer-v0.13.1] - 2026-12-21

### Changed

- Indexer: `nft.listing` events are deleted 48 hours after they are written. Other events are kept. See ADR 0055.
- Docs: shorter README with a diagram and links to each platform; contract addresses are in `docs/contracts.md`.
- SDK: the README lists the decoder for each platform, and `examples/decode-launches.ts` prints Sentry launches.

### Upgrading

- The first prune of a large database can take a while.
- The deleted rows leave free space inside `indexer.events`. `vacuum full indexer.events` returns it to the disk, but locks the table while it runs.

## [indexer-v0.13.0] - 2026-12-19

### Added

- Events: `launchpad.launch` has the optional `feeBps` and `startMarketCap`, set for Sentry launches (`events-v7`).
- Events: `launchpad.details`, a token's logo and links listed after its launch (`events-v7`). A reader that handles every event type needs a case for it.
- Indexer: the trade fee and starting market cap of Sentry launches. See ADR 0054.
- Indexer: a `launchpad.details` event when Sentry lists a token's logo or links after its launch.

### Upgrading

- Launches already stored keep their rows without the two new fields.

## [indexer-v0.12.0] - 2026-12-19

### Added

- Indexer: Hookit V3 launches, their pools and their trades, from five V3 factories. See ADR 0053. Launches made before the upgrade are added with `pnpm backfill --from 64054968 --sources hookit,v4-swaps`.
- Indexer: a warning when Hookit's API lists a factory the indexer does not know.
- Indexer: a Hookit launch whose own metadata cannot be read takes its logo, links and description from Hookit's API.

## [indexer-v0.11.0] - 2026-12-19

### Added

- Indexer: Sentry (sentry.trading) V4 and V5 launches in any pair token, their pools and their swaps, under the platform `sentrylauncher`. IKA and QWIRE, which Sentry lists without a factory launch, are included. Images and links come from Sentry's token API. See ADR 0052.
- Events: `sentrylauncher` joins `LaunchpadKey` (`events-v6`).
- SDK: decoders for the Sentry factory events, a parser for Sentry's token API, and `launchPool`, which reads a launch's pool from the PoolManager logs.
- Indexer: a warning when a Sentry factory is upgraded or changes its pairs.
- Database: migration `0022` adds the `sentrylauncher` hook kind.

### Changed

- Indexer: swaps and burns are read with a fixed number of `eth_getLogs` requests, however many pools are registered. See ADR 0051.
- Indexer log: a transport taken out of rotation after connection errors now logs "RPC connection error; transport suspended" with the field `suspendedMs` (was "transport benched" and `benchedMs`).

### Upgrading

- `sentrylauncher` is the platform name for `INDEXER_SOURCES`. An unset `INDEXER_SOURCES` enables it.
- Migration `0022` runs on start.
- Run `pnpm backfill --from 52014353 --sources sentrylauncher,v4-swaps` to add the existing Sentry tokens, with `sentrylauncher` out of `INDEXER_SOURCES` until it is done (ADR 0038).

## [indexer-v0.10.2] - 2026-12-16

### Fixed

- Indexer: A collection that is renamed on OpenSea is found again under its new slug and gets stats again. When OpenSea no longer knows a collection by its stored slug, the stored slug is kept and the contract lookup runs at once; the new slug replaces it once OpenSea returns one.
- Indexer: A `getLogs` failure that another endpoint then answers is logged as a warning; an error is logged only when no endpoint answered the span.

## [indexer-v0.10.1] - 2026-12-15

### Fixed

- Indexer: Concurrent stats refreshes of one collection no longer report an error; the later write is skipped.

## [indexer-v0.10.0] - 2026-12-10

### Added

- Indexer: Chimera tokens. A Chimera campaign now also writes its token, registers its Uniswap v4 pool with the launch's tick range and emits `launchpad.launch` (`startsInPool` true); the pool's trades are `launchpad.swap` events. Market cap uses the token's constant supply, `totalSupply + permanentSupply × unit`. The `chimera` platform now includes `v4-swaps`. See ADR 0050.
- DB: migration 0021 adds ChimeraHook404 to `indexer.hooks`.

### Changed

- Events: the supply comment on `launchpad.swap` covers Chimera tokens.

### Upgrading

Run `pnpm backfill --from 58346281 --sources nft-launches,v4-swaps` to add the existing Chimera tokens. It marks the five collections for a verdict rerun and re-reads every registered pool from that block, which costs time but not correctness.

## [indexer-v0.9.1] - 2026-12-04

### Changed

- Indexer: launches from Hookit's URC-5 and URC-5 404 factories are indexed.

### Security

- `ws` updated to 8.23 for GHSA-37g9-w4hg-h9qr.

## [indexer-v0.9.0] - 2026-11-29

### Added

- Indexer: a source whose rows Postgres refuses as bad data (SQLSTATE class 22 or 23) is skipped for that span while every other source writes it. It is paused if it fails again within its next two spans that carried data, or if it finds a launch missing. Each skip and pause is recorded in `indexer.quarantine` with the backfill command that replays it. See ADR 0048.
- Indexer: `pnpm quarantine clear <source>` resumes a paused source after its blocks are replayed.
- DB: migration 0020 adds `indexer.quarantine`.

### Changed

- Indexer: backfills read 4 blocks at a time by default (was 8). `--block-reads` still takes 1 to 16. See ADR 0049.

### Fixed

- Indexer: an endpoint whose getLogs range was cut after rate limits grows it back every 2 minutes, so it is used again.
- Indexer: `@sentry/node` 11.19.0, which clears the advisories on `glob` and `minimatch`.

## [indexer-v0.8.2] - 2026-11-25

### Fixed

- Indexer: auction announcements for collections made by NFTX's launchpad had no image, because OpenSea has none for them while the auction runs. A launchpad collection with no image now takes the avatar of its NFTX launch page, so `nft.collection` carries `imageUrl`. Collections already stored are filled on start, and an image from OpenSea replaces it. See ADR 0047.
- Indexer: an OpenSea collection page that names no image no longer clears the image the collection already has.

## [indexer-v0.8.1] - 2026-11-24

### Added

- Indexer: auctions started by NFTX's launchpad. A launch's collection, claim token and auction are stored from its `LaunchCreated` log, and the auction is announced as `nft.auction` with the claim token as `token` and its real currency, in ETH or an ERC-20. The collection is marked real. See ADR 0046.
- Indexer: the second NFTX Locker, with its hook and Listings contract. Collections, deposits, withdrawals, listings, listing sales and pool prices are read from both Lockers. Instant buys and sells through the second Locker's `NFTXFlexZap`, which logs different events, are not read yet.

### Fixed

- Indexer: a collection created in the second NFTX Locker, such as Eye of the Seeker, was never stored. Run `pnpm backfill --from 61714955 --sources nftx` after upgrading to add the collections and trades of that period.
- Indexer: a listing is read from the Listings contract that logged it, and a pool size from the Locker of the collection's generation.
- Events: the `nft.auction` `token` comment says the token the auction sells, which is the claim token for a launchpad auction.

## [indexer-v0.8.0] - 2026-11-19

### Added

- Indexer: NFTX, as the `nftx` platform and backfill name (part of the default `INDEXER_SOURCES`). It follows NFTX collections and their floor tokens, the opening of each Uniswap v4 pool, pool prices, instant sells and buys, listings and listing fills (including fills paid through a Zap). See ADR 0041.
- Indexer: `nft.sale` events for NFTX trades, with `market: "nftx"` and `via` set to `listing`, `instant_sell` or `instant_buy`, and `nft.listing` events for NFTX listings priced at their floor multiple of the pool price.
- Indexer: a collection with an NFTX market has a combined floor, the lower of its OpenSea floor and its NFTX pool price, in `nft.stats` and `nft.listing`. A pool price that moves 1% or more emits `nft.stats`. See ADR 0042.
- Indexer: `nft.launch` for a collection that opens trading on NFTX, and `nft.collection` snapshots with `launchpad: "nftx"` from the collection's creation.
- Indexer: CCA auctions of NFTX floor tokens, followed through `created`, `live`, `price` and `ended` as `nft.auction` events, with the amount raised, the clearing price, the bidders and whether the auction graduated read from the contract as of each event's block. `pnpm nft:auction <auction> <contract>` links an auction the automatic check missed to a collection. See ADR 0044.
- Indexer: `pnpm nft:mark <contract> <mark> --max-supply <n>` sets a collection's max supply by hand, and `clear` forgets it. See ADR 0043.
- Indexer: a Seaport sale whose item goes into the NFTX Locker in the same transaction carries `toPool: true`, and mints into the Locker are no longer stored, counted toward milestones or counted as a minting wallet.
- Events: optional NFTX fields on `nft.collection`, `nft.listing`, `nft.sale` and `nft.stats` (`market`, `via`, `toPool`, `floorMultiple`, `listingType`, `floorMarket`, `nftxFloorWei`, `poolCount`, `nftxSlug`) and the `nft.auction` event (`events-v5`). Schema version stays 2.
- SDK: NFTX and auction log decoding, pool and auction price math, and readers for listings, pool sizes, owners and auction checkpoints at a block.
- DB: migration 0019 adds the `nftx_collections`, `nftx_prices`, `nftx_auctions` and `nftx_auction_bids` tables, the market columns on `nft_sales` and `nft_stats`, the collection slug and a max supply override. `nft_launches` is keyed by collection and launchpad, so a collection can have a Chimera launch and an NFTX launch.

### Changed

- Indexer: `nft.stats` fields only OpenSea knows, `owners`, `volume24hWei` and `sales24h`, can now be `null`: a pool move of a collection OpenSea has no stats for emits them as `null`. Consumers must handle `null` in these fields. See ADR 0042.
- Indexer: mint progress and sold-out events now cover every collection judged or marked real, counted from the indexer's own stored mints, not only SeaDrop drops. A collection marked real by hand gets a stage start after 10 mints. See ADR 0043.
- Indexer: OpenSea listings are now announced whatever their expiry. Listings that live under an hour were dropped before. Every other listing filter is unchanged. See ADR 0045.

### Fixed

- Indexer: `.env.example` lists every platform name `INDEXER_SOURCES` accepts, and says that an empty value runs all of them.

## [indexer-v0.7.1] - 2026-11-10

### Fixed

- Indexer: an ERC-1155 `TransferBatch` or Seaport order whose summed quantity is larger than the database stores (more than 78 digits) is skipped with a warning instead of failing the whole batch. Such a log from any contract used to stop ingestion for every source.
- Indexer: a SeaDrop contract whose `getMintStats` or `totalSupply` call fails with a JSON-RPC error, such as an invalid opcode, is skipped with a warning and its milestones are left out, instead of failing the batch. Rate-limit and connection errors are still retried.
- Indexer: InkyPump launch text and token names and symbols read for Chimera launches are stripped of NUL bytes and lone surrogates and cut to a fixed length before they are stored.
- Indexer: OpenSea collection names, links and handles are cleaned and length-limited. When a collection page is fetched but cannot be stored, the contract is counted as a failed attempt and retried later, so one bad collection no longer takes every discovery slot.
- Indexer: a topic or address list of more than 50 entries in an `eth_getLogs` filter is sent as several requests, and a provider that refuses a list's size makes the chunks smaller. With many registered pools the `v4-swaps` requests used to be retried without end. See ADR 0040.
- SDK: `parseCollection` strips NUL bytes and lone surrogates and bounds the length of every text field. `MAX_STORED_QTY` is the largest quantity the database stores.

## [indexer-v0.7.0] - 2026-11-08

### Added

- Indexer: a log from a trusted contract that carries a topic its source handles but does not decode is dropped with one warning naming its emitter, transaction hash and log index, and the first one of each emitter is reported to Sentry when `SENTRY_DSN` is set. An emitter warns at most once every 10 minutes, with the number of logs dropped since its last warning. Logs of the same topic from other contracts are dropped silently.
- Indexer: a Master launch skipped for want of a configuration is reported to Sentry with its token, transaction, factory and reason.
- Indexer: Hookit launches, from the Master factories (tokens that trade in concentrated Uniswap v4 pools from their first block, with several pools for a multi-market token) and the Classic factory (a bonding curve that graduates into a pool). A launch's name and ticker come from the token's `name()` and `symbol()`, and its image, description and links from IPFS or inline metadata. Classic buys, sells, progress and graduation, and the swaps in every Hookit pool, are indexed too. The platform and backfill name is `hookit`; it also turns on `v4-swaps` and is part of the default `INDEXER_SOURCES`. `HOOKIT_IPFS_GATEWAY` sets the gateway for metadata. See ADR 0039.
- Indexer: swaps in a concentrated pool carry `quoteLiquidity` inside the pool's tick range and `tokenLiquidity`; full-range pools are unchanged. A Hookit pool's own hook swaps update its state and are not events. Swaps by the protocol's buyback contract have that contract as their trader, and a Master launch's dev buy has the buyer named by `DevBuyExecuted` as its trader. `athMarketCap` is kept per pool for a token with several markets.
- Indexer: with `SENTRY_DSN` set, a Hookit graduation whose pool id does not match its pool key is reported to Sentry as a warning, as well as logged.
- Indexer: a Hookit Master launch whose transaction has no `LaunchConfigured` event is indexed from the launching factory's views at the launch block instead of being skipped, and the first such launch of each factory is reported to Sentry when `SENTRY_DSN` is set.
- Indexer: transfers of a Hookit token to the zero address lower its total supply once the token trades in a pool.
- Events: optional `markets` on `launchpad.launch`, the quote asset and pool id of each market of a multi-market token, and optional `tokenLiquidity` on `launchpad.swap`, the token side inside the tick range of a pool that has one (`events-v4`).
- SDK: `readMasterLaunchConfigs`, which reads a Master launch's bitmask, quote, tick spacing and fee from its factory.
- SDK: Hookit decoding, module names, Classic curve math, range-aware reserves (`reservesInRange`), event builders, state reads and metadata parsing.
- DB: migration 0018 adds the `hookit` hook kind, the Hookit hooks, per-pool hook, tick range and ath columns, `tokens.total_supply_block` and the `hookit_curves` table of Classic curve state. `tokens.phase` also accepts `pool`, which Master tokens are stored with because they start in a pool; Classic tokens are `curve` and then `bonded`. `target_raise` and `sale_supply` on tokens can now be null.

### Fixed

- SDK: `decodeSwap` and `decodeTransfer` return null for a log whose data does not decode, so one malformed log no longer fails a span.
- SDK: the InkyPump `decodeLog` returns null for a log whose data does not decode, a hook-created log with missing topics and a trade of an unknown type, as the other decoders do, instead of throwing and failing the span.
- Indexer: a Hookit Master launch whose configuration read fails with an RPC error, including a block the endpoint has not served yet, now fails the span so it is retried instead of being skipped for good.
- Indexer: Tsunami image URLs built from the gateway are limited to 2,048 characters.
- Indexer: a backfill or live span that starts with no pool registered now reads the swaps and burns of pools that other sources register in that span; they were skipped before, so a backfill on an empty database lost its first span's swaps.

## [indexer-v0.6.1] - 2026-11-02

### Added

- Indexer: `backfill --block-reads <n>` (1 to 16, default 8) sets how many block reads a backfill keeps in flight, and a backfill logs the per-endpoint `rpc calls` summary like `start`.

### Changed

- Indexer: a backfill can run beside `start`. A backfill write confirms the rows below the chain head together with its own and waits while a newer row is still unconfirmed, so readers of `confirmed and id > $1` see every row in order. A platform must stay out of `INDEXER_SOURCES` while its own backfill runs; a short stop at the end hands it over. See ADR 0038.

### Fixed

- Indexer: a backfill retries a block an endpoint has not served yet instead of exiting, and reads a token's first burned balance at the live cursor's block instead of the chain head. After 10 minutes on one block it exits with code 1 and names the `--from`, `--to` and `--sources` to resume with.
- Indexer: a token's dead balance never moves back to an older block, and is read again when the live process starts following the token.
- Indexer: a backfill values curve and pool trades against the ath as it stood before its range.

## [indexer-v0.6.0] - 2026-11-01

### Added

- Indexer: Tsunami launches with their name, image, description and links read from IPFS, curve trades, graduation into a Calamari pool, the move of a pool to a new one, and the pool's swaps, backfilled from the original factory's deploy block. The platform and backfill name is `tsunami`; it also turns on `v4-swaps`, and it is part of the default `INDEXER_SOURCES`. Tsunami shares one `eth_getLogs` request with the other launchpads, so a tick makes no extra request. `TSUNAMI_IPFS_GATEWAY` sets the gateway for metadata. See ADR 0036.
- SDK: Tsunami decoding, curve math (price, market cap, progress), event builders and state reads, and metadata parsing.
- DB: migration 0017 adds a `tsunami` hook kind and the three hooks of Tsunami's pools.

### Changed

- Indexer: swaps are read from every PoolManager that holds a registered pool, not only Uniswap's, and a swap counts only when its pool's PoolManager emitted it.
- Indexer: the warning for token metadata that could not be fetched names the launchpad and the token.
- Indexer: an ink.fun or Tsunami event from an unknown contract warns for at most 1,000 addresses, then once that there are more.
- Indexer: backfill reads block senders 8 at a time, and Tsunami launch supplies and metadata alongside them, so a busy range backfills several times faster. The live tick and the rows written are unchanged. See ADR 0037.

## [indexer-v0.5.0] - 2026-10-31

### Added

- Indexer: ink.fun launches with their name, image, description and links read from IPFS, curve trades, the migration into a Uniswap v4 pool and the pool's swaps, backfilled from the factory's deploy block. The platform and backfill name is `inkfun`; it also turns on `v4-swaps`, and it is part of the default `INDEXER_SOURCES`. ink.fun shares one `eth_getLogs` request with InkyPump, so a tick makes no extra request. `IPFS_GATEWAY` sets the gateway for metadata and images. See ADR 0035.
- SDK: ink.fun decoding, curve math (value, price, progress), event builders and state reads, and IPFS metadata parsing.
- DB: migration 0016 adds `indexer.inkfun_curves`, an `inkfun` hook kind and its seeded hook row, and lets `tokens.gain_bps` be null.

## [indexer-v0.4.0] - 2026-10-29

### Added

- Events: schema version 2 and the `launchpad.swap` event for a swap in a tracked Uniswap v4 pool, with the trader, side, amounts, price, `marketCap`, `athMarketCap`, `quoteLiquidity` and `supply`. `launchpad.trade` carries `athMarketCap`, `launchpad.bond` carries `poolManager`, and `launchpad.launch` carries `startsInPool`, `poolId`, `poolManager`, `customHook` and `hookModules`, with `targetRaise` null for a token that has no curve. Rows written earlier keep `v: 1`; `LaunchEventV1`, `TradeEventV1` and `BondEventV1` describe them. Readers that ignore unknown event types keep working. See ADR 0034.
- Indexer: Uniswap v4 swaps for InkyPump's bonded tokens, from a pool registry that the InkyPump source fills at bond. Market cap uses the pool price and the supply outside the dead address, the all-time-high market cap is kept per token across curve and pool, and the trader is the transaction's sender. `backfill --sources v4-swaps` reads the swaps of registered pools. Each tick makes two more `eth_getLogs` requests once a pool is registered. See ADR 0033.
- SDK: Uniswap v4 `Swap` decoding, pool price and market cap math, and a balance read.
- DB: migration 0015 adds `indexer.pools`, seeds it from past bonds, and adds `ath_market_cap`, `ath_block`, `dead_balance` and `dead_balance_block` to `tokens` and `pool_id` to `trades`.

## [indexer-v0.3.8] - 2026-10-28

### Changed

- Indexer: "block not yet served; retrying on next head" and "stale head from <host>" warn at most once per condition in 10 minutes; all other occurrences, including the end of each episode, are logged at debug. When a stretch of short, repeated episodes ends after 10 quiet minutes, one info line "<condition>; stretch ended" gives its start and end time, its episode count and, for stale heads, the hosts. A lagging endpoint no longer produces a warning per retry or per episode. See ADR 0032.

### Fixed

- Indexer: an `eth_getLogs` refusal at the chain tip is recognised for spans that start fewer than 32 blocks below the endpoint's head, up from 5. Refusals on a span starting exactly 5 blocks below the head, and on a 20-block span, were halved and logged as warnings. See ADR 0032.

## [indexer-v0.3.7] - 2026-10-27

### Fixed

- Indexer: an `eth_getLogs` that an endpoint refuses at the chain tip no longer halves that endpoint's range, logs a warning or counts toward the repeated-failure error. This covers the "block range extends beyond current head block" error from an endpoint whose `eth_blockNumber` is a block ahead of the node that answers, and an HTTP 5xx response, when the span starts less than 5 blocks below the endpoint's own head. The blocks are read from the next endpoint or on the next attempt, and the cursor does not move past them. Other errors, a 5xx below the tip, timeouts, rate limits and connection failures are handled as before. See ADR 0031.

## [indexer-v0.3.6] - 2026-10-27

### Fixed

- Indexer: OpenSea errors that keep failing for a collection (a 400, a 5xx, a network error) are retried less and less often in the discovery, metadata, drops, traits and stats jobs: after 5 minutes, 30 minutes and 2 hours, then daily for a 4xx answer such as a 400, and every 2 hours at most for a 5xx or a network error, so an OpenSea outage does not leave collections on a daily retry. They were retried every 5 minutes for good. An answer from OpenSea starts the count again; 404 and 429 handling is unchanged. Migration 0014 adds `nft_job_failures`. See ADR 0030.
- Indexer: an item whose OpenSea rarity rank is above its collection's highest rank (`max_rank`) is treated as unranked. The rank was stored and emitted, so alerts could show "rank 149 / 130". Ranks already cached above the maximum are no longer served.
- Indexer: a cancelled listing only clears the stored listing state when the cancel names the stored order. A cancel for an older order of the same item no longer clears the state of the current listing, so the current listing is not written again at the same price.
- Indexer: a collection filtered by the structure gate is judged again when its minting resumes. A drop that paused for a day counted as ended and stayed filtered after it minted again. The first mint after a day without mints marks the verdict for a new look, once per resume. See ADR 0029.

## [indexer-v0.3.5] - 2026-10-27

### Changed

- Indexer: a listing event carries a floor read within the last 10 minutes. When a listing arrives and the collection's stored floor is older, the indexer reads the floor from OpenSea first, at most once per collection every 10 minutes, and the event carries the new floor and its time. If the read fails or the request budget is blocked, the event carries the stored floor with its own `floorAt`. Before, the floor was read again only after 2 hours, at most once per 30 minutes. See ADR 0028.

### Fixed

- Indexer: gate 1 no longer passes a collection on a link that many collections share, or on a name copied from a verified or manually real collection. An X handle or website on more than 5 collections counts as missing, and a name that matches a verified or manually real collection fails. A manual mark and a verified collection or creator are unaffected. `nft_collections.page_reason` records why gate 1 failed. When a link goes over the limit, the other collections that use it are judged again. Migration 0013 adds the column and marks every collection's verdict to be re-checked once, so some collections that were `real` can become `filtered` after the update. See ADR 0026.
- Indexer: a contract that had items minted before its first stored mint no longer gets `stage_start` and `progress` mint events when it mints again. They were written all at once for a mint that began long before. Its mints, sales, `sold_out` event and collection snapshots are unchanged. See ADR 0027.

## [indexer-v0.3.4] - 2026-10-26

### Fixed

- Indexer: one endpoint answering `eth_blockNumber` with an old block no longer stops ingestion. When a tick's head is not above the cursor, it reads every endpoint's own head and uses the highest, and logs `stale head from <host>` once per incident and `head source recovered` when the head is current again. Ticks that find new blocks make no extra calls. See ADR 0025.

## [indexer-v0.3.3] - 2026-10-26

### Fixed

- A collection with a mint or sale in the last 7 days has its OpenSea page read daily whatever its verdict, and a mint or sale stored for a collection whose page read is more than a day away makes the read due at once. Links added after an early read are now picked up, so gate 1 no longer holds a collection back for a week. See ADR 0024.

## [indexer-v0.3.2] - 2026-10-24

### Added

- Indexer: a sale of a contract with no collection row creates the row, due for OpenSea discovery, as a first mint does. `pnpm nft:collections-from-sales` creates the rows for contracts that already have sales. See ADR 0023.

## [indexer-v0.3.1] - 2026-10-22

### Added

- Indexer: `TICK_MIN_INTERVAL_MS`, the least time between the starts of two live ticks (default 0, a tick on every new block). Early triggers fold into one deferred tick. See ADR 0022.

## [indexer-v0.3.0] - 2026-10-22

### Added

- Indexer: the live tick and backfill read the sources' log filters in fewer `eth_getLogs` requests (5 instead of 8 with every group on) and split the logs back to each filter, so every source receives the same logs as before. See ADR 0021.
- Indexer: a `rpc calls` log line every 10 minutes with each endpoint's requests by method (`getLogs`, `blockNumber`, `getBlock`, `other`) and its rate-limited failures. See ADR 0021.

## [indexer-v0.2.0] - 2026-10-21

### Added

- Indexer: `INDEXER_SOURCES` turns platforms (`inkypump`, `opensea`, `chimera`) on or off with one setting and a restart; the default runs all three. See ADR 0020.

## [events-v2] - 2026-10-21

### Added

- Events: NFT types `nft.collection`, `nft.drop`, `nft.mint`, `nft.listing`, `nft.sale`, `nft.stats` and `nft.launch`, with `NftEvent` and `LaunchpadEvent` unions. Schema version stays 1 and existing types are unchanged, so readers of `events-v1` that ignore unknown types keep working.
- Events table (migration 0003): a `sub` column and a unique key on `(tx_hash, log_index, sub)`, so one log can yield several events, and an `events_type_entity_id` index on `(type, entity, id)`.
- SDK: decoders for ERC-721 and ERC-1155 mints and burns, SeaDrop logs, Seaport sales and Chimera campaigns, SeaDrop mint-stat reads, and OpenSea REST and Stream parsers.
- Indexer: a `Source` interface shared by every protocol (one cursor, one batch transaction, one rollback), with InkyPump and NFTs as the two sources. See ADR 0016.
- Indexer: NFT chain source for mints, burns, SeaDrop, Seaport sales (matched orders merged into one sale) and Chimera launches, with mint milestones and scheduled stage starts.
- Indexer: OpenSea source with REST jobs (discovery, metadata, drops, stats, listed counts, traits samples, item ranks, creator accounts), Stream shards of 50 collections per connection with a firehose fallback, and collection quality checks. See ADR 0017.
- Indexer: OpenSea-derived events with synthetic ids, stamped with the chain cursor's block and moved, not deleted, on a reorg, under an in-process mutex and a Postgres advisory lock. See ADR 0018.
- DB: a request budget shared by every process using one OpenSea key (`opensea_take`, `opensea_block`, `opensea_configure`). See ADR 0019.
- Indexer: `OPENSEA_API_KEY`, `OPENSEA_REQUESTS_PER_HOUR`, `OPENSEA_MIN_INTERVAL_MS` and `NFT_HISTORY_START_BLOCK` settings, `backfill --sources` (`inkypump`, `nft-mints`, `nft-sales`, `nft-launches`) and `pnpm nft:mark`.
- Indexer: a daily prune of NFT rows (mints, burns and SeaDrop mints after 8 days, sales after 90 days).

### Changed

- Collection verdict `junk` is now `filtered`. A development database that applied migrations 0007 or 0009 before this rename must be reset (for the `pnpm db:dev` database, delete `.data/postgres`), because their check constraints still allow only `junk`.

## [indexer-v0.1.2] - 2026-10-20

### Fixed

- A dropped WebSocket no longer leaves a new-head subscription behind. The indexer subscribed again on every subscription error, and viem's reconnect restored the old one too, so each drop added a subscription and every later drop reported an error for each of them (about a million warning lines a day). It now subscribes again only after 30 s without a head, and a repeating error logs once per outage.

## [indexer-v0.1.1] - 2026-10-16

### Fixed

- The new-head subscription is created again after the WebSocket closes or goes silent, with backoff up to 5 minutes. An outage logs one warning when it starts and one line when heads return, instead of a warning every 10 seconds.

## [indexer-v0.1.0] - 2026-10-13

### Changed

- Sentry events drop HTTP, fetch and console breadcrumbs and redact the configured RPC and database URLs.

## [events-v1] - 2026-10-12

### Added

- pnpm monorepo with `sdk`, `events`, `db` and `indexer` packages, CI on Node 22 and 24, and gitleaks secret scanning.
- SDK: InkyPump V2 event decoders for native and xStocks hooks, curve math, event builders and multicall readers.
- Events schema v1: `launchpad.launch`, `launchpad.trade` and `launchpad.bond`.
- Trade event `soldBps`: tokens sold over sale supply in basis points, capped at 10,000, beside the curve-based `progressBpsBefore` and `progressBpsAfter`.
- Indexer: backfill and live following of InkyPump V2 on Ink, getLogs routing across RPC providers, confirmation tracking and reorg rollback.
- Optional Sentry reporting for fatal and stall exits (`SENTRY_DSN`, `SENTRY_RELEASE`).
- Migration 0002: `events_launch_creator` and `events_type_id` indexes for readers of `indexer.events`.

### Changed

- Indexer: a block the endpoint does not serve yet is retried on the next head instead of stopping the process or triggering a rollback.
- Indexer: rate-limited reads are retried with backoff.
- Indexer: batch inserts are split into 1,000-row statements.
- Indexer: usage errors exit 2 before any connection is made.
- Tests read `TEST_DATABASE_URL`; `DATABASE_URL` is no longer used by the test harness.
- SDK: `curveValue` and `progressBps` return 0 instead of throwing when the sale supply or target is zero.
