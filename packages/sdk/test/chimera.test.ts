import { type Address, type Hash, type Hex, toEventSelector } from "viem"
import { describe, expect, it } from "vitest"
import {
  CALAMARI_POOL_MANAGER,
  CHIMERA_HOOK,
  type ChainLog,
  chimeraLaunchEvent,
  chimeraLaunchId,
  chimeraLaunchPool,
  decodeChimeraCampaign,
  decodePoolLaunchLog,
  INITIALIZE_TOPIC,
  MODIFY_LIQUIDITY_TOPIC,
  readChimeraSupplies,
  type StateReader,
  SWAP_TOPIC,
  TSUNAMI_TOPICS,
  UNISWAP_V4_POOL_MANAGER,
  ZERO_ADDRESS,
} from "../src/index"
import { loadChimeraFixture } from "./fixtures"

const WIRED = "0xc7d264d906b488ef6660005af5450c979f58006c"
const WETH = "0x4200000000000000000000000000000000000006"
const HOOK = "0x2eebd90bf253a27961624762f73eee1409c52dcc"
const WIRED_POOL = "0x63a8a790907aa6e9e956c843a671f4221fe9c39ad383bd5690909ddfe0094bce"

const wiredLaunch = () => loadChimeraFixture("chimera-wired-launch")
const poolLog = (topic: Hex) =>
  wiredLaunch().logs.find((l) => l.topics[0] === topic && l.address === UNISWAP_V4_POOL_MANAGER)!

describe("pool launch logs", () => {
  it("decodes WIRED's Initialize: WETH and the token, fee 0, tick spacing 60, ChimeraHook404, tick 62160", () => {
    expect(decodePoolLaunchLog(poolLog(INITIALIZE_TOPIC))).toEqual({
      kind: "initialize",
      poolId: WIRED_POOL,
      currency0: WETH,
      currency1: WIRED,
      fee: 0,
      tickSpacing: 60,
      hooks: HOOK,
      sqrtPriceX96: 1772553485761298407317083057277n,
      tick: 62160,
    })
  })

  it("decodes WIRED's ModifyLiquidity: ticks -887220 and 62160, delta 44652494261833910468, sender the seeder", () => {
    expect(decodePoolLaunchLog(poolLog(MODIFY_LIQUIDITY_TOPIC))).toEqual({
      kind: "modifyLiquidity",
      poolId: WIRED_POOL,
      sender: "0x5aafc20507b90a293664ac71bcfdb53605d9cbbe",
      tickLower: -887220,
      tickUpper: 62160,
      liquidityDelta: 44652494261833910468n,
    })
  })

  it("INITIALIZE_TOPIC and MODIFY_LIQUIDITY_TOPIC match their signatures, and INITIALIZE_TOPIC equals TSUNAMI_TOPICS.initialize", () => {
    expect(INITIALIZE_TOPIC).toBe(
      toEventSelector(
        "Initialize(bytes32 indexed id, address indexed currency0, address indexed currency1, uint24 fee, int24 tickSpacing, address hooks, uint160 sqrtPriceX96, int24 tick)",
      ),
    )
    expect(MODIFY_LIQUIDITY_TOPIC).toBe(
      toEventSelector(
        "ModifyLiquidity(bytes32 indexed id, address indexed sender, int24 tickLower, int24 tickUpper, int256 liquidityDelta, bytes32 salt)",
      ),
    )
    expect(INITIALIZE_TOPIC).toBe(TSUNAMI_TOPICS.initialize)
  })

  it("a ModifyLiquidity with truncated data, and a Swap log, decode to null", () => {
    const m = poolLog(MODIFY_LIQUIDITY_TOPIC)
    expect(decodePoolLaunchLog({ topics: m.topics, data: "0x1234" })).toBeNull()
    const i = poolLog(INITIALIZE_TOPIC)
    expect(decodePoolLaunchLog({ topics: i.topics, data: "0x" })).toBeNull()
    const swap = loadChimeraFixture("chimera-wired-buy").logs.find(
      (l) => l.topics[0] === SWAP_TOPIC,
    )!
    expect(decodePoolLaunchLog(swap)).toBeNull()
  })
})

