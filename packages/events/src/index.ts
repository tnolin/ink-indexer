export const SCHEMA_VERSION = 2 as const

/** Lowercase 0x-prefixed hex. */
export type Address = `0x${string}`
/** Lowercase 0x-prefixed 32-byte hex. */
export type Hash = `0x${string}`

export type LaunchpadKey =
  | "inkypump"
  | "inkfun"
  | "tsunami"
  | "hookit"
  | "chimera"
  | "sentrylauncher"

export type LaunchpadBase = {
  v: typeof SCHEMA_VERSION
  chainId: 57073
  launchpad: LaunchpadKey
  token: Address
  launchId: Hash
  txHash: Hash
  logIndex: number
  /** Decimal string. */
  blockNumber: string
  /** Unix seconds. */
  blockTimestamp: number
}

/** All amounts are decimal strings in base units. */
export type LaunchEvent = LaunchpadBase & {
  type: "launchpad.launch"
  hook: Address
  creator: Address
  name: string | null
  ticker: string | null
  description: string | null
  imageUrl: string | null
  links: { telegram: string | null; twitter: string | null; website: string | null }
  quoteAsset: Address
  /** Null for a token that starts in a pool and has no bonding curve. */
  targetRaise: string | null
  totalSupply: string
  /** True when the token trades in a pool from its first block. */
  startsInPool: boolean
  poolId: Hash | null
  poolManager: Address | null
  /** Whether the pool uses a hook written for the launchpad. Null where it does not apply. */
  customHook: boolean | null
  hookModules: string[] | null
  /**
   * Every market of a token launched into several pools, in launch order with market 0 first. Null
   * for a single-market or curve token. Absent on rows written before this field existed.
   */
  markets?: { quoteAsset: Address; poolId: Hash }[] | null
  /**
   * What the token takes on each trade, in basis points. Null when it could not be read and for a
   * Sentry V4 token. Set for Sentry launches only; absent elsewhere and on earlier rows.
   */
  feeBps?: number | null
  /**
   * The market cap at the price the pool was initialized at, in quote base units. Set for Sentry
   * launches only; absent elsewhere and on earlier rows.
   */
  startMarketCap?: string
}

/**
 * A token's logo and links, listed by its launchpad after the launch was stored without a logo. At
 * most one per token. It has no transaction: `txHash` is `launchpad:details:<token>`, and
 * `blockNumber` and `blockTimestamp` are those of its receipt.
 */
export type LaunchDetailsEvent = Omit<LaunchpadBase, "txHash"> & {
  type: "launchpad.details"
  txHash: string
  imageUrl: string | null
  /** The launch's links with the ones listed since. */
  links: LaunchEvent["links"]
}

export type TradeEvent = LaunchpadBase & {
  type: "launchpad.trade"
  side: "buy" | "sell"
  trader: Address
  tokenAmount: string
  /** Gross quote paid on a buy, net quote paid out on a sell. */
  quoteAmount: string
  /** Quote base units per whole token after the trade. */
  price: string
  /** The curve's own value at the new `sold`. Bonding happens when it reaches `target`. */
  curveValue: string
  target: string
  progressBpsBefore: number
  progressBpsAfter: number
  /**
   * The progress the launchpad's own site shows, in basis points from 0 to 10,000: tokens sold over
   * the sale supply on InkyPump, net quote raised over `target` on ink.fun and on Tsunami.
   */
  soldBps: number
  marketCap: string
  /** The highest market cap the token has reached, on the curve or in its pool, in quote base units. */
  athMarketCap: string
  quoteAsset: Address
}

export type BondEvent = LaunchpadBase & {
  type: "launchpad.bond"
  poolId: Hash
  poolManager: Address
  liquidityQuote: string
  liquidityTokens: string
  quoteAsset: Address
}

