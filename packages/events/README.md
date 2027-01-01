# @ink-indexer/events

Typed, versioned event schema for ink-indexer. These are the payloads in the indexer's `indexer.events` table and the contract for anything that reads it. MIT licensed.

Every event has `v` (schema version, currently `2`), `type`, `chainId` (57073), `txHash`, `logIndex`, `blockNumber` (decimal string) and `blockTimestamp` (unix seconds). `launchpad.*` events also have `launchpad`, `token` and `launchId`. `nft.*` events have `contract` and `source` (`chain` or `opensea`; `txHash` is a synthetic id for OpenSea events) and are typed as `NftEvent`. Addresses and hashes are lowercase. Amounts are decimal strings in base units.

## `launchpad.launch`

```json
{
  "v": 2, "type": "launchpad.launch", "chainId": 57073, "launchpad": "inkypump",
  "token": "0x00000000000000000000000000000000000000d1",
  "launchId": "0x1111111111111111111111111111111111111111111111111111111111111111",
  "txHash": "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "logIndex": 3, "blockNumber": "45300000", "blockTimestamp": 1790000000,
  "hook": "0x893183da2411c7df81f103bfef09e4e46c326ac4",
  "creator": "0x00000000000000000000000000000000000000c1",
  "name": "Shark", "ticker": "FIN", "description": null, "imageUrl": "https://img/x.png",
  "links": { "telegram": null, "twitter": "https://x.com/fin", "website": null },
  "quoteAsset": "0x0000000000000000000000000000000000000000",
  "targetRaise": "1000000000000000000", "totalSupply": "1000000000000000000000000000",
  "startsInPool": false, "poolId": null, "poolManager": null,
  "customHook": null, "hookModules": null
}
```

`quoteAsset` is the zero address for ETH-quoted launches, or the xStocks wrapper token for stock-quoted launches. `startsInPool` is true for a token that trades in a Uniswap v4 pool from its first block; its `poolId`, `poolManager` and `hook` then describe that pool, and `targetRaise` is `null` because there is no bonding curve. `customHook` and `hookModules` are `null` where they do not apply.

`markets` is optional. A token launched into several pools lists each as `{ "quoteAsset", "poolId" }` in launch order, market 0 first, and `quoteAsset` and `poolId` above describe market 0. It is absent (read as `null`) for a single-market token, for a curve token and for rows written before the field existed, so read it with `markets ?? null`.

A Hookit launch that starts in a pool with two markets:

```json
{
  "v": 2, "type": "launchpad.launch", "chainId": 57073, "launchpad": "hookit",
  "token": "0x00000000000000000000000000000000000000d2",
  "launchId": "0x00000000000000000000000000000000000000000000000000000000000000d2",
  "txHash": "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "logIndex": 3, "blockNumber": "56521188", "blockTimestamp": 1790000000,
  "hook": "0x00000000000000000000000000000000000000f2",
  "creator": "0x00000000000000000000000000000000000000c1",
  "name": "Example", "ticker": "EXM", "description": null, "imageUrl": null,
  "links": { "telegram": null, "twitter": null, "website": null },
  "quoteAsset": "0x00000000000000000000000000000000000000a1",
  "targetRaise": null, "totalSupply": "1000000000000000000000000000",
  "startsInPool": true,
  "poolId": "0x1111111111111111111111111111111111111111111111111111111111111111",
  "poolManager": "0x360e68faccca8ca495c1b759fd9eee466db9fb32",
  "customHook": false, "hookModules": ["Anti-Snipe", "Auto-Burn"],
  "markets": [
    { "quoteAsset": "0x00000000000000000000000000000000000000a1", "poolId": "0x1111111111111111111111111111111111111111111111111111111111111111" },
    { "quoteAsset": "0x00000000000000000000000000000000000000a2", "poolId": "0x2222222222222222222222222222222222222222222222222222222222222222" }
  ]
}
```

A Sentry launch also has:

- `feeBps`: what the token takes on each trade, in basis points. `null` for a V4 token and when it could not be read.
- `startMarketCap`: the market cap at the price the pool was initialized at, in quote base units.

