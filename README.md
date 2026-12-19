# ink-indexer

[![CI](https://github.com/tnolin/ink-indexer/actions/workflows/ci.yml/badge.svg)](https://github.com/tnolin/ink-indexer/actions/workflows/ci.yml)
[![License: MIT / AGPL-3.0](https://img.shields.io/badge/license-MIT%20%2F%20AGPL--3.0-blue)](LICENSE)

Open SDK and indexer for Ink memecoin launchpads and NFTs.

ink-indexer watches the Ink blockchain for new memecoin launches, trades and bonds, and for NFT mints, sales, listings and collection stats, and turns them into clean, typed events that bots, dashboards and AI agents can read. The SDK decodes the raw chain data; the indexer stores it in Postgres.

## Quick start

    pnpm install
    pnpm db:dev          # in a second terminal: local Postgres, no Docker needed
    DATABASE_URL=postgres://ink:ink@localhost:5432/ink pnpm start

## What's inside

| Package | License | What it does |
| --- | --- | --- |
| [`packages/sdk`](packages/sdk) | MIT | Event decoders, curve and pool math, and state readers for every supported launchpad and NFT market. See the [SDK README](packages/sdk/README.md). |
| [`packages/events`](packages/events) | MIT | Typed, versioned event schema |
| [`packages/db`](packages/db) | AGPL-3.0 | Postgres schema and migrations |
| [`apps/indexer`](apps/indexer) | AGPL-3.0 | Follows Ink, reads OpenSea, and writes normalized events to Postgres |

## Supported platforms

Each row is one platform the indexer reads: the events it writes and the names that turn it on and backfill it. The [Contracts](#contracts) section lists the addresses each platform follows.

| Platform | Events | `INDEXER_SOURCES` | Backfill names |
| --- | --- | --- | --- |
| InkyPump curve | `launchpad.launch`, `launchpad.trade`, `launchpad.bond` | `inkypump` | `inkypump` |
| InkyPump pools | `launchpad.swap` | `inkypump` | `v4-swaps` |
| ink.fun | `launchpad.launch`, `launchpad.trade`, `launchpad.bond`, `launchpad.swap` | `inkfun` | `inkfun`, `v4-swaps` |
| Tsunami | `launchpad.launch`, `launchpad.trade`, `launchpad.bond`, `launchpad.swap` | `tsunami` | `tsunami`, `v4-swaps` |
| Hookit | `launchpad.launch`, `launchpad.trade`, `launchpad.bond`, `launchpad.swap` | `hookit` | `hookit`, `v4-swaps` |
| NFT mints | `nft.mint`, `nft.collection` | `opensea` | `nft-mints` |
| SeaDrop | `nft.mint` | `opensea` | `nft-mints` |
| Seaport | `nft.sale` | `opensea` | `nft-sales` |
| OpenSea API | `nft.collection`, `nft.drop`, `nft.listing`, `nft.stats`, `nft.mint` | `opensea` | none (read live) |
| Chimera | `nft.launch`, `launchpad.launch`, `launchpad.swap` | `chimera` | `nft-launches`, `v4-swaps` |
| NFTX | `nft.collection`, `nft.launch`, `nft.sale`, `nft.listing`, `nft.stats` | `nftx` | `nftx` |
| Floor-token auctions | `nft.auction` | `nftx` | `nftx` |

Events use schema version 2 ([ADR 0034](docs/adr/0034-events-schema-version-2.md)); rows written before it keep `v: 1`.

## Contracts

### InkyPump curve

- Native hook: [`0x4cc8f6d5b7ce150ccc0a9b7664532b1283b96ac4`](https://explorer.inkonchain.com/address/0x4cc8f6d5b7ce150ccc0a9b7664532b1283b96ac4)
- Native hook: [`0x893183da2411c7df81f103bfef09e4e46c326ac4`](https://explorer.inkonchain.com/address/0x893183da2411c7df81f103bfef09e4e46c326ac4)
- xStocks factory: [`0x81c95e12d40c0eacb61609b0bb0d8100d92a5fc4`](https://explorer.inkonchain.com/address/0x81c95e12d40c0eacb61609b0bb0d8100d92a5fc4) (xStocks hooks are found through it)
- xStocks factory: [`0x92f303ae539052ebb7d551bb2ec1a6f1affbaf85`](https://explorer.inkonchain.com/address/0x92f303ae539052ebb7d551bb2ec1a6f1affbaf85) (xStocks hooks are found through it)

### InkyPump pools

- Uniswap v4 PoolManager: [`0x360e68faccca8ca495c1b759fd9eee466db9fb32`](https://explorer.inkonchain.com/address/0x360e68faccca8ca495c1b759fd9eee466db9fb32) (swaps of bonded tokens; transfers to the dead address)

### ink.fun

- Factory: [`0x329ae95b937415b7ee805ff2c4e358137daccd37`](https://explorer.inkonchain.com/address/0x329ae95b937415b7ee805ff2c4e358137daccd37) (one curve per launch)
- Migration module: [`0xc202bb7fb1e9c7e67305e09ad2313756e0b5034d`](https://explorer.inkonchain.com/address/0xc202bb7fb1e9c7e67305e09ad2313756e0b5034d)
- Uniswap v4 PoolManager: [`0x360e68faccca8ca495c1b759fd9eee466db9fb32`](https://explorer.inkonchain.com/address/0x360e68faccca8ca495c1b759fd9eee466db9fb32) (holds the pools)
- Pool hook: [`0x735458d31dcf29dc204109430b1f7f96738568cc`](https://explorer.inkonchain.com/address/0x735458d31dcf29dc204109430b1f7f96738568cc)

### Tsunami

- Factory: [`0x5934a5c377309453746ee8aa5194f671930c09fa`](https://explorer.inkonchain.com/address/0x5934a5c377309453746ee8aa5194f671930c09fa) (one curve per launch)
- Factory: [`0x1fc16511f5fa4b4c1591ffeb8c38affc367076f1`](https://explorer.inkonchain.com/address/0x1fc16511f5fa4b4c1591ffeb8c38affc367076f1) (one curve per launch)
- Calamari PoolManager: [`0x6e4723a612831afb9f5b2a5ae22723c37aab9560`](https://explorer.inkonchain.com/address/0x6e4723a612831afb9f5b2a5ae22723c37aab9560) (holds the pools)

### Hookit

- Master factory: [`0xab6eae3092ae574bef0a16505fdf137072dcafdd`](https://explorer.inkonchain.com/address/0xab6eae3092ae574bef0a16505fdf137072dcafdd) (pools from launch, one per market)
- Master factory: [`0x2851cb70a6784ae69b45e6b7065908a00176322f`](https://explorer.inkonchain.com/address/0x2851cb70a6784ae69b45e6b7065908a00176322f) (pools from launch, one per market)
- Master factory: [`0x99c6f8921858660881186296c39a07d1b30dc039`](https://explorer.inkonchain.com/address/0x99c6f8921858660881186296c39a07d1b30dc039) (pools from launch, one per market)
- Master factory: [`0x145c3f3560c23fda93ea79f2efeb7f33d8a9ff3e`](https://explorer.inkonchain.com/address/0x145c3f3560c23fda93ea79f2efeb7f33d8a9ff3e) (pools from launch, one per market)
- Master factory: [`0x670415f86826912e1dd167a41650da1a02aae7d6`](https://explorer.inkonchain.com/address/0x670415f86826912e1dd167a41650da1a02aae7d6) (pools from launch, one per market)
- Master factory: [`0x4c19f35350bea820837f16a0fc6c595905582d9f`](https://explorer.inkonchain.com/address/0x4c19f35350bea820837f16a0fc6c595905582d9f) (pools from launch, one per market)
- Master factory: [`0xbc12e28d34e9d7da1a11f10ba98090fcfe7bd00f`](https://explorer.inkonchain.com/address/0xbc12e28d34e9d7da1a11f10ba98090fcfe7bd00f) (pools from launch, one per market)
- V3 factory: [`0x8098ed381d8145682618eb2de779db0d06d4050a`](https://explorer.inkonchain.com/address/0x8098ed381d8145682618eb2de779db0d06d4050a) (pools from launch, one per market)
- V3 factory: [`0xd05462d4824a7dc6c7a31f13d6babe84687461ce`](https://explorer.inkonchain.com/address/0xd05462d4824a7dc6c7a31f13d6babe84687461ce) (pools from launch, one per market)
- V3 factory: [`0xa770fdc230ac498563279d00d0519ece7b04f109`](https://explorer.inkonchain.com/address/0xa770fdc230ac498563279d00d0519ece7b04f109) (pools from launch, one per market)
- V3 factory: [`0xbab638339a6793f8f7183bd70f7ab02ce825c01a`](https://explorer.inkonchain.com/address/0xbab638339a6793f8f7183bd70f7ab02ce825c01a) (pools from launch, one per market)
- V3 factory: [`0x30889b9cfd9adcdd1af95eba34efce855ed55a97`](https://explorer.inkonchain.com/address/0x30889b9cfd9adcdd1af95eba34efce855ed55a97) (pools from launch, one per market)
- Classic factory: [`0x34bd9dec982167036a12ddf6ed2e7d71d5113dd6`](https://explorer.inkonchain.com/address/0x34bd9dec982167036a12ddf6ed2e7d71d5113dd6) (curve, then a pool)
- Uniswap v4 PoolManager: [`0x360e68faccca8ca495c1b759fd9eee466db9fb32`](https://explorer.inkonchain.com/address/0x360e68faccca8ca495c1b759fd9eee466db9fb32) (holds the Master pools)

### NFT mints

Any ERC-721 or ERC-1155 contract (mints and burns).

### SeaDrop

- SeaDrop v1: [`0x00005ea00ac477b1030ce78506496e8c2de24bf5`](https://explorer.inkonchain.com/address/0x00005ea00ac477b1030ce78506496e8c2de24bf5)

### Seaport

- Seaport 1.6: [`0x0000000000000068f116a894984e2db1123eb395`](https://explorer.inkonchain.com/address/0x0000000000000068f116a894984e2db1123eb395)
- Seaport 1.5: [`0x00000000000000adc04c56bf30ac9d3c0aaf14dc`](https://explorer.inkonchain.com/address/0x00000000000000adc04c56bf30ac9d3c0aaf14dc)

### OpenSea API

No contracts. The indexer reads OpenSea's REST API and Stream.

### Chimera

- Factory: [`0xa66c05f14e79f40952531c20de0b60282e3800be`](https://explorer.inkonchain.com/address/0xa66c05f14e79f40952531c20de0b60282e3800be)
- Uniswap v4 PoolManager: [`0x360e68faccca8ca495c1b759fd9eee466db9fb32`](https://explorer.inkonchain.com/address/0x360e68faccca8ca495c1b759fd9eee466db9fb32) (holds each token's pool)
- Pool hook: [`0x2eebd90bf253a27961624762f73eee1409c52dcc`](https://explorer.inkonchain.com/address/0x2eebd90bf253a27961624762f73eee1409c52dcc)

### NFTX

Collections, pool prices, instant trades and listings.

- Locker: [`0xb4c5b5235b98114e9dc227b54e088c11680b2385`](https://explorer.inkonchain.com/address/0xb4c5b5235b98114e9dc227b54e088c11680b2385)
- Locker: [`0x0006741672715b36f5107e7e2c40d1a76e8d3e9c`](https://explorer.inkonchain.com/address/0x0006741672715b36f5107e7e2c40d1a76e8d3e9c)
- Pool hook: [`0xaa49adadd33c5e953b645567afb10cbbba63afc4`](https://explorer.inkonchain.com/address/0xaa49adadd33c5e953b645567afb10cbbba63afc4)
- Pool hook: [`0xc1595f4277c94fa15c397ecad787fc0072862fc4`](https://explorer.inkonchain.com/address/0xc1595f4277c94fa15c397ecad787fc0072862fc4)
- Listings: [`0x11f09e7eed242fad875d3565b3d9ca8aade445ae`](https://explorer.inkonchain.com/address/0x11f09e7eed242fad875d3565b3d9ca8aade445ae)
- Listings: [`0x88ac5ee9bb063315664ce1d2138a40a56bebaf86`](https://explorer.inkonchain.com/address/0x88ac5ee9bb063315664ce1d2138a40a56bebaf86)
- Launchpad: [`0x0649a64b133b089d3b67bbd87c0d2a80e968ba2b`](https://explorer.inkonchain.com/address/0x0649a64b133b089d3b67bbd87c0d2a80e968ba2b)
- Zap: [`0x000000144106c1bfc69fbbd04d56220e1a0a9a3c`](https://explorer.inkonchain.com/address/0x000000144106c1bfc69fbbd04d56220e1a0a9a3c)
- Zap: [`0xdf288b66a77f25197544877eaf4626d7e64cb5a8`](https://explorer.inkonchain.com/address/0xdf288b66a77f25197544877eaf4626d7e64cb5a8)
- RoyaltyGate: [`0xb1c4e21393b3f9a3f75f3a7c7abc18cd07fbba4f`](https://explorer.inkonchain.com/address/0xb1c4e21393b3f9a3f75f3a7c7abc18cd07fbba4f)

### Floor-token auctions

- Uniswap continuous clearing auction factory: [`0x000000001f26a0044baa66024e7b6599c61963f8`](https://explorer.inkonchain.com/address/0x000000001f26a0044baa66024e7b6599c61963f8) (each auction it creates is followed too)

### Notes

- **`launchpad.swap`.** A swap in a tracked Uniswap v4 pool, with the trader, the market cap after the swap, the token's all-time-high market cap (per pool for a token with several markets) and the pool's liquidity ([ADR 0033](docs/adr/0033-uniswap-v4-swaps-and-pool-registry.md)).
- **Pool registration.** A token's pool is registered when it graduates (or at launch, for a Hookit Master token). Its swaps are indexed from then on, whichever tracked PoolManager holds the pool.
- **IPFS metadata.** ink.fun launches carry their name, image, description and links, read from the token's IPFS metadata ([ADR 0035](docs/adr/0035-inkfun-source.md)). Tsunami launches ([ADR 0036](docs/adr/0036-tsunami-source.md)) and Hookit launches ([ADR 0039](docs/adr/0039-hookit-source.md)) do the same.
- **NFTX floor.** A collection's NFTX pool price joins its OpenSea floor, so `nft.stats` and `nft.listing` carry the lower of the two with the market it came from ([ADR 0041](docs/adr/0041-nftx-source.md), [ADR 0042](docs/adr/0042-combined-floor.md)).
- **NFTX sales and listings.** A sale through NFTX (a filled or relisted listing, an instant sell to the pool, an instant buy of a floor item) is an `nft.sale` event with `market: "nftx"`. NFTX listings are `nft.listing` events.
- **Locker mints.** A mint into the Locker is left out of mint counts, and a Seaport sale into the Locker carries `toPool` ([ADR 0041](docs/adr/0041-nftx-source.md)).
- **Mint milestones.** Milestones cover every collection judged or marked real, not only SeaDrop drops ([ADR 0043](docs/adr/0043-mint-milestones-for-every-real-collection.md)).
- **Floor-token auctions.** A Uniswap continuous clearing auction of an NFTX floor token is followed through its created, live, price and ended phases as `nft.auction` events ([ADR 0044](docs/adr/0044-floor-token-auctions.md)). So is the auction of a launch made through NFTX's launchpad ([ADR 0046](docs/adr/0046-launchpad-auctions-and-second-locker.md)).

## Usage

Decode InkyPump V2 events with the SDK and any viem client:

```ts
import { decodeLog } from "@ink-indexer/sdk"

const event = decodeLog(log)
if (event?.kind === "trade") console.log(event.side, event.sold)
```

Run the example: `pnpm tsx examples/decode-launches.ts`. Curve math (`curveValue`, `curvePrice`, `progressBps`) is described in the [SDK README](packages/sdk/README.md).

Read normalized events from the indexer's database:

```sql
select id, type, payload from indexer.events
where confirmed and id > $1
order by id limit 500;
```

`confirmed` is set one block after an event's block, in the same commit that writes newer confirmed events, so this query never skips an older row.

- **`confirmed` is not final.** A reorg rollback deletes every chain row above the fork point, up to 128 blocks back, confirmed rows included, and re-inserts the new fork's events with new ids. Treat events within the last 128 blocks of the chain head as revisable.
- **Off-chain rows.** `os:` and `nft:` rows are moved to the fork block, unconfirmed, and keep their ids (see [ADR 0018](docs/adr/0018-off-chain-events.md)).
- **Identities.** The event identities are listed in the Identity table of the [events README](packages/events/README.md#identity).
- **Newest block.** Drop `confirmed` to also read events from the newest block.

Event shapes are documented in [`packages/events`](packages/events/README.md).

## NFTs

Ink NFT events are `nft.collection`, `nft.drop`, `nft.mint`, `nft.listing`, `nft.sale`, `nft.stats` and `nft.launch`. Mints, burns, SeaDrop drops, Seaport sales and Chimera launches come from chain logs. Collection pages, drop schedules, floors, listings, item ranks and creator accounts come from OpenSea.

Each `nft.collection` event carries the collection's verdict:

- `real`: the collection passes the quality checks (a complete OpenSea page with a link of its own and a name of its own, a sound mint structure, traits, and minters who are not mostly repeat farm wallets).
- `pending`: the checks are undecided.
- `filtered`: a check failed.

Every collection's events stay readable. Read them like any other event:

```sql
select id, payload from indexer.events
where confirmed and type like 'nft.%' and id > $1
order by id limit 500;
```

## Configuration

Environment variables, all optional. An invalid value is logged and its default is used.

| Variable | Default | What it does |
| --- | --- | --- |
| `INDEXER_SOURCES` | `inkypump,opensea,chimera,inkfun,tsunami,hookit,nftx` | The platforms to run, comma-separated. See [Supported platforms](#supported-platforms). A name that is unknown or repeated stops the start. `backfill` without `--sources` covers the enabled platforms |
| `IPFS_GATEWAY` | `https://cracker.mypinata.cloud` | HTTPS origin of an IPFS gateway for ink.fun token metadata and images. Empty uses the default |
| `TSUNAMI_IPFS_GATEWAY` | `https://burning-aqua-planarian.myfilebase.com` | HTTPS origin of an IPFS gateway for Tsunami token metadata. Empty uses the default |
| `HOOKIT_IPFS_GATEWAY` | `https://ipfs.filebase.io` | HTTPS origin of an IPFS gateway for Hookit token metadata. Empty uses the default |
| `OPENSEA_API_KEY` | empty | OpenSea API key. Empty runs the chain sources only, after one warning |
| `OPENSEA_REQUESTS_PER_HOUR` | 500 | The key's hourly request budget, shared by every process using the key |
| `OPENSEA_MIN_INTERVAL_MS` | 300 | The shortest gap between two requests on the key |
| `TICK_MIN_INTERVAL_MS` | 0 | The least time in milliseconds between the starts of two live ticks (0 to 60000). 0 runs a tick on every new block. A higher value reads several blocks per request and adds up to that much latency for every source. See [ADR 0022](docs/adr/0022-tick-min-interval.md) |
| `NFT_HISTORY_START_BLOCK` | the first stored mint | The block the mint backfill started from. A collection that minted earlier is `legacy` and has no mint events |

## Backfill and maintenance

| Command | What it does |
| --- | --- |
| `pnpm backfill --from <block> --sources <names>` | Reads past blocks for the named source groups. The names are `inkypump`, `inkfun`, `tsunami`, `hookit`, `v4-swaps`, `nft-mints`, `nft-sales`, `nft-launches` and `nftx`; the default is every source. `--to <block>` sets the last block, and `--block-reads <1-16>` sets the block reads in flight |
| `pnpm nft:mark <contract> <value> [--max-supply <n>]` | Sets a collection's verdict or kind, and optionally its max supply, by hand. The values are listed in the [indexer README](apps/indexer/README.md) |
| `pnpm nft:auction <auction> <contract>` | Links a floor-token auction to a collection by hand |
| `pnpm quarantine clear <source>` | Lifts a source's live pause after its blocks are replayed. `indexer.quarantine` records each skip and pause; see the [indexer README](apps/indexer/README.md) |

The backfill names are source groups; `INDEXER_SOURCES` names platforms. A backfill can run beside `pnpm start` under these rules (ADR 0038):

- Its platform stays out of `INDEXER_SOURCES` while it runs.
- Its `--to` is at or below the live cursor.
- A short final stop backfills the last blocks.

Details are in the [indexer README](apps/indexer/README.md) and ADRs [0016](docs/adr/0016-nft-chain-sources.md), [0017](docs/adr/0017-opensea-source.md), [0018](docs/adr/0018-off-chain-events.md) and [0019](docs/adr/0019-opensea-shared-budget.md).

## Upgrading and rollback

`pnpm db:migrate` (and `pnpm start`) applies new migrations in order. Migration 0003 replaces the events table's `unique (tx_hash, log_index)` with `unique (tx_hash, log_index, sub)`. A binary from before 0003 inserts with `on conflict (tx_hash, log_index)`, which the table no longer has, so it cannot write events. Rolling the code back past 0003 needs the reverse migration first:

```sql
-- Logs that yielded several events keep their first row only.
delete from indexer.events e using indexer.events k
where e.tx_hash = k.tx_hash and e.log_index = k.log_index and e.sub > k.sub;
drop index indexer.events_type_entity_id;
alter table indexer.events drop constraint events_tx_hash_log_index_sub_key;
alter table indexer.events add unique (tx_hash, log_index);
alter table indexer.events drop column sub;
```

## How it works

```text
 Ink RPC (WebSocket heads) ── new head ──► tick
        ▲                              │
        └──── eth_getLogs from cursor ◄┘   (routed to the endpoint with the widest range,
                       │                     clamped to that endpoint's own head)
                       ▼
     decode → trusted hooks only → curve progress → rows
                       │
                       ▼
     Postgres `indexer` schema: hooks · tokens · curve_state · trades · events · cursors · recent_blocks
```

- **Shared log requests.** A tick asks for the logs of all enabled sources in a few `eth_getLogs` requests. Filters that differ only in the event topic or the address share one request, and the response is split back to each filter.
- **One catch-up path.** Each new block triggers a catch-up from the last saved block, so backfill, live indexing and reconnects follow one path.
- **One shared cursor and rollback.** Every source (InkyPump, ink.fun, Tsunami, Hookit, Uniswap v4 pools, NFTs, NFTX) reads the same block range and shares one cursor and one rollback.
- **Confirmation one block later.** Events are written unconfirmed and confirmed one block later. A reorg rolls back to the last matching block and re-ingests.
- **Skip and pause on a refused write.** If Postgres refuses one source's rows as bad data, that source skips the span while the others write it, and is paused if it fails again soon after. Each skip and pause is recorded in `indexer.quarantine` (ADR 0048).

Decisions are recorded in [`docs/adr`](docs/adr).

## Documentation

- [Architecture](docs/architecture.md)
- [Deployment](https://github.com/tnolin/mako/blob/main/docs/deploy.md): the indexer is deployed with the MAKO bot, on one server
- [Decision records](docs/adr)
- [AGENTS.md](AGENTS.md), for coding agents

## Contributing, security and license

See [CONTRIBUTING.md](CONTRIBUTING.md) and [SECURITY.md](SECURITY.md). Licensing is per package; see [LICENSE](LICENSE).