const campaignOf = (name: "chimera-wired-launch" | "chimera-gm-launch") => {
  const f = loadChimeraFixture(name)
  const log = f.logs.find((l) => decodeChimeraCampaign(l))!
  const c = decodeChimeraCampaign(log)!
  return { f, log, c, key: { txHash: f.txHash, poolId: c.poolId, token: c.token } }
}

describe("a Chimera campaign's launch pool", () => {
  it("WIRED's launch pool: WETH quote, token as currency1, ticks -887220 and 62160, ChimeraHook404", () => {
    const { f, key } = campaignOf("chimera-wired-launch")
    expect(chimeraLaunchPool(key, f.logs)).toEqual({
      pool: {
        quoteAsset: WETH,
        tokenIsCurrency0: false,
        hook: HOOK,
        poolManager: UNISWAP_V4_POOL_MANAGER,
        tickLower: -887220,
        tickUpper: 62160,
      },
    })
  })

  it("GM+'s launch pool has the token as currency0 and ticks -203520 and 887220", () => {
    const { f, key } = campaignOf("chimera-gm-launch")
    expect(chimeraLaunchPool(key, f.logs)).toEqual({
      pool: {
        quoteAsset: WETH,
        tokenIsCurrency0: true,
        hook: HOOK,
        poolManager: UNISWAP_V4_POOL_MANAGER,
        tickLower: -203520,
        tickUpper: 887220,
      },
    })
  })

  it("logs from another transaction, another pool or another emitter are ignored", () => {
    const { f, key } = campaignOf("chimera-wired-launch")
    const change = (patch: Partial<ChainLog>) =>
      f.logs.map((l) => (l.address === UNISWAP_V4_POOL_MANAGER ? { ...l, ...patch } : l))
    const other = "0x1111111111111111111111111111111111111111" as Address
    expect(
      chimeraLaunchPool(key, change({ transactionHash: `0x${"22".repeat(32)}` as Hash })),
    ).toEqual({
      skip: "no-initialize",
    })
    expect(chimeraLaunchPool(key, change({ address: other }))).toEqual({ skip: "no-initialize" })
    expect(chimeraLaunchPool({ ...key, poolId: `0x${"33".repeat(32)}` as Hash }, f.logs)).toEqual({
      skip: "no-initialize",
    })
  })

  it("a pool with another hook, quoted in native ETH in Calamari's PoolManager, is the launch pool", () => {
    const f = loadChimeraFixture("chimera-eth-launch")
    const c = decodeChimeraCampaign(f.logs.find((l) => decodeChimeraCampaign(l))!)!
    expect(
      chimeraLaunchPool({ txHash: f.txHash, poolId: c.poolId, token: c.token }, f.logs),
    ).toEqual({
      pool: {
        quoteAsset: ZERO_ADDRESS,
        tokenIsCurrency0: false,
        hook: "0x680af79c5efc04bbe170add64242a70f36ebaddc",
        poolManager: CALAMARI_POOL_MANAGER,
        tickLower: expect.any(Number),
        tickUpper: 69060,
      },
    })
  })

  it("a pool id initialized in both PoolManagers gives two-managers (synthetic)", () => {
    const { f, key } = campaignOf("chimera-wired-launch")
    const init = poolLog(INITIALIZE_TOPIC)
    const twin = { ...init, address: CALAMARI_POOL_MANAGER, logIndex: 999 }
    expect(chimeraLaunchPool(key, [...f.logs, twin])).toEqual({ skip: "two-managers" })
  })

  it("liquidity from the other PoolManager is not the launch range (synthetic)", () => {
    const { f, key } = campaignOf("chimera-wired-launch")
    const mod = poolLog(MODIFY_LIQUIDITY_TOPIC)
    const logs = f.logs.map((l) =>
      l.logIndex === mod.logIndex ? { ...l, address: CALAMARI_POOL_MANAGER } : l,
    )
    expect(chimeraLaunchPool(key, logs)).toEqual({ skip: "no-liquidity" })
  })

  it("no Initialize gives no-initialize", () => {
    const { f, key } = campaignOf("chimera-wired-launch")
    const logs = f.logs.filter((l) => l.topics[0] !== INITIALIZE_TOPIC)
    expect(chimeraLaunchPool(key, logs)).toEqual({ skip: "no-initialize" })
  })

  it("currencies without the token give currencies (synthetic)", () => {
    const { f, key } = campaignOf("chimera-wired-launch")
    expect(
      chimeraLaunchPool({ ...key, token: "0x2222222222222222222222222222222222222222" }, f.logs),
    ).toEqual({ skip: "currencies" })
  })

  it("a ModifyLiquidity with a negative delta is not the launch range (synthetic)", () => {
    const { f, key } = campaignOf("chimera-wired-launch")
    const mod = poolLog(MODIFY_LIQUIDITY_TOPIC)
    const decoded = decodePoolLaunchLog(mod)!
    if (decoded.kind !== "modifyLiquidity") throw new Error("unreachable")
    // The int256 delta is the third data word: -delta in two's complement.
    const words = mod.data.slice(2).match(/.{64}/g)!
    words[2] = (-decoded.liquidityDelta + (1n << 256n)).toString(16).padStart(64, "0")
    const negative = { ...mod, data: `0x${words.join("")}` as Hex }
    const logs = f.logs.map((l) => (l.logIndex === mod.logIndex ? negative : l))
    expect(chimeraLaunchPool(key, logs)).toEqual({ skip: "no-liquidity" })
  })
})

