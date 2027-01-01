# Architecture

ink-indexer is an open TypeScript SDK for reading Ink launchpads and NFTs, plus the indexer that stores their events in Postgres. The SDK runs anywhere with an Ink RPC. The indexer powers [MAKO](https://github.com/tnolin/mako).

All sources are on Ink mainnet (chain ID 57073).

## Parts

| Part | Path | License | What it does |
| --- | --- | --- | --- |
| SDK | `packages/sdk` | MIT | Event decoders, curve math, event builders and readers for InkyPump V2, ink.fun, Tsunami, Hookit and Sentry, decoders for NFT mints, SeaDrop, Seaport and Chimera, NFTX and continuous clearing auction decoders, pool price math and state readers, and OpenSea response parsers |
| Events | `packages/events` | MIT | Typed, versioned event schema. The public contract between the indexer and anything that reads it |
| DB | `packages/db` | AGPL-3.0 | Postgres schema and migrations |
| Indexer | `apps/indexer` | AGPL-3.0 | Follows Ink, reads OpenSea, writes normalized rows |

## Flow

```text
 Ink RPC (HTTP reads,        OpenSea API v2
 WebSocket heads)            and Stream
        │                          │
        ▼                          ▼
 ┌───────────────────────────────────────┐
 │  packages/sdk: decoders, curve math,  │
 │  OpenSea parsers                      │
 └───────────────────────────────────────┘
        │                          │
        ▼                          ▼
 ┌───────────────────────────────────────┐
 │  apps/indexer: sources/*              │
 │  one module per source:               │
 │  InkyPump · ink.fun · Tsunami         │
 │  Hookit · Sentry                      │
 │  NFTs · OpenSea · NFTX                │
 └───────────────────────────────────────┘
                    │
                    ▼
 ┌───────────────────────────────────────┐
 │  Postgres (indexer schema)            │
 │  tokens · curve_state · trades ·      │
 │  nft_* · opensea_budget ·             │
 │  events  ◄── normalized, typed        │
 └───────────────────────────────────────┘
                    │
                    ▼
             MAKO bot rules
```

## Event sources

Each source is a module in `apps/indexer/src/sources/`. Adding a protocol means adding a module and its decoders; nothing downstream changes. Current sources (the `nft` source runs before the `v4` source, so a pool a Chimera campaign registers has its swaps read in the same span):

| Source | What is tracked | How |
| --- | --- | --- |
| InkyPump V2 | Launches, curve buys and sells, curve progress, bond to Uniswap V4 | V2 hook events (`LaunchCreated`, `LaunchMetadata`, `Trade`, `LaunchFinalized`) read with `eth_getLogs`. See the [integration guide](https://docs.inkyswap.com/api-reference/contracts/integration-guide.md) |
| ink.fun | Launches with their IPFS metadata, curve buys and sells, curve progress, migration into a Uniswap v4 pool | One topic-only filter merged with InkyPump's (`LaunchCreated`, `Bought`, `Sold`, `Migrated`), trusted by emitter: the factory, a known curve or the migration module. See ADR 0035 |
| Tsunami | Launches with their IPFS metadata, curve buys and sells, curve progress, graduation into a Calamari pool, and the move of a pool to a new one | One topic-only filter merged with the other launchpads' (`TokenLaunched` in both signatures, `TokenBought`, `TokenSold`, `TokenMigrated`, `CreatorPoolMigrated`, and the Calamari `Initialize` of a launch's own pool), trusted by emitter: either factory, a curve seen launched, or Calamari's PoolManager. See ADR 0036 |
| Hookit | Master launches that trade in concentrated Uniswap v4 pools from their first block (one pool per market), Classic launches on a bonding curve with their buys, sells, progress and graduation into a pool, and each launch's IPFS or inline metadata. V3 launches are written as Master launches | One topic-only filter merged with the other launchpads' (Master `TokenLaunched`, `MarketLaunched`, `LaunchConfigured` and `DevBuyExecuted`; Classic `TokenLaunched`, `Bought`, `Sold`, `HktHolderDrop` and `Graduated`), trusted by emitter: the seven Master factories for Master events, the Classic factory for Classic events. Five V3 factories are trusted for the V3 launch events. A launch whose metadata cannot be read takes its logo, links and description from Hookit's API. See ADR 0039 and ADR 0053 |
| Sentry | V4 and V5 launches in any pair, trading in a pool from their first block, with the trade fee and starting market cap, and the logo and links, including those listed after the launch (`launchpad.details`) | Factory launch events trusted by emitter, with the pair, hook and tick range from the PoolManager's `Initialize` and `ModifyLiquidity` logs. Logos and links come from Sentry's token API. See ADR 0052 and ADR 0054 |
| Uniswap v4 pools | Swaps in the pools of tracked tokens, with the trader, market cap, all-time-high market cap and pool liquidity; transfers of those tokens to the dead address (and, for Hookit and Sentry tokens, to the zero address) | Two fixed `eth_getLogs` filters, one for every `Swap` of both PoolManagers and one for every `Transfer` to the dead or zero address. Logs of unregistered pools and tokens are dropped. See ADR 0033 and ADR 0051 |
| Pool totals | Every Uniswap v4 pool of both PoolManagers, launchpad tokens or not: hourly price (open, high, low, close) and swap count and amounts per direction | `Initialize` and `Swap` logs, sharing the swap request. The hour is worked out from the block number. See ADR 0056 |
| NFTs (chain) | ERC-721 and ERC-1155 mints and burns, SeaDrop drops and mint progress, Seaport sales, Chimera collection launches. A Chimera launch also writes the token and registers its Uniswap v4 pool | `Transfer`, SeaDrop, `OrderFulfilled` and `CampaignCreated` logs on Ink, and both PoolManagers' `Initialize` and `ModifyLiquidity` at a campaign's block. See ADR 0016, ADR 0050 and ADR 0057 |
| NFTX | Collections and their floor tokens, the opening of each pool, pool prices, listings, listing fills, instant sells and buys, and continuous clearing auctions of floor tokens | One address-bound filter over the Locker, Zaps, royalty gate, Listings contract and hook, each kind of log accepted only from the contract that emits it, plus the auction factory and its auctions. Auction state the contract updates lazily is read with one multicall at the block. See ADR 0041, ADR 0042 and ADR 0044 |
| OpenSea | Collection pages, drop schedules, floors and stats, listings, item ranks, creator accounts | API v2 with chain slug `ink`, and the Stream API for listings, both drawing on one shared request budget. See ADR 0017 and ADR 0019 |

**Mechanics the SDK models**

- InkyPump curves charge 2%. At the target raise, the next buy bonds the token to a Uniswap V4 pool in the same transaction.

## NFT events

NFT events share a `contract` (also the row's `entity`) and a `source` of `chain` or `opensea`. Chain events carry a real transaction hash. OpenSea events carry a synthetic id such as `os:list:<order hash>` and are stamped with the chain cursor's block (ADR 0018).

| Type | Written when | Source |
| --- | --- | --- |
| `nft.collection` | A collection is discovered, and whenever its page, kind, quality-check result or creator changes | chain and OpenSea |
| `nft.drop` | A drop schedule is first read or changes | OpenSea |
| `nft.mint` | A stage starts, a mint passes 25%, 50% or 75% of the max supply, and at sell-out | chain, with stage starts from the drop schedule and, for a verified collection with no SeaDrop stages, after 10 mints (`nft:start:<contract>`). A contract that had items minted before its first stored mint gets only `sold_out` (ADR 0027) |
| `nft.listing` | A Stream listing passes the listing filter, or an NFTX listing is created | OpenSea and chain |
| `nft.sale` | A Seaport fill, an NFTX listing fill, or an instant sell or buy against an NFTX pool | chain |
| `nft.stats` | Floor, owners, volume, sales or listed count changes, and an NFTX pool price moves 1% or more | OpenSea and chain |
| `nft.launch` | A Chimera campaign is created, or an NFTX collection opens trading | chain |
| `nft.auction` | A floor-token auction is kept, opens for bids, updates its clearing price, or ends | chain |

- **Quality checks.** The indexer judges each collection on four checks: OpenSea page, mint structure, traits, and not being farm-minted.
  - A page needs an X or website link that is on no more than 5 collections, and a name that no verified or manually marked real collection holds.
  - The indexer writes the result into `nft.collection`.
  - Collections that pass appear in feeds; the others can still be looked up and followed.
  - ADR 0017 has the rules.
- **Combined floor.** For a collection with an NFTX market, the floor in `nft.stats` and `nft.listing` is the lower of the OpenSea floor and the NFTX pool's spot price, with `floorMarket` saying which one. Pool prices come from the pool's `PoolStateUpdated` logs and are stored per log, so a reorg removes them with their block (ADR 0042).
- **Floor-token auctions.** Every auction the factory creates is stored with its bids.
  - An auction is announced, once per phase, only when it sells a collection's floor token, was created by the collection's NFTX creator, its contract's owner or NFTX's launchpad, is paid in ETH, sells at least half the floor token's supply and is the collection's first such auction.
  - `pnpm nft:auction` links one by hand (ADR 0044).
  - The auction of a launch made through NFTX's launchpad is always announced, with its claim token as `token` and its own currency (ADR 0046).
- **Mint milestones.** Any collection judged or marked real gets progress and sold-out events from the indexer's own mint count, not only SeaDrop drops (ADR 0043).
- **One log, several events.** `indexer.events` is unique on `(tx_hash, log_index, sub)`, so a sweep or a log that crosses two mint milestones yields one row per event (ADR 0016).
- **OpenSea budget.** Every process using the key draws from one request budget in Postgres (ADR 0019), so the hourly limit holds across processes.
- **Stream.** Listings arrive over the Stream in shards of 50 collections per connection, with a one-connection fallback for every collection (ADR 0017).
- **Backfill.** `pnpm backfill --sources` reads only the named sources: `inkypump`, `inkfun` (ink.fun launches, curve trades and migrations), `tsunami` (Tsunami launches, curve trades and graduations), `hookit` (Hookit launches, Classic curve trades and graduations), `sentrylauncher` (Sentry launches and their pools), `v4-swaps` (Uniswap v4 swaps and burns for registered pools), `v4-hours` (every pool's creation and swaps, for the hourly totals), `v4-pools` (pool creations only), `nft-mints` (mints, burns, SeaDrop), `nft-sales` (Seaport) and `nft-launches` (Chimera campaigns, tokens and pools) and `nftx` (NFTX collections, pool prices, sales, listings and auctions).
- **Backfill beside `start`.** A backfill write reads the chain head, confirms the rows below it and checks that no confirmed row is above an unconfirmed one, and writes again at a newer head when one is (ADR 0038).
  - A platform stays out of `INDEXER_SOURCES` while its own backfill runs.
  - A short final stop backfills the last blocks up to the cursor and hands it over.
  - The source groups it backfills may overlap the live tick's rows: duplicates are dropped, the ath only rises, and a dead balance is written only for a newer block.

## Data model

The indexer owns the `indexer` schema. Everything in it can be rebuilt from the chain and marketplace APIs.

| Table | Key fields |
| --- | --- |
| `tokens` | address, launchpad, name, ticker, creator, created_at, phase (`curve`, `bonded`, or `pool` for a token that starts in a pool), quote_asset, paired_stock, ath_market_cap, ath_block, dead_balance, dead_balance_block |
| `curve_state` | token, progress_bps, curve_value, target, market_cap, updated_block |
| `trades` | tx_hash, log_index, token, side, trader, amount_in, amount_out, block, venue, pool_id |
| `pools` | pool_id, pool_manager, token, launchpad, quote_asset, token_is_currency0, created_block. The pool registry (ADR 0033) |
| `v4_pools`, `v4_pool_hours` | Every Uniswap v4 pool, and one row per pool and UTC hour with its price and volume. The view `v4_pool_hours_all` adds the hours still being collected (ADR 0056) |
| `v4_swaps`, `v4_covered`, `v4_hours_done` | Swaps not yet summed into an hour, the block ranges read, and the hours written |
| `nft_days` | Per collection and UTC day: last floor, owners, listed count, supply and mints. Kept (ADR 0056) |
| `hooks` | Hook contracts: address, launchpad, kind (`native`, `xstocks`, `inkfun`, `tsunami`, `hookit`, `chimera` or `sentrylauncher`), ABI family, quote asset |
| `nft_collections` | contract, standard, kind, verdict and gates, why gate 1 failed, slug, name, safelist, first mint block and time, launchpad |
| `nft_mints`, `nft_burns`, `nft_seadrop_mints` | tx_hash, log_index, contract, token_id, recipient, holder or minter, qty, block. Kept 8 days |
| `nft_sales` | tx_hash, log_index, contract, token_id, qty, price_wei, currency, buyer, seller, order_hash, block. Kept 90 days |
| `nft_drops`, `nft_stages` | The drop schedule from OpenSea, and each stage's first mint |
| `nft_seadrop_config`, `nft_items_seen` | SeaDrop configuration logs, and the item names and images the listings saw |
| `nft_launches` | Chimera campaigns and NFTX openings, keyed by collection and launchpad: token, creator, pool, block |
| `nftx_collections`, `nftx_prices` | NFTX collections with their floor token, pool, creator and the last emitted pool state, and one price row per `PoolStateUpdated` |
| `nftx_auctions`, `nftx_auction_bids` | Every auction the factory created, whether kept or not, and each bid, exit and claim in it |
| `nft_job_failures` | Consecutive failed OpenSea requests per collection and job, for the retry back-off (ADR 0030) |
| `nft_stats`, `nft_listing_state`, `nft_ranks`, `nft_accounts` | Floor and stats history, the last listed price per item, cached item ranks, cached creator accounts |
| `nft_overrides` | Manual verdicts, kinds and max supplies set with `pnpm nft:mark` |
| `opensea_budget` | The shared OpenSea request budget (ADR 0019) |
| `events` | id, type, entity, payload (normalized JSON), block, confirmed, tx_hash, log_index, sub. `nft.listing` rows are deleted after 48 hours (ADR 0055) |
| `cursors`, `recent_blocks` | The shared chain cursor, and the last 128 block hashes the reorg check compares |
| `migrations` | The migrations applied |

`events` is the contract between the indexer and anything that reads from it. Consumers read normalized, typed events there and never touch source-specific tables. Its payload shapes are defined in `packages/events` and versioned with it.

## Reliability

- A WebSocket subscription announces new heads and reconnects automatically; the loop backfills from the last processed block.
- A tick whose head is not above the cursor reads every endpoint's own `eth_blockNumber` and uses the highest, so one endpoint stuck on an old block cannot stall ingestion (ADR 0025).
- Events are written unconfirmed and marked confirmed after 1 block, so consumers can choose how to handle reorgs.
- RPC: the endpoints in `INK_RPC_WS_URLS` (empty uses the built-in Ink defaults), read over HTTP with a 15 second request timeout. A request that fails moves to the next endpoint, and endpoints are re-ranked every 10 seconds by recent success and latency. See ADR 0014 and [Ink RPC docs](https://docs.inkonchain.com/tools/rpc).
- When Postgres refuses one source's rows as bad data (SQLSTATE class 22 or 23), that source skips the span while the others write it, and is paused if it fails again within its next two spans that carried data or finds a launch missing. Each skip and pause is recorded in `indexer.quarantine`, and `pnpm quarantine clear <source>` resumes a paused source (ADR 0048).
- A `getLogs` range reduced after errors is doubled every 2 minutes, up to its starting size, so an endpoint that was rate limited returns to full use (ADR 0049).
- A stall watchdog exits the process when the cursor stops moving, so a supervisor restarts it (ADR 0014). With `SENTRY_DSN` set, fatal and stall exits are reported to Sentry (ADR 0015), as are skipped launches, changed launchpad contracts and logs that do not decode, at error level (ADR 0057), and a few warnings (ADR 0039). Other errors are logged as JSON.
- **Shared log requests.** A tick asks for the logs of all enabled sources in a few `eth_getLogs` requests. Filters that differ only in the event topic or the address share one request, and the response is split back to each filter.
- **One shared cursor and rollback.** Every source (InkyPump, ink.fun, Tsunami, Hookit, Sentry, Uniswap v4 pools, pool totals, NFTs, NFTX) reads the same block range and shares one cursor and one rollback.

## Decisions

Events carry schema version 2 (ADR 0034). Dated decision records live in [`adr/`](./adr).