/** A swap in a Uniswap v4 pool of a tracked token. Amounts are decimal strings in base units. */
export type SwapEvent = LaunchpadBase & {
  type: "launchpad.swap"
  poolId: Hash
  poolManager: Address
  side: "buy" | "sell"
  /** The transaction's sender. */
  trader: Address
  /** The address that called the pool manager. */
  router: Address
  tokenAmount: string
  /** Quote paid on a buy, quote received on a sell. */
  quoteAmount: string
  quoteAsset: Address
  /** Quote base units per 1e18 token base units after the swap. */
  price: string
  /** Price times the circulating supply, in quote base units. */
  marketCap: string
  /** The highest market cap the token has reached, on the curve or in its pool. */
  athMarketCap: string
  /** The pool's quote side after the swap, in quote base units. */
  quoteLiquidity: string
  /**
   * The pool's token side after the swap, in token base units. Together with `quoteLiquidity` it
   * describes a concentrated pool, whose two sides are not equal in value. Absent on earlier rows.
   */
  tokenLiquidity?: string
  /** Total supply minus the dead address's balance, in token base units. For a Chimera token, the constant supply: totalSupply + permanentSupply × unit, which activating or redeeming an NFT does not change. */
  supply: string
}

export type LaunchpadEvent = LaunchEvent | LaunchDetailsEvent | TradeEvent | BondEvent | SwapEvent

/** Launch row as written before schema version 2. */
export type LaunchEventV1 = Omit<
  LaunchEvent,
  | "v"
  | "launchpad"
  | "targetRaise"
  | "startsInPool"
  | "poolId"
  | "poolManager"
  | "customHook"
  | "hookModules"
> & { v: 1; launchpad: "inkypump"; targetRaise: string }

/** Trade row as written before schema version 2. */
export type TradeEventV1 = Omit<TradeEvent, "v" | "launchpad" | "athMarketCap"> & {
  v: 1
  launchpad: "inkypump"
}

/** Bond row as written before schema version 2. */
export type BondEventV1 = Omit<BondEvent, "v" | "launchpad" | "poolManager"> & {
  v: 1
  launchpad: "inkypump"
}

export type NftBase = {
  v: 1 | 2
  chainId: 57073
  /** Collection contract, lowercase. Also the row's `entity`. */
  contract: Address
  source: "chain" | "opensea"
  /** A real transaction hash for chain events, a synthetic id for OpenSea events. */
  txHash: string
  logIndex: number
  /** Decimal string. */
  blockNumber: string
  /** Unix seconds: block time for chain events, receipt time for OpenSea events. */
  blockTimestamp: number
}

export type GateState = "pass" | "fail" | "pending"

export type NftGates = {
  page: GateState
  structure: GateState | "n/a"
  traits: GateState
  farm: GateState | "n/a"
  /** Share of the collection's distinct minters that are farm wallets, in basis points. */
  farmShareBps: number | null
}

export type NftCollectionEvent = NftBase & {
  type: "nft.collection"
  slug: string | null
  name: string | null
  imageUrl: string | null
  links: { twitter: string | null; website: string | null; discord: string | null }
  standard: "erc721" | "erc1155"
  kind: "drop" | "continuous" | "legacy"
  verdict: "real" | "pending" | "filtered"
  gates: NftGates
  /** True when the verdict was set by hand. */
  manual: boolean
  safelist: string | null
  /** Decimal string. */
  maxSupply: string | null
  seadrop: boolean
  openseaUrl: string | null
  /** Unix seconds, from the collection's rarity data. Null when absent. */
  rarityCalculatedAt: number | null
  maxRank: number | null
  launchpad: "chimera" | "nftx" | null
  /** The Chimera token of a collection launched there, or the floor token of one created on NFTX. */
  launchToken: Address | null
  /**
   * Who made the collection: the launch creator for a Chimera collection, else the owner OpenSea
   * names, with the OpenSea account's username and verified flag. Null while none is known.
   * Absent (undefined) on snapshots written before this field existed, so test with `== null`.
   */
  creator: { address: Address; username: string | null; verified: boolean } | null
}

