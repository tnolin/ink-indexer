# ink-indexer

[![CI](https://github.com/tnolin/ink-indexer/actions/workflows/ci.yml/badge.svg)](https://github.com/tnolin/ink-indexer/actions/workflows/ci.yml)
[![License: MIT / AGPL-3.0](https://img.shields.io/badge/license-MIT%20%2F%20AGPL--3.0-blue)](LICENSE)

Open SDK and indexer for memecoin launchpads and NFTs on [Ink](https://inkonchain.com).

ink-indexer follows the Ink blockchain and OpenSea, and writes token launches, trades, NFT mints, sales and listings to Postgres as typed events. Bots, dashboards and AI agents read them with SQL. It powers the [MAKO](https://github.com/tnolin/mako) alert bot.

## How it works

<p>
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/how-it-works-dark.svg">
  <img src="docs/images/how-it-works-light.svg" alt="Ink and OpenSea feed the indexer, which uses the SDK to write typed events to Postgres. Your app reads them with SQL.">
</picture>
</p>

[Architecture](docs/architecture.md) covers each part in detail.

## Supported launchpads and marketplaces

| Platform | What is indexed | X |
| :-- | :-- | :-- |
| <img src="docs/images/platforms/hookit.png" width="20" height="20" align="top" alt="">&nbsp; [Hookit.fun](https://www.hookit.fun) | Token launches, trades and bonding | [@hookitfun](https://x.com/hookitfun) |
| <img src="docs/images/platforms/sentrylauncher.png" width="20" height="20" align="top" alt="">&nbsp; [Sentry](https://www.sentry.trading) | Token launches and trades | [@sentrylauncher](https://x.com/sentrylauncher) |
| <img src="docs/images/platforms/opensea.svg" width="20" height="20" align="top" alt="">&nbsp; [OpenSea](https://opensea.io) | NFT drops, mints, sales, listings and floor prices | [@opensea](https://x.com/opensea) |
| <img src="docs/images/platforms/nftx.svg" width="20" height="20" align="top" alt="">&nbsp; [NFTX](https://nftx.io) | NFT prices, sales, listings and auctions | [@NFTX_](https://x.com/NFTX_) |
| <img src="docs/images/platforms/chimera.svg" width="20" height="20" align="top" alt="">&nbsp; [Chimera](https://www.chimeras.ink) | NFT collection launches and token trades |  |
| <img src="docs/images/platforms/tsunami.png" width="20" height="20" align="top" alt="">&nbsp; [Tsunami](https://tsunami.trade) | Token launches, trades and bonding | [@TsunamiLaunch](https://x.com/TsunamiLaunch) |
| <img src="docs/images/platforms/inkfun.svg" width="20" height="20" align="top" alt="">&nbsp; [ink.fun](https://ink.fun) | Token launches, trades and bonding | [@inkfun_](https://x.com/inkfun_) |
| <img src="docs/images/platforms/inkypump.svg" width="20" height="20" align="top" alt="">&nbsp; [InkyPump](https://inkypump.com/ink/join/MAKO) | Token launches, trades and bonding | [@inkyswap](https://x.com/inkyswap) |

Contract addresses are in [docs/contracts.md](docs/contracts.md).

## Quick start

Requires Node.js 22.12 or later and pnpm 12.

```sh
git clone https://github.com/tnolin/ink-indexer.git
cd ink-indexer
pnpm install
pnpm db:dev
```

`pnpm db:dev` runs a local Postgres. In a second terminal, start the indexer:

```sh
DATABASE_URL=postgres://ink:ink@localhost:5432/ink pnpm start
```

It creates the tables, catches up with the chain, then follows new blocks.

## Reading events

Every event is a row in `indexer.events`. Keep the last `id` you read and ask for the rows after it:

```sql
select id, type, payload
from indexer.events
where confirmed and id > $1
order by id
limit 500;
```

The [events reference](packages/events/README.md) describes each event type, with example payloads and how reorgs are handled.

## Using the SDK

The SDK turns contract logs from every supported platform into typed events. It works with any [viem](https://viem.sh) client:

```ts
import { decodeSentrylauncherLog } from "@ink-indexer/sdk"

const event = decodeSentrylauncherLog(log)
if (event?.kind === "launched") console.log(event.token, event.creator)
```

Print recent Sentry launches:

```sh
pnpm tsx examples/decode-launches.ts
```

The [SDK README](packages/sdk/README.md) lists the decoder for each platform.

## Configuration

Set these in the environment or in a `.env` file.

| Variable | Description |
| --- | --- |
| `DATABASE_URL` | Postgres connection string. Required. |
| `INK_RPC_WS_URLS` | Ink RPC endpoints, comma-separated. Defaults to public endpoints. |
| `INDEXER_SOURCES` | Platforms to index, comma-separated. Defaults to all. |
| `OPENSEA_API_KEY` | Turns on OpenSea collections, drops, listings and floor prices. |

The [indexer README](apps/indexer/README.md) covers every variable, backfills and maintenance commands.

## Repository structure

```text
ink-indexer/
├── apps/
│   └── indexer/     # Follows Ink and OpenSea, writes events to Postgres
├── packages/
│   ├── sdk/         # Log decoders, curve and pool math, state readers
│   ├── events/      # Typed event schema
│   └── db/          # Postgres schema and migrations
├── examples/        # Runnable SDK scripts
└── docs/            # Architecture, contracts and decision records
```

## Documentation

- [Architecture](docs/architecture.md)
- [Events reference](packages/events/README.md)
- [Running the indexer](apps/indexer/README.md)
- [Contracts](docs/contracts.md)
- [Decision records](docs/adr)
- [Changelog](CHANGELOG.md)

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Report security issues as described in [SECURITY.md](SECURITY.md).

## License

The SDK and event schema are [MIT](packages/sdk/LICENSE). The indexer and database packages are [AGPL-3.0](apps/indexer/LICENSE).