Both are absent for other launchpads and on rows written before the fields existed.

## `launchpad.details`

A token's logo and links, listed by its launchpad after the launch was stored without a logo. Sentry launches only, at most one per token.

```json
{
  "v": 2, "type": "launchpad.details", "chainId": 57073, "launchpad": "sentrylauncher",
  "token": "0x00000000000000000000000000000000000000d3",
  "launchId": "0x00000000000000000000000000000000000000000000000000000000000000d3",
  "txHash": "launchpad:details:0x00000000000000000000000000000000000000d3",
  "logIndex": 0, "blockNumber": "64200000", "blockTimestamp": 1790000000,
  "imageUrl": "https://img/x.png",
  "links": { "telegram": null, "twitter": "https://x.com/fin", "website": null }
}
```

- `links` holds the launch's links with the ones listed since.
- `imageUrl` is `null` when only links were listed, within 10 minutes of the launch.
- The event has no transaction. `txHash` is a synthetic id, `blockTimestamp` is the receipt time and `blockNumber` is the chain's latest ingested block then.

## `launchpad.trade`

```json
{
  "v": 2, "type": "launchpad.trade", "chainId": 57073, "launchpad": "inkypump",
  "token": "0x00000000000000000000000000000000000000d1",
  "launchId": "0x1111111111111111111111111111111111111111111111111111111111111111",
  "txHash": "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "logIndex": 3, "blockNumber": "45300000", "blockTimestamp": 1790000000,
  "side": "buy", "trader": "0x00000000000000000000000000000000000000e1",
  "tokenAmount": "7", "quoteAmount": "9", "price": "1000",
  "curveValue": "500000000000000000", "target": "1000000000000000000",
  "progressBpsBefore": 1234, "progressBpsAfter": 5000, "soldBps": 5000,
  "marketCap": "1000000000000", "athMarketCap": "3000000000000",
  "quoteAsset": "0x0000000000000000000000000000000000000000"
}
```

- `quoteAmount` is the gross amount paid on a buy and the net payout on a sell.
- `price` is the price the contract reports with the trade, in quote base units per whole token. `marketCap` is `price × totalSupply / 10^18`.
- `athMarketCap` is the highest market cap the token has reached on the curve or in its pool, in quote base units.
- `curveValue` is the bonding curve's own value at the new tokens-sold figure. A launch bonds when it reaches `target`, so `progressBps = curveValue × 10000 / target`, from 0 to 10,000. It can differ from the contract's `raised` field, which on newer InkyPump hooks also counts buy fees.
- `soldBps` is tokens sold over sale supply in basis points (capped at 10,000) and is the figure inkypump.com displays for curve tokens.
- `progressBpsAfter` tracks value raised on the curve, and both `soldBps` and `progressBpsAfter` reach 10,000 at bond.

## `launchpad.bond`

```json
{
  "v": 2, "type": "launchpad.bond", "chainId": 57073, "launchpad": "inkypump",
  "token": "0x00000000000000000000000000000000000000d1",
  "launchId": "0x1111111111111111111111111111111111111111111111111111111111111111",
  "txHash": "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "logIndex": 3, "blockNumber": "45300000", "blockTimestamp": 1790000000,
  "poolId": "0x1111111111111111111111111111111111111111111111111111111111111111",
  "poolManager": "0x360e68faccca8ca495c1b759fd9eee466db9fb32",
  "liquidityQuote": "2", "liquidityTokens": "3",
  "quoteAsset": "0x0000000000000000000000000000000000000000"
}
```

## `launchpad.swap`

A swap in the Uniswap v4 pool of a token that has bonded.