export type NftDropStage = {
  type: string
  label: string
  /** Decimal string. */
  priceWei: string
  /** Unix seconds. */
  startTime: number
  /** Unix seconds. Null when the stage has no end. */
  endTime: number | null
  /** Null when the stage has no per-wallet cap. */
  maxPerWallet: number | null
  /** Null for stages without an allowlist, such as the public sale. */
  allowlistCount: number | null
}

export type NftDropEvent = NftBase & {
  type: "nft.drop"
  slug: string | null
  /** Decimal string. */
  maxSupply: string | null
  /** Ordered by start. */
  stages: NftDropStage[]
}

export type NftMintEvent = NftBase & {
  type: "nft.mint"
  kind: "stage_start" | "progress" | "sold_out"
  stageIndex: number
  stageLabel: string
  /** Decimal string. */
  stagePriceWei: string
  /** 2500, 5000 or 7500 for `progress`, null otherwise. */
  markBps: 2500 | 5000 | 7500 | null
  /** Decimal string. */
  minted: string
  /** Decimal string. */
  maxSupply: string
  /** Unix seconds. */
  mintStartTs: number
  /** Unix seconds. */
  stageStartTs: number
  /** Distinct recipients in the indexer's mint history, at most 8 days. */
  minters: number
  /** Only on `sold_out`: mints per stage. */
  stageCounts?: { stageIndex: number; label: string; minted: string }[]
}

export type NftCurrency = "ETH" | "WETH"

export type NftListingEvent = NftBase & {
  type: "nft.listing"
  tokenId: string
  /** Decimal string. */
  priceWei: string
  currency: NftCurrency
  maker: Address
  /** Unix seconds. */
  expiresAt: number
  orderHash: Hash
  itemName: string | null
  imageUrl: string | null
  /** Decimal string. */
  floorWei: string | null
  /** Unix seconds. */
  floorAt: number | null
  rank: number | null
  maxRank: number | null
  /** The market the listing is on. Absent means OpenSea. */
  market?: "opensea" | "nftx"
  /** NFTX only: the listing's price as a multiple of the floor, 150 meaning 1.50x. */
  floorMultiple?: number | null
  /** NFTX only. */
  listingType?: "liquid" | "dutch" | null
  /** NFTX only: the collection's name in NFTX's URLs. */
  nftxSlug?: string | null
}

export type NftSaleEvent = NftBase & {
  type: "nft.sale"
  tokenId: string
  /** Decimal string. */
  priceWei: string
  currency: NftCurrency
  buyer: Address
  seller: Address
  orderHash: Hash
  itemName: string | null
  imageUrl: string | null
  rank: number | null
  maxRank: number | null
  /** The latest known floor, decimal string. */
  floorWei: string | null
  /** The market the sale happened on. Absent means OpenSea. */
  market?: "opensea" | "nftx"
  /**
   * NFTX only: how the item changed hands. The pool side of an instant trade is the NFTX Locker's
   * address, in `buyer` for an instant sell and in `seller` for an instant buy.
   */
  via?: "listing" | "instant_sell" | "instant_buy" | null
  /** True on an OpenSea sale whose item went to the NFTX Locker in the same transaction. */
  toPool?: boolean
  /** NFTX only: the collection's name in NFTX's URLs. */
  nftxSlug?: string | null
}

