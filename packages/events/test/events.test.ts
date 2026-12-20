import { describe, expect, expectTypeOf, it } from "vitest"
import {
  type Address,
  type BondEvent,
  type BondEventV1,
  type Hash,
  type IndexerEvent,
  type LaunchEvent,
  type LaunchEventV1,
  type LaunchpadEvent,
  type LaunchpadKey,
  type NftAuctionEvent,
  type NftCollectionEvent,
  type NftDropEvent,
  type NftEvent,
  type NftLaunchEvent,
  type NftListingEvent,
  type NftMintEvent,
  type NftSaleEvent,
  type NftStatsEvent,
  SCHEMA_VERSION,
  type StoredEvent,
  type SwapEvent,
  type TradeEvent,
  type TradeEventV1,
} from "../src/index"

describe("@ink-indexer/events", () => {
  it("schema version is 2", () => {
    expect(SCHEMA_VERSION).toBe(2)
  })

  it("LaunchpadKey lists six launchpads", () => {
    expectTypeOf<LaunchpadKey>().toEqualTypeOf<
      "inkypump" | "inkfun" | "tsunami" | "hookit" | "chimera" | "sentrylauncher"
    >()
  })

  it("narrows launchpad.swap", () => {
    const onlySwaps = (e: IndexerEvent) => (e.type === "launchpad.swap" ? e : null)
    expectTypeOf(onlySwaps).returns.toEqualTypeOf<SwapEvent | null>()
    const supply = (e: SwapEvent) => e.supply
    expectTypeOf(supply).returns.toEqualTypeOf<string>()
    expectTypeOf<SwapEvent["side"]>().toEqualTypeOf<"buy" | "sell">()
    expectTypeOf<SwapEvent["poolId"]>().toEqualTypeOf<Hash>()
    expectTypeOf<SwapEvent>().toExtend<LaunchpadEvent>()
  })

  it("launch events carry the pool fields", () => {
    expectTypeOf<LaunchEvent["startsInPool"]>().toEqualTypeOf<boolean>()
    expectTypeOf<LaunchEvent["poolId"]>().toEqualTypeOf<Hash | null>()
    expectTypeOf<LaunchEvent["poolManager"]>().toEqualTypeOf<Address | null>()
    expectTypeOf<LaunchEvent["customHook"]>().toEqualTypeOf<boolean | null>()
    expectTypeOf<LaunchEvent["hookModules"]>().toEqualTypeOf<string[] | null>()
    expectTypeOf<LaunchEvent["targetRaise"]>().toEqualTypeOf<string | null>()
  })

  it("trades carry the running ath and bonds the pool manager", () => {
    expectTypeOf<TradeEvent["athMarketCap"]>().toEqualTypeOf<string>()
    expectTypeOf<BondEvent["poolManager"]>().toEqualTypeOf<Address>()
  })

  it("StoredEvent accepts a v1 trade without athMarketCap", () => {
    const { athMarketCap: _ath, v: _v, ...rest } = {} as TradeEvent
    const old: TradeEventV1 = { ...rest, v: 1, launchpad: "inkypump" }
    const stored: StoredEvent = old
    expect(stored.v).toBe(1)
    expectTypeOf<TradeEventV1["v"]>().toEqualTypeOf<1>()
    expectTypeOf<LaunchEventV1["v"]>().toEqualTypeOf<1>()
    expectTypeOf<BondEventV1["v"]>().toEqualTypeOf<1>()
    expectTypeOf<IndexerEvent>().toExtend<StoredEvent>()
  })

  it("narrows the union by type", () => {
    const onlyTrades = (e: IndexerEvent) => (e.type === "launchpad.trade" ? e : null)
    expectTypeOf(onlyTrades).returns.toEqualTypeOf<TradeEvent | null>()
  })

  it("narrows nft.listing", () => {
    const onlyListings = (e: IndexerEvent) => (e.type === "nft.listing" ? e : null)
    expectTypeOf(onlyListings).returns.toEqualTypeOf<NftListingEvent | null>()
    const price = (e: NftListingEvent) => e.priceWei
    expectTypeOf(price).returns.toEqualTypeOf<string>()
  })

  it("nft.mint progress has markBps", () => {
    const e: NftMintEvent = {
      v: 1,
      chainId: 57073,
      contract: "0x1",
      source: "chain",
      txHash: "0xabc",
      logIndex: 0,
      blockNumber: "1",
      blockTimestamp: 1,
      type: "nft.mint",
      kind: "progress",
      stageIndex: 0,
      stageLabel: "Public",
      stagePriceWei: "0",
      markBps: 2500,
      minted: "250",
      maxSupply: "1000",
      mintStartTs: 1,
      stageStartTs: 1,
      minters: 40,
    }
    expect(e.markBps).toBe(2500)
    expectTypeOf(e.kind).toEqualTypeOf<"stage_start" | "progress" | "sold_out">()
    expectTypeOf<NftMintEvent["stageCounts"]>().toEqualTypeOf<
      { stageIndex: number; label: string; minted: string }[] | undefined
    >()
  })

  it("markBps rejects a number outside 2500, 5000, 7500 or null", () => {
    expectTypeOf<NftMintEvent["markBps"]>().toEqualTypeOf<2500 | 5000 | 7500 | null>()
    const mark = (e: NftMintEvent) => {
      e.markBps = 7500
      e.markBps = null
      // @ts-expect-error 3000 is not a milestone
      e.markBps = 3000
    }
    expect(mark).toBeTypeOf("function")
  })

  it("a drop stage may have no end, cap or allowlist", () => {
    type Stage = NftDropEvent["stages"][number]
    expectTypeOf<Stage["endTime"]>().toEqualTypeOf<number | null>()
    expectTypeOf<Stage["maxPerWallet"]>().toEqualTypeOf<number | null>()
    expectTypeOf<Stage["allowlistCount"]>().toEqualTypeOf<number | null>()
  })

  it("IndexerEvent includes NftSaleEvent", () => {
    expectTypeOf<NftSaleEvent>().toExtend<IndexerEvent>()
    expectTypeOf<NftEvent>().toExtend<IndexerEvent>()
    expectTypeOf<LaunchpadEvent>().toExtend<IndexerEvent>()
    expectTypeOf<IndexerEvent>().toEqualTypeOf<LaunchpadEvent | NftEvent>()
  })

  it("nft.collection carries the launchpad and its token", () => {
    expectTypeOf<NftCollectionEvent["launchpad"]>().toEqualTypeOf<"chimera" | "nftx" | null>()
    expectTypeOf<NftCollectionEvent["launchToken"]>().toEqualTypeOf<Address | null>()
    expectTypeOf<NftCollectionEvent["gates"]["structure"]>().toEqualTypeOf<
      "pass" | "fail" | "pending" | "n/a"
    >()
  })

  it("nft.collection carries the creator and their OpenSea account state", () => {
    expectTypeOf<NftCollectionEvent["creator"]>().toEqualTypeOf<{
      address: Address
      username: string | null
      verified: boolean
    } | null>()
  })

  it("nft.launch is a chain event of a Chimera campaign", () => {
    const e: NftLaunchEvent = {
      v: 1,
      chainId: 57073,
      contract: "0x1",
      source: "chain",
      txHash: "0xabc",
      logIndex: 2,
      blockNumber: "1",
      blockTimestamp: 1,
      type: "nft.launch",
      launchpad: "chimera",
      campaignId: "7",
      token: "0x2",
      tokenSymbol: null,
      tokenName: "Token",
      creator: "0x3",
      poolId: "0x4",
    }
    expect(e.tokenSymbol).toBeNull()
    expectTypeOf<NftLaunchEvent["launchpad"]>().toEqualTypeOf<"chimera" | "nftx">()
    expectTypeOf<NftLaunchEvent["campaignId"]>().toEqualTypeOf<string>()
    expectTypeOf<NftLaunchEvent["tokenSymbol"]>().toEqualTypeOf<string | null>()
    expectTypeOf<NftLaunchEvent["tokenName"]>().toEqualTypeOf<string | null>()
    expectTypeOf<NftLaunchEvent["creator"]>().toEqualTypeOf<Address>()
    expectTypeOf<NftLaunchEvent["poolId"]>().toEqualTypeOf<Hash>()
    expectTypeOf<NftLaunchEvent>().toExtend<NftEvent>()
    const onlyLaunches = (x: IndexerEvent) => (x.type === "nft.launch" ? x : null)
    expectTypeOf(onlyLaunches).returns.toEqualTypeOf<NftLaunchEvent | null>()
  })

  it("nft.stats carries the cap and the listed count", () => {
    expectTypeOf<NftStatsEvent["totalSupply"]>().toEqualTypeOf<string | null>()
    expectTypeOf<NftStatsEvent["maxSupply"]>().toEqualTypeOf<string | null>()
    expectTypeOf<NftStatsEvent["listedCount"]>().toEqualTypeOf<number | null>()
    expectTypeOf<NftStatsEvent["listedCapped"]>().toEqualTypeOf<boolean>()
  })

  it("a v2 launch row without markets and a swap row without tokenLiquidity still parse", () => {
    const launch = JSON.parse(
      JSON.stringify({
        v: 2,
        type: "launchpad.launch",
        chainId: 57073,
        launchpad: "inkypump",
        token: "0x01",
        launchId: "0x02",
        txHash: "0x03",
        logIndex: 0,
        blockNumber: "1",
        blockTimestamp: 1,
        hook: "0x04",
        creator: "0x05",
        name: null,
        ticker: null,
        description: null,
        imageUrl: null,
        links: { telegram: null, twitter: null, website: null },
        quoteAsset: "0x06",
        targetRaise: "1",
        totalSupply: "1",
        startsInPool: false,
        poolId: null,
        poolManager: null,
        customHook: null,
        hookModules: null,
      }),
    ) as LaunchEvent
    const swap = JSON.parse(
      JSON.stringify({
        v: 2,
        type: "launchpad.swap",
        chainId: 57073,
        launchpad: "inkypump",
        token: "0x01",
        launchId: "0x02",
        txHash: "0x03",
        logIndex: 0,
        blockNumber: "1",
        blockTimestamp: 1,
        poolId: "0x07",
        poolManager: "0x08",
        side: "buy",
        trader: "0x09",
        router: "0x0a",
        tokenAmount: "1",
        quoteAmount: "1",
        quoteAsset: "0x06",
        price: "1",
        marketCap: "1",
        athMarketCap: "1",
        quoteLiquidity: "1",
        supply: "1",
      }),
    ) as SwapEvent
    const stored: StoredEvent[] = [launch, swap]
    expect(stored).toHaveLength(2)
    expect(launch.markets ?? null).toBeNull()
    expect(swap.tokenLiquidity ?? null).toBeNull()
  })

  it("markets and tokenLiquidity are optional additions", () => {
    expectTypeOf<LaunchEvent["markets"]>().toEqualTypeOf<
      { quoteAsset: Address; poolId: Hash }[] | null | undefined
    >()
    expectTypeOf<SwapEvent["tokenLiquidity"]>().toEqualTypeOf<string | undefined>()
  })

  it("a v4 sale, listing, stats and launch row without the new fields still parse", () => {
    const base = {
      v: 2,
      chainId: 57073,
      contract: "0x01",
      source: "chain",
      txHash: "0x03",
      logIndex: 0,
      blockNumber: "1",
      blockTimestamp: 1,
    }
    const sale = JSON.parse(
      JSON.stringify({
        ...base,
        type: "nft.sale",
        tokenId: "1",
        priceWei: "1",
        currency: "ETH",
        buyer: "0x04",
        seller: "0x05",
        orderHash: "0x06",
        itemName: null,
        imageUrl: null,
        rank: null,
        maxRank: null,
        floorWei: null,
      }),
    ) as NftSaleEvent
    const listing = JSON.parse(
      JSON.stringify({
        ...base,
        type: "nft.listing",
        tokenId: "1",
        priceWei: "1",
        currency: "ETH",
        maker: "0x04",
        expiresAt: 2,
        orderHash: "0x06",
        itemName: null,
        imageUrl: null,
        floorWei: null,
        floorAt: null,
        rank: null,
        maxRank: null,
      }),
    ) as NftListingEvent
    const stats = JSON.parse(
      JSON.stringify({
        ...base,
        type: "nft.stats",
        floorWei: "1",
        floor24hAgoWei: null,
        owners: 1,
        volume24hWei: "1",
        sales24h: 1,
        totalSupply: null,
        maxSupply: null,
        listedCount: null,
        listedCapped: false,
      }),
    ) as NftStatsEvent
    const launch = JSON.parse(
      JSON.stringify({
        ...base,
        type: "nft.launch",
        launchpad: "chimera",
        campaignId: "7",
        token: "0x02",
        tokenSymbol: null,
        tokenName: null,
        creator: "0x03",
        poolId: "0x04",
      }),
    ) as NftLaunchEvent
    const events: NftEvent[] = [sale, listing, stats, launch]
    expect(events).toHaveLength(4)
    expect(sale.market ?? "opensea").toBe("opensea")
    expect(sale.via ?? null).toBeNull()
    expect(sale.toPool ?? false).toBe(false)
    expect(listing.floorMultiple ?? null).toBeNull()
    expect(stats.floorMarket ?? null).toBeNull()
    expect(launch.poolCount ?? null).toBeNull()
  })

  it("NFTX fields are optional on sales, listings, stats and launches", () => {
    expectTypeOf<NftSaleEvent["market"]>().toEqualTypeOf<"opensea" | "nftx" | undefined>()
    expectTypeOf<NftSaleEvent["via"]>().toEqualTypeOf<
      "listing" | "instant_sell" | "instant_buy" | null | undefined
    >()
    expectTypeOf<NftSaleEvent["toPool"]>().toEqualTypeOf<boolean | undefined>()
    expectTypeOf<NftListingEvent["floorMultiple"]>().toEqualTypeOf<number | null | undefined>()
    expectTypeOf<NftListingEvent["listingType"]>().toEqualTypeOf<
      "liquid" | "dutch" | null | undefined
    >()
    expectTypeOf<NftStatsEvent["floorMarket"]>().toEqualTypeOf<
      "opensea" | "nftx" | null | undefined
    >()
    expectTypeOf<NftStatsEvent["owners"]>().toEqualTypeOf<number | null>()
    expectTypeOf<NftStatsEvent["volume24hWei"]>().toEqualTypeOf<string | null>()
    expectTypeOf<NftStatsEvent["sales24h"]>().toEqualTypeOf<number | null>()
    expectTypeOf<NftCollectionEvent["launchpad"]>().toEqualTypeOf<"chimera" | "nftx" | null>()
    expectTypeOf<NftLaunchEvent["nftxFloorWei"]>().toEqualTypeOf<string | null | undefined>()
  })

  it("an nft.auction row parses with graduated and cleared null", () => {
    const row = JSON.parse(
      JSON.stringify({
        v: 2,
        type: "nft.auction",
        chainId: 57073,
        contract: "0x01",
        source: "chain",
        txHash: "0x03",
        logIndex: 0,
        blockNumber: "1",
        blockTimestamp: 1,
        phase: "created",
        auction: "0x02",
        token: "0x04",
        currency: "ETH",
        startBlock: "10",
        endBlock: "20",
        claimBlock: "30",
        startsAt: 10,
        endsAt: 20,
        claimsAt: 30,
        supply: "1100",
        minBidWei: "99999999999999",
        clearingPriceWei: "99999999999999",
        raisedWei: "0",
        requiredRaiseWei: "0",
        bidders: 0,
        graduated: null,
        cleared: null,
        nftxSlug: null,
      }),
    ) as NftAuctionEvent
    const events: NftEvent[] = [row]
    expect(events[0]?.type).toBe("nft.auction")
    expect(row.graduated).toBeNull()
    expect(row.cleared).toBeNull()
    expectTypeOf<NftAuctionEvent["phase"]>().toEqualTypeOf<"created" | "live" | "price" | "ended">()
    expectTypeOf<NftAuctionEvent["currency"]>().toEqualTypeOf<"ETH" | Address>()
    expectTypeOf<NftAuctionEvent["graduated"]>().toEqualTypeOf<boolean | null>()
    expectTypeOf<NftAuctionEvent["cleared"]>().toEqualTypeOf<string | null>()
    expectTypeOf<NftAuctionEvent["nftxSlug"]>().toEqualTypeOf<string | null>()
    expectTypeOf<NftAuctionEvent["bidders"]>().toEqualTypeOf<number>()
    expectTypeOf<NftAuctionEvent>().toExtend<NftEvent>()
    const onlyAuctions = (x: IndexerEvent) => (x.type === "nft.auction" ? x : null)
    expectTypeOf(onlyAuctions).returns.toEqualTypeOf<NftAuctionEvent | null>()
  })
})