```json
{
  "v": 2, "type": "launchpad.swap", "chainId": 57073, "launchpad": "inkypump",
  "token": "0x00000000000000000000000000000000000000d1",
  "launchId": "0x1111111111111111111111111111111111111111111111111111111111111111",
  "txHash": "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "logIndex": 3, "blockNumber": "45300000", "blockTimestamp": 1790000000,
  "poolId": "0x1111111111111111111111111111111111111111111111111111111111111111",
  "poolManager": "0x360e68faccca8ca495c1b759fd9eee466db9fb32",
  "side": "buy", "trader": "0x00000000000000000000000000000000000000e1",
  "router": "0x00000000000000000000000000000000000000f1",
  "tokenAmount": "7000000000000000000", "quoteAmount": "50000000000000000",
  "quoteAsset": "0x0000000000000000000000000000000000000000",
  "price": "7142857142857142", "marketCap": "7135714285714284858000000",
  "athMarketCap": "9000000000000000000000000",
  "quoteLiquidity": "4000000000000000000",
  "tokenLiquidity": "9000000000000000000000000",
  "supply": "999000000000000000000000000"
}
```

- `trader` is the sender of the transaction. `router` is the address that called the pool manager, which is a router or aggregator contract for most swaps.
- `quoteAmount` is the quote paid on a buy and received on a sell. `price` is quote base units per 1e18 token base units after the swap.
- `tokenAmount` and `quoteAmount` are the amounts of the pool manager's `Swap` event. They exclude any fee a hook takes, so `quoteAmount` is not necessarily what the wallet paid or received.
- `supply` is the token's total supply minus the balance of the dead address (`0x…dEaD`; for a Chimera token, its constant supply, see `chimera` below), and `marketCap` is `price × supply / 10^18`.
- `quoteLiquidity` is the pool's quote side after the swap, computed from the pool's in-range liquidity and price. It is exact for a full-range position and approximate when other positions exist.
- `tokenLiquidity` is the pool's token side after the swap, in token base units, computed the same way. It is optional: only swaps in pools with a tick range (Hookit Master pools) carry it, and earlier rows and other pools do not. A concentrated pool holds different amounts of each side, so its total liquidity is `quoteLiquidity` plus `tokenLiquidity` valued at `price`.
- `athMarketCap` covers the token's whole history, curve and pool. For a token with several markets it is kept per pool (see `hookit` below).

## Per launchpad

For `inkfun`, `launchId` is the curve contract's address left-padded to 32 bytes, and `hook` is the pool hook the token graduates into. On its trades, `curveValue` is the net quote the curve holds, `soldBps` and `progressBpsAfter` are both the net quote over `target`, and a buy's `quoteAmount` includes the curve fee. After graduation the `launchpad.bond` event carries the pool, and `launchpad.swap` events carry `supply`, the total supply after the graduation burn minus the dead address's balance.

For `tsunami`:

- `launchId` is the curve contract's address left-padded to 32 bytes, and `hook` is the pool's hook.
- On its trades, `curveValue` is the net quote raised, `soldBps` and `progressBpsAfter` are the net quote raised over `target` (10,000 at the closing trade), and a buy's `quoteAmount` is the gross amount spent.
- Every amount, price, market cap and liquidity is in the quote currency's own base units, which can be 6, 8 or 18 decimals.
- `totalSupply` and the `supply` on swaps leave out any inventory the Riptide vault holds for a Riptide launch.
- After graduation the `launchpad.bond` event carries the pool in Calamari's PoolManager, and a pool that Tsunami later moves keeps indexing under the same token.

For `hookit`:

- `launchId` is the token's address left-padded to 32 bytes, because the factories' numeric ids repeat.
- **Master factory tokens** start in a Uniswap v4 pool. The launch has `startsInPool: true`, `targetRaise: null`, the pool's `hook`, `customHook` and `hookModules` (the modules the launch enabled, such as `Anti-Snipe` or `Auto-Burn`, in the order Hookit lists them), and `markets` (every pool's quote asset and pool id, market 0 first) when it launched into several pools.
- **Bonding factory tokens** start on a curve under the graduated-fee hook. Their trades carry `curveValue` (the net quote raised), `target` (the graduation quote), and `soldBps` and `progressBpsAfter` (the net quote raised over `target`, 10,000 at graduation). The launch has `hookModules: null`, and its `launchpad.bond` event carries the pool it graduates into.
- On a swap in a Master pool, `quoteLiquidity` and `tokenLiquidity` are the amounts inside the pool's tick range. Swaps made by a pool's own hook (buybacks) update the pool's state but are not events.
- A token's `supply` leaves out tokens burned to the zero address as well as the dead address. Burned tokens lower the supply only once the token trades in a pool, and curve trades use the supply read at launch.
- For a token with several pools, `athMarketCap` is kept for each pool separately, because the pools' quote currencies differ.
- Every amount, price, market cap and liquidity is in the quote currency's own base units, which can be 6, 8 or 18 decimals.
- The token is stored with `tokens.phase` `pool`. A Classic token is `curve` until it graduates and `bonded` after.