export type NftStatsEvent = NftBase & {
  type: "nft.stats"
  /** Decimal string. */
  floorWei: string | null
  /** From the indexer's own stats history, null under 24 hours of history. */
  floor24hAgoWei: string | null
  /** Null on a row built from a pool price before any OpenSea stats exist. */
  owners: number | null
  /** Decimal string. Null as `owners`. */
  volume24hWei: string | null
  /** Null as `owners`. */
  sales24h: number | null
  /** Decimal string. Null when the supply is not known. */
  totalSupply: string | null
  /** Decimal string. The supply cap, where the collection has one; null when it is not known. */
  maxSupply: string | null
  /** Active listings counted, null when not counted. */
  listedCount: number | null
  /** True when `listedCount` stopped at the counting limit and the real number is higher. */
  listedCapped: boolean
  /** Which market `floorWei` comes from, for a collection on NFTX. */
  floorMarket?: "opensea" | "nftx" | null
  /** NFTX pool spot price per NFT, decimal string. */
  nftxFloorWei?: string | null
  /** NFTs in the NFTX pool. */
  poolCount?: number | null
  /** The collection's name in NFTX's URLs. */
  nftxSlug?: string | null
}

/**
 * A collection and its token launched: a Chimera campaign was created, or a collection opened
 * trading on NFTX.
 */
export type NftLaunchEvent = NftBase & {
  type: "nft.launch"
  launchpad: "chimera" | "nftx"
  /** Decimal string for Chimera; the floor token address for NFTX. */
  campaignId: string
  /** The Chimera token, or the NFTX floor token. */
  token: Address
  /** The token's `symbol()` at launch; null when the call reverts. */
  tokenSymbol: string | null
  /** The token's `name()` at launch; null when the call reverts. */
  tokenName: string | null
  creator: Address
  poolId: Hash
  /** NFTX only: the pool's spot price per NFT when trading opened, decimal string. */
  nftxFloorWei?: string | null
  /** NFTX only: the NFTs seeded into the pool when it opened, each counted once. */
  poolCount?: number | null
  /** NFTX only: the collection's name in NFTX's URLs. */
  nftxSlug?: string | null
}

/**
 * A Uniswap continuous clearing auction of an NFTX collection's floor token, or of the claim token
 * of a launch made through NFTX's launchpad. One type covers its
 * life: `created` when it is recognised, `live` when bidding opens, `price` when its clearing
 * price updates and `ended` at the end block. `contract` is the collection.
 */
export type NftAuctionEvent = NftBase & {
  type: "nft.auction"
  phase: "created" | "live" | "price" | "ended"
  auction: Address
  /** The token the auction sells: the collection's floor token, or a launch's claim token, one per NFT. */
  token: Address
  /**
   * `"ETH"` only for the zero address; any other currency is its lowercase address. The prices and
   * raised amounts below are in the currency's smallest unit, whatever their `Wei` suffix.
   */
  currency: "ETH" | Address
  /** Decimal strings. */
  startBlock: string
  endBlock: string
  claimBlock: string
  /** Unix seconds, estimated from the block time while the block is still ahead. */
  startsAt: number
  endsAt: number
  claimsAt: number
  /** Whole NFTs on sale, decimal string. */
  supply: string
  /** The starting minimum bid per NFT, in the currency's smallest unit. */
  minBidWei: string
  /** The clearing price per NFT: the minimum bid now. Equal to `minBidWei` on `created`. */
  clearingPriceWei: string
  /** Decimal string. */
  raisedWei: string
  /** The raise below which the auction fails and bids are refunded. Decimal string. */
  requiredRaiseWei: string
  /** Distinct bid owners up to this phase. */
  bidders: number
  /** Set on `ended` only. */
  graduated: boolean | null
  /** Whole NFTs sold, decimal string. Set on `ended` only. */
  cleared: string | null
  /** The collection's name in NFTX's URLs. */
  nftxSlug: string | null
}

export type NftEvent =
  | NftCollectionEvent
  | NftDropEvent
  | NftMintEvent
  | NftListingEvent
  | NftSaleEvent
  | NftStatsEvent
  | NftLaunchEvent
  | NftAuctionEvent

export type IndexerEvent = LaunchpadEvent | NftEvent
export type IndexerEventType = IndexerEvent["type"]

/** Any payload that can be in `indexer.events`: current shapes and the rows written before version 2. */
export type StoredEvent = IndexerEvent | LaunchEventV1 | TradeEventV1 | BondEventV1