describe("a Chimera launch event", () => {
  it("WIRED's launch event equals the recorded launch", () => {
    const { log, c, f } = campaignOf("chimera-wired-launch")
    const event = chimeraLaunchEvent(
      c,
      {
        quoteAsset: WETH,
        hook: HOOK,
        poolManager: UNISWAP_V4_POOL_MANAGER,
        supply: 999000000000000000000n,
        name: "WIRED",
        ticker: "WIRED",
      },
      {
        txHash: f.txHash,
        logIndex: log.logIndex,
        blockNumber: f.blockNumber,
        blockTimestamp: f.timestamp,
      },
    )
    expect(event).toEqual({
      v: 2,
      chainId: 57073,
      type: "launchpad.launch",
      launchpad: "chimera",
      token: WIRED,
      launchId: "0x000000000000000000000000c7d264d906b488ef6660005af5450c979f58006c",
      txHash: "0xff4b03071a938444cfbffdc4271ac00393990272fd6f1eabc349ae0ac13b36e9",
      logIndex: 27,
      blockNumber: "58346281",
      blockTimestamp: 1791844692,
      hook: HOOK,
      creator: "0xa9b425e86652fef1300bf6767f8291cd3b11d39b",
      name: "WIRED",
      ticker: "WIRED",
      description: null,
      imageUrl: null,
      links: { telegram: null, twitter: null, website: null },
      quoteAsset: WETH,
      targetRaise: null,
      totalSupply: "999000000000000000000",
      startsInPool: true,
      poolId: WIRED_POOL,
      poolManager: UNISWAP_V4_POOL_MANAGER,
      customHook: false,
      hookModules: null,
    })
    expect("markets" in event).toBe(false)
    expect(chimeraLaunchId(WIRED)).toBe(event.launchId)
    expect(CHIMERA_HOOK).toBe(HOOK)
  })

  it("a 300-character name with a NUL is cleaned and cut to 100 (synthetic)", () => {
    const { log, c, f } = campaignOf("chimera-wired-launch")
    const event = chimeraLaunchEvent(
      c,
      {
        quoteAsset: WETH,
        hook: HOOK,
        poolManager: UNISWAP_V4_POOL_MANAGER,
        supply: 1n,
        name: `A\u0000${"b".repeat(298)}`,
        ticker: "T".repeat(40),
      },
      { txHash: f.txHash, logIndex: log.logIndex, blockNumber: f.blockNumber, blockTimestamp: 1 },
    )
    expect(event.name).not.toContain("\u0000")
    expect(event.name!.length).toBe(100)
    expect(event.ticker!.length).toBe(32)
  })
})