For `chimera`, a campaign launched from the Chimera factory also becomes a token:

- Its `launchpad.launch` comes from the campaign's `CampaignCreated` log, with `launchId` the token's address left-padded to 32 bytes, `startsInPool: true`, `targetRaise: null`, the pool's `hook`, quote asset (WETH or native ETH), `poolId` and `poolManager` (Uniswap's or Calamari's).
- `totalSupply` and every swap's `supply` are the token's constant supply, `totalSupply + permanentSupply × unit`. Activating an NFT burns `unit` tokens to the zero address and redeeming one mints them back, so `totalSupply` alone changes with every activation while the sum does not.
- On a swap, `quoteLiquidity` and `tokenLiquidity` are the amounts inside the launch range.
- The `nft.launch` event of the same log describes the collection.

## Version 1 rows

Rows written before schema version 2 keep their original payloads with `"v": 1`. Version 2 added:

- `launchpad` is one of `inkypump`, `inkfun`, `tsunami`, `hookit` or `chimera` (`LaunchpadKey`); version 1 rows are all `inkypump`.
- `launchpad.launch`: `startsInPool`, `poolId`, `poolManager`, `customHook` and `hookModules`; `targetRaise` can be `null`.
- `launchpad.trade`: `athMarketCap`.
- `launchpad.bond`: `poolManager`.
- `launchpad.swap`: a new event type.

Optional fields added to version 2 without a new version: `launchpad.launch` `markets`, `feeBps` and `startMarketCap`, and `launchpad.swap` `tokenLiquidity`. Rows without them decode as before. `launchpad.details` is a new event type in version 2.

`nft.*` payloads did not change. The package exports `LaunchEventV1`, `TradeEventV1` and `BondEventV1` for the old shapes, and `StoredEvent` for any payload that can be in the table. A reader branches on `v`.

## NFT events