/** A multicall that answers each call from a table keyed by address and function. */
function fakeReader(
  table: Record<string, Record<string, bigint | null>>,
  calls: unknown[][] = [],
): StateReader {
  return {
    multicall: async (args: { contracts: { address: string; functionName: string }[] }) => {
      calls.push(args.contracts)
      return args.contracts.map((c) => {
        const v = table[c.address]?.[c.functionName]
        return v == null
          ? { status: "failure", error: new Error("reverted") }
          : { status: "success", result: v }
      })
    },
  } as unknown as StateReader
}

describe("Chimera's constant supply", () => {
  const wiredCollection = "0x7c701c0148e0e965065aa05e008ac9341e6efc6c"
  it("the constant supply adds permanentSupply times unit", async () => {
    const e18 = 10n ** 18n
    const e24 = 10n ** 24n
    const read = async (
      token: Address,
      collection: Address,
      total: bigint,
      unit: bigint,
      permanent: bigint,
    ) =>
      (
        await readChimeraSupplies(
          fakeReader({
            [token]: { totalSupply: total, unit },
            [collection]: { permanentSupply: permanent },
          }),
          [{ token, collection }],
          1n,
        )
      )[0]
    // Recorded tokens: WIRED with and without a permanent supply, BLOOP with one and IM without.
    expect(await read(WIRED, wiredCollection, 164n * e18, e18, 835n)).toBe(999n * e18)
    expect(await read(WIRED, wiredCollection, 999n * e18, e18, 0n)).toBe(999n * e18)
    expect(
      await read(
        "0xbff795017ea6f7fbb2cc30cba4a22d123901ef79",
        "0xe1b5b19214d27999fea3082e6a3d00a1d39fcac1",
        525n * e24,
        e24,
        475n,
      ),
    ).toBe(1000n * e24)
    expect(
      await read(
        "0x19bb33e16f9b01524dcbc30557bc13f2c0309505",
        "0xef8ded5538d74be8e012b0aafc42e02ecf26ca72",
        200n * e24,
        e24,
        0n,
      ),
    ).toBe(200n * e24)
  })

  it("the recorded launch reads give each campaign's supply", async () => {
    for (const name of ["chimera-wired-launch", "chimera-gm-launch"] as const) {
      const f = loadChimeraFixture(name)
      const s = f.supplies[0]!
      const [got] = await readChimeraSupplies(
        fakeReader({
          [s.token]: { totalSupply: s.totalSupply, unit: s.unit },
          [s.collection]: { permanentSupply: s.permanentSupply },
        }),
        [{ token: s.token, collection: s.collection }],
        f.blockNumber,
      )
      expect(got).toBe(s.totalSupply + s.permanentSupply * s.unit)
    }
  })

  it("a reverted call gives null for that token only", async () => {
    const reader = fakeReader({
      [WIRED]: { totalSupply: 5n, unit: 1n },
      [wiredCollection]: { permanentSupply: 2n },
      "0x2222222222222222222222222222222222222222": { totalSupply: 5n, unit: 1n },
    })
    expect(
      await readChimeraSupplies(
        reader,
        [
          { token: WIRED, collection: wiredCollection },
          {
            token: "0x2222222222222222222222222222222222222222",
            collection: "0x3333333333333333333333333333333333333333",
          },
        ],
        1n,
      ),
    ).toEqual([7n, null])
  })

  it("the reads for several tokens are one multicall", async () => {
    const calls: unknown[][] = []
    await readChimeraSupplies(
      fakeReader({}, calls),
      [
        { token: WIRED, collection: wiredCollection },
        { token: WIRED, collection: wiredCollection },
      ],
      1n,
    )
    expect(calls).toHaveLength(1)
    expect(calls[0]).toHaveLength(6)
    expect(await readChimeraSupplies(fakeReader({}, calls), [], 1n)).toEqual([])
    expect(calls).toHaveLength(1)
  })
})