`nft.*` events share a base instead of the `launchpad`, `token` and `launchId` fields: `v`, `type`, `chainId`, `contract` (the collection, also the row's `entity`), `source`, `txHash`, `logIndex`, `blockNumber` and `blockTimestamp`.

- `source: "chain"` events have a real `txHash` and `logIndex`, and `blockTimestamp` is the block time.
- `source: "opensea"` events have a synthetic `txHash` (`os:list:<order hash>`, `os:col:<contract>:<n>`, `os:drop:<contract>:<n>`, `os:stats:<contract>:<n>`), `logIndex` 0, and `blockTimestamp` is the receipt time. `blockNumber` is the chain's latest ingested block when the event was received. After a reorg the row, and `blockNumber` with it, moves to the fork block rather than being deleted.
- Wei amounts are decimal strings. Fields that OpenSea or the chain may not give are `null`.
- Collections on NFTX add optional fields (`market`, `via`, `toPool`, `floorMultiple`, `listingType`, `floorMarket`, `nftxFloorWei`, `poolCount`, `nftxSlug`) and one event type, `nft.auction`. Rows written before they existed lack the fields, so read a missing one as `null` (or as OpenSea for `market`).
- `nft.stats` and `nft.auction` events built from NFTX chain data have a synthetic `txHash` (`nftx:stats:<contract>:<block>:<logIndex>` and `nftx:auction:<auction>:<phase>:<block>[:<logIndex>]`) and `source: "chain"`; they are rolled back with the block like any chain event.

### `nft.collection`

A snapshot, written at discovery and whenever a field changes.

```json
{
  "v": 2, "type": "nft.collection", "chainId": 57073,
  "contract": "0x00000000000000000000000000000000000000a1", "source": "opensea",
  "txHash": "os:col:0x00000000000000000000000000000000000000a1:3", "logIndex": 0,
  "blockNumber": "58966378", "blockTimestamp": 1790000000,
  "slug": "example-collection", "name": "Example", "imageUrl": "https://img/x.png",
  "links": { "twitter": "example", "website": "https://example.xyz", "discord": null },
  "standard": "erc721", "kind": "drop", "verdict": "real",
  "gates": { "page": "pass", "structure": "pass", "traits": "pending", "farm": "pass", "farmShareBps": 410 },
  "manual": false, "safelist": "not_requested", "maxSupply": "2222", "seadrop": true,
  "openseaUrl": "https://opensea.io/collection/example-collection",
  "rarityCalculatedAt": 1790000000, "maxRank": 2222,
  "launchpad": null, "launchToken": null,
  "creator": { "address": "0x00000000000000000000000000000000000000c1", "username": "maker", "verified": false }
}
```

- `launchpad` is `chimera` for a collection launched on Chimera, `nftx` for one that has an NFTX market and no Chimera launch, and `null` otherwise. `launchToken` is the Chimera token, or the NFTX floor token.

- `kind` is `drop` (the collection has a mint phase), `continuous` (NFTs keep minting and burning with no stages, as in Chimera collections) or `legacy` (the mint finished before the indexer's NFT history, so there are no mint events).
- `verdict` is `real` when the collection passes the quality checks, `pending` while they are undecided, and `filtered` when one has failed. `gates` shows each check: `page`, `structure`, `traits` and `farm` are `pass`, `fail` or `pending` (`structure` and `farm` are `n/a` where they do not apply), and `farmShareBps` is the share of minters that are farm wallets. `manual` is true when the verdict or kind was set by hand.
- `creator` is `null` while unknown, and absent on snapshots written before the field existed, so test with `== null`.

### `nft.drop`

```json
{
  "v": 2, "type": "nft.drop", "chainId": 57073,
  "contract": "0x00000000000000000000000000000000000000a1", "source": "opensea",
  "txHash": "os:drop:0x00000000000000000000000000000000000000a1:1", "logIndex": 0,
  "blockNumber": "58966378", "blockTimestamp": 1790000000,
  "slug": "example-collection", "maxSupply": "2222",
  "stages": [
    { "type": "signed_presale", "label": "GTD", "priceWei": "0", "startTime": 1790003600, "endTime": 1790014400, "maxPerWallet": 2, "allowlistCount": 588 },
    { "type": "public_sale", "label": "Public", "priceWei": "500000000000000", "startTime": 1790025200, "endTime": null, "maxPerWallet": null, "allowlistCount": null }
  ]
}
```

`stages` is ordered by start time. Times are unix seconds.

### `nft.mint`

A mint milestone: `stage_start`, `progress` or `sold_out`. A contract that had items minted before the indexer's first stored mint for it gets no `stage_start` or `progress` events, only `sold_out`.

```json
{
  "v": 2, "type": "nft.mint", "chainId": 57073,
  "contract": "0x00000000000000000000000000000000000000a1", "source": "chain",
  "txHash": "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "logIndex": 7,
  "blockNumber": "58966378", "blockTimestamp": 1790000000,
  "kind": "progress", "stageIndex": 0, "stageLabel": "Public", "stagePriceWei": "500000000000000",
  "markBps": 5000, "minted": "1111", "maxSupply": "2222",
  "mintStartTs": 1789995000, "stageStartTs": 1789995000, "minters": 612
}
```

`markBps` is 2500, 5000 or 7500 on `progress` and `null` otherwise. `minters` counts distinct recipients in the indexer's mint history, which spans at most 8 days. A `sold_out` event also has `stageCounts`: `{ stageIndex, label, minted }` per stage. A `stage_start` can come from the schedule before any mint (its `txHash` is then `nft:stage:<contract>:<index>`).

### `nft.listing`

A listing that passed the indexer's filter: public, paid in ETH or WETH, and priced below the last listing written for that item. A listing is announced whatever its expiry.

```json
{
  "v": 2, "type": "nft.listing", "chainId": 57073,
  "contract": "0x00000000000000000000000000000000000000a1", "source": "opensea",
  "txHash": "os:list:0x1111111111111111111111111111111111111111111111111111111111111111", "logIndex": 0,
  "blockNumber": "58966378", "blockTimestamp": 1790000000,
  "tokenId": "4405", "priceWei": "44000000000000000", "currency": "ETH",
  "maker": "0x00000000000000000000000000000000000000b1", "expiresAt": 1790021600,
  "orderHash": "0x1111111111111111111111111111111111111111111111111111111111111111",
  "itemName": "Example #4405", "imageUrl": "https://img/4405.png",
  "floorWei": "42000000000000000", "floorAt": 1789998000,
  "rank": 41, "maxRank": 4440
}
```

- `priceWei` is per unit.
- `floorWei` and `floorAt` are the collection's newest stored floor and the time it was read. For a collection with an NFTX market that floor is the lower of the OpenSea floor and the NFTX pool's spot price. When it comes from the pool, `floorAt` is the event's own time, because the pool price holds until the next trade.
- A floor more than 10 minutes old is read again before the event is written, at most once per collection every 10 minutes. When that read fails, the event carries the older floor with its own `floorAt`.
- `rank` is OpenSea's rarity rank. It is fetched only for listings priced at or under the floor plus 10%, so it is `null` for the rest, and `null` where OpenSea has no rank.

An NFTX listing has `market: "nftx"`, `currency: "ETH"`, `maker` (the listing owner), `orderHash` (the keccak of the transaction hash, log index and token id), `floorMultiple` (150 is 1.50x), `listingType` (`liquid` or `dutch`) and `nftxSlug`. Its `priceWei` is the multiple applied to the pool's spot price at the listing's block, and `expiresAt` is the listing's creation time plus its duration. Every NFTX listing is emitted whatever its price and expiry, except one whose pool has no price.

### `nft.sale`

One event per NFT item in a Seaport fill, and one per item sold through NFTX.

```json
{
  "v": 2, "type": "nft.sale", "chainId": 57073,
  "contract": "0x00000000000000000000000000000000000000a1", "source": "chain",
  "txHash": "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "logIndex": 12,
  "blockNumber": "58966378", "blockTimestamp": 1790000000,
  "tokenId": "4405", "priceWei": "44000000000000000", "currency": "ETH",
  "buyer": "0x00000000000000000000000000000000000000b2", "seller": "0x00000000000000000000000000000000000000b1",
  "orderHash": "0x1111111111111111111111111111111111111111111111111111111111111111",
  "itemName": "Example #4405", "imageUrl": "https://img/4405.png",
  "rank": 41, "maxRank": 4440, "floorWei": "42000000000000000"
}
```

- The price is the ETH or WETH paid on the side opposite the NFTs, split evenly across the items, and per unit for ERC-1155.
- When a buyer's offer is filled against the seller's order in one transaction, the NFT is one sale. The buyer is the offerer of the order that has the NFT in its consideration, the seller is the offerer of the order that has it in its offer, and the price is the buyer order's payment.
- `floorWei` is the latest known floor and can be `null`.
- `toPool: true` marks a Seaport sale whose item went into the NFTX Locker in the same transaction. The field is absent otherwise.

An NFTX sale has `source: "chain"`, `market: "nftx"`, `currency: "ETH"` and `orderHash` set to the keccak of the transaction hash, log index and token id, and its `via` says how the item changed hands: `listing` (a filled or relisted NFTX listing), `instant_sell` (sold to the pool) or `instant_buy` (a floor item bought from the pool). The pool side of an instant trade is the Locker's address, lowercase, in `buyer` (instant sell) or `seller` (instant buy).

```json
{
  "v": 2, "type": "nft.sale", "chainId": 57073,
  "contract": "0x2538d3202844e6b3852570d9ef63a916f900c373", "source": "chain",
  "txHash": "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "logIndex": 31,
  "blockNumber": "61700000", "blockTimestamp": 1790100000,
  "tokenId": "195", "priceWei": "320000000000000", "currency": "ETH",
  "buyer": "0x00000000000000000000000000000000000000b2", "seller": "0xb4c5b5235b98114e9dc227b54e088c11680b2385",
  "orderHash": "0x3333333333333333333333333333333333333333333333333333333333333333",
  "itemName": null, "imageUrl": null, "rank": null, "maxRank": null, "floorWei": "308559859825663",
  "market": "nftx", "via": "instant_buy", "nftxSlug": "lil-dudes"
}
```

### `nft.stats`

```json
{
  "v": 2, "type": "nft.stats", "chainId": 57073,
  "contract": "0x00000000000000000000000000000000000000a1", "source": "opensea",
  "txHash": "os:stats:0x00000000000000000000000000000000000000a1:18", "logIndex": 0,
  "blockNumber": "58966378", "blockTimestamp": 1790000000,
  "floorWei": "42000000000000000", "floor24hAgoWei": "40000000000000000",
  "owners": 731, "volume24hWei": "3500000000000000000", "sales24h": 64,
  "totalSupply": "2222", "maxSupply": "2222", "listedCount": 120, "listedCapped": false
}
```

`floor24hAgoWei` comes from the indexer's own stats history and is `null` under 24 hours of history. `listedCount` is `null` when not counted; it stops at 300 with `listedCapped` true.

For a collection with an NFTX market, `floorWei` and `floor24hAgoWei` are the combined floor, the lower of the OpenSea floor and the NFTX pool's spot price (a tie goes to OpenSea). Three optional fields say where it comes from:

- `floorMarket` is `opensea` or `nftx`, and absent or `null` on rows written before NFTX.
- `nftxFloorWei` is the pool's spot price per NFT, and `poolCount` the NFTs in the pool.
- `nftxSlug` is the collection's name in NFTX's URLs.

Pool moves of 1% or more from the last emitted pool price also emit `nft.stats` (`source: "chain"`). The fields only OpenSea knows are copied from the newest OpenSea stats at that time, or `null` when OpenSea has none: `owners`, `volume24hWei` and `sales24h` are nullable.

NFTX prices come from the pool's price in its `PoolStateUpdated` events, `10^18 · 2^192 / sqrtPriceX96²` wei per NFT when the pool pairs the floor token with flETH as currency0, and its inverse otherwise. It is rounded down.

### `nft.launch`

A Chimera campaign was created, or a collection opened trading on NFTX. `contract` is the collection.

```json
{
  "v": 2, "type": "nft.launch", "chainId": 57073,
  "contract": "0x00000000000000000000000000000000000000a1", "source": "chain",
  "txHash": "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "logIndex": 4,
  "blockNumber": "58966378", "blockTimestamp": 1790000000,
  "launchpad": "chimera", "campaignId": "5",
  "token": "0x00000000000000000000000000000000000000d1", "tokenSymbol": "EXA", "tokenName": "Example",
  "creator": "0x00000000000000000000000000000000000000c1",
  "poolId": "0x2222222222222222222222222222222222222222222222222222222222222222"
}
```

For `launchpad: "nftx"` the launch is the collection's `CollectionInitialized`: `campaignId` and `token` are the floor token's address, `tokenName` and `tokenSymbol` come from `CollectionCreated`, `creator` is the address that created the NFTX collection, and `poolId` is the Uniswap v4 pool. The optional `nftxFloorWei` is the pool's spot price per NFT when trading opened, `poolCount` the NFTs seeded into the pool (each counted once) and `nftxSlug` the collection's name in NFTX's URLs.

### `nft.auction`

A Uniswap continuous clearing auction of an NFTX floor token, or of the claim token of a launch made through NFTX's launchpad, followed for its whole life. `contract` is the collection.

- A floor-token auction is followed only when it was created by the collection's NFTX creator, its NFT contract's owner or NFTX's launchpad, is paid in ETH, sells at least half of the floor token's supply and is the collection's first such auction.
- The launchpad's own auction of a launch is always followed: `token` is its claim token (one claim token is one NFT) and `currency` is `"ETH"` or the currency's address.

One type covers its phases:

- `created`: the indexer recognised the auction.
- `live`: bidding opened, at `max(startBlock, the block the tokens arrived)`.
- `price`: the clearing price updated between the start and the end block.
- `ended`: the auction reached its end block.

```json
{
  "v": 2, "type": "nft.auction", "chainId": 57073,
  "contract": "0x00000000000000000000000000000000000000a1", "source": "chain",
  "txHash": "nftx:auction:0xf74d83a782aa45ec00d4f425714c028749a03563:ended:60471589", "logIndex": 0,
  "blockNumber": "60471589", "blockTimestamp": 1790000000,
  "phase": "ended",
  "auction": "0xf74d83a782aa45ec00d4f425714c028749a03563",
  "token": "0xc166c1b94ae9e2a590346ca6d103a4a6636a9f63", "currency": "ETH",
  "startBlock": "60385189", "endBlock": "60471589", "claimBlock": "60471889",
  "startsAt": 1789913600, "endsAt": 1790000000, "claimsAt": 1790000300,
  "supply": "1100", "minBidWei": "99999999999999", "clearingPriceWei": "99999999999999",
  "raisedWei": "10171999999999999", "requiredRaiseWei": "0", "bidders": 11,
  "graduated": true, "cleared": "101", "nftxSlug": null
}
```

- Prices are per NFT, in the currency's smallest unit: the auction's Q96 price times 10^18 over 2^96, rounded down. `minBidWei` is the starting minimum bid and `clearingPriceWei` the minimum bid now, the price every filled bid pays.
- `currency` is `"ETH"` only for the zero address. Any other currency is its lowercase address; the indexer never reads a token's `symbol()`.
- `raisedWei`, and `graduated` and `cleared` on `ended`, are read from the auction at the block with its checkpoint advanced, because the auction only updates them lazily. `graduated` is whether the raise reached `requiredRaiseWei`; when it is false every bid is refunded.
- `startsAt`, `endsAt` and `claimsAt` are the block times, estimated at one second per block while a block is still ahead.
- `bidders` counts distinct bid owners up to the phase.
- A kept auction found later, for instance when its collection is created after it, emits `created` at the block of the batch that kept it.

## Identity

`(txHash, logIndex)` is the stable identity of a launchpad event. One log can yield several NFT events (a sweep sells many items in one log, and one SeaDrop log can cross two mint milestones), so an NFT event's identity is the row's `(tx_hash, log_index, sub)`, and deduping NFT events on `(txHash, logIndex)` would drop real events. A consumer that reads only payloads can use:

| Event | Identity from the payload |
| --- | --- |
| `launchpad.*` (including `launchpad.swap` and `launchpad.details`) | `txHash`, `logIndex` |
| `nft.sale` | `txHash`, `logIndex`, `contract`, `tokenId` |
| `nft.mint` | `txHash`, `logIndex`, `kind`, and `markBps` (for `progress`) or `stageIndex` (for `stage_start`) |
| `nft.launch` | `txHash`, `logIndex` |
| `nft.auction` | `txHash`, which is `nftx:auction:<auction>:<phase>:<block>`, with `:<logIndex>` for a phase tied to a log |
| `nft.stats` from an NFTX pool move | `txHash`, which is `nftx:stats:<contract>:<block>:<logIndex>` |
| OpenSea-derived events (`nft.collection`, `nft.drop`, `nft.listing`, `nft.stats`, and stage starts from the schedule) | `txHash`, which is a unique synthetic id |

The table's `id` can change after a reorg rollback, because rolled-back chain events are deleted and the new fork's events are inserted with new ids, so dedupe on these identities and not on `id`.

## Confirmation

The indexer writes events as soon as their block is seen, with `confirmed = false`, and marks them confirmed one block later. Consumers choose whether to act on unconfirmed events. `confirmed` is set in the same commit that writes newer confirmed events, so a query for `confirmed and id > $1` never skips an older row.

Confirmed is not final. A reorg rollback deletes every chain row above the fork point, up to 128 blocks back, confirmed rows included, and the new fork's events are inserted with new ids. Off-chain `os:`, `nft:` and `launchpad:` rows are moved to the fork block, unconfirmed, and keep their ids (see [ADR 0018](../../docs/adr/0018-off-chain-events.md)). Identify events as the [Identity](#identity) table says, and treat events within the last 128 blocks of the chain head as revisable.
