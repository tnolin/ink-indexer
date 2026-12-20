import { readFileSync } from "node:fs"
import { join } from "node:path"
import { type Address, type Hash, pad, toEventSelector } from "viem"
import { describe, expect, it } from "vitest"
import {
  CALAMARI_POOL_MANAGER,
  type ChainLog,
  decodePoolLaunchLog,
  decodeSentrylauncherLog,
  INITIALIZE_TOPIC,
  launchPool,
  parseSentrylauncherToken,
  SENTRYLAUNCHER_DIRECT,
  SENTRYLAUNCHER_LOG_TOPICS,
  SENTRYLAUNCHER_POOL_MANAGERS,
  SENTRYLAUNCHER_TOPICS,
  SENTRYLAUNCHER_V4_FACTORY,
  SENTRYLAUNCHER_V5_FACTORY,
  sentrylauncherFeeBps,
  sentrylauncherLaunchEvent,
  UNISWAP_V4_POOL_MANAGER,
  ZERO_ADDRESS,
} from "../src/index"
import { loadSentrylauncherFixture, type SentrylauncherFixture } from "./fixtures"

const WETH: Address = "0x4200000000000000000000000000000000000006"
const ETH: Address = "0x0000000000000000000000000000000000000000"
const WSPYX: Address = "0xe7e553cd128f0011777323a0b44a7b96ea1cb540"

const LAUNCHES = [
  "bloob",
  "mcq",
  "bean",
  "roth",
  "hook-launch",
  "pair-wnvdax",
  "pair-wtslax",
  "pair-wspcxx",
  "pair-wmstrx",
  "pair-waaplx",
  "pair-wpltrx",
  "pair-wnflxx",
]

const launchLogOf = (f: SentrylauncherFixture) => {
  const log = f.logs.find(
    (l) => l.address in SENTRYLAUNCHER_POOL_MANAGERS && l.topics.length === 4,
  )!
  const d = decodeSentrylauncherLog(log)
  if (d?.kind !== "launched") throw new Error("fixture")
  return { log, d, poolManager: SENTRYLAUNCHER_POOL_MANAGERS[log.address]! }
}

const initOf = (logs: ChainLog[], poolId: Hash) => {
  const d = logs
    .flatMap((l) => decodePoolLaunchLog(l) ?? [])
    .find((x) => x.kind === "initialize" && x.poolId === poolId)
  if (d?.kind !== "initialize") throw new Error("fixture")
  return d
}

describe("Sentry constants", () => {
  it("each topic is its event's selector", () => {
    const sig = {
      tokenDeployed: "TokenDeployed(address,string,string,address,bytes32)",
      launched: "Launched(address,address,address,bytes32)",
      baseTokenAdded: "BaseTokenAdded(address,address)",
      stockBaseTokenAdded: "StockBaseTokenAdded(address,address,address)",
      baseTokenRemoved: "BaseTokenRemoved(address)",
      upgraded: "Upgraded(address)",
    } as const
    for (const [name, signature] of Object.entries(sig))
      expect(SENTRYLAUNCHER_TOPICS[name as keyof typeof sig], name).toBe(toEventSelector(signature))
  })

  it("the V5 factory's setup transaction emits Upgraded and the pair setup", () => {
    const logs = loadSentrylauncherFixture("v5-setup").logs
    const decoded = logs.map((l) => decodeSentrylauncherLog(l))
    expect(decoded[0]).toEqual({
      kind: "upgraded",
      implementation: "0x17d103408c4be0aa9656ff8a1ad774e9ed05aa47",
    })
    expect(decoded[1]).toEqual({ kind: "pairChange", change: "set", pair: ETH })
    expect(logs[1]!.topics[0]).toBe(SENTRYLAUNCHER_TOPICS.v5PairSet)
  })

  it("lists IKA's and QWIRE's pools as made without a factory", () => {
    expect(SENTRYLAUNCHER_DIRECT).toEqual(
      ["ika", "qwire"].map((name) => {
        const f = loadSentrylauncherFixture(name)
        const init = f.logs.find((l) => l.topics[0] === INITIALIZE_TOPIC)!
        return { token: f.tokens[0]!.token, poolId: init.topics[1], block: f.blockNumber }
      }),
    )
  })

  it("each factory has its own PoolManager, and every topic is read", () => {
    expect(SENTRYLAUNCHER_POOL_MANAGERS).toEqual({
      [SENTRYLAUNCHER_V4_FACTORY]: UNISWAP_V4_POOL_MANAGER,
      [SENTRYLAUNCHER_V5_FACTORY]: CALAMARI_POOL_MANAGER,
    })
    expect(SENTRYLAUNCHER_LOG_TOPICS).toEqual(Object.values(SENTRYLAUNCHER_TOPICS))
  })
})

describe("decodeSentrylauncherLog", () => {
  it.each(LAUNCHES)("%s: token, creator and pool id", (name) => {
    const f = loadSentrylauncherFixture(name)
    const { log, d, poolManager } = launchLogOf(f)
    const init = initOf(f.logs, d.poolId)
    expect(d.token).toBe(f.tokens[0]!.token)
    expect(d.creator).toBe(f.sender)
    expect([init.currency0, init.currency1]).toContain(d.token)
    expect(poolManager).toBe(f.logs.find((l) => l.topics[0] === INITIALIZE_TOPIC)!.address)
    if (log.address === SENTRYLAUNCHER_V4_FACTORY) expect(d.pair).toBeNull()
  })

  it("BLOOB's Launched names the quote of its Initialize", () => {
    const f = loadSentrylauncherFixture("bloob")
    const { d } = launchLogOf(f)
    expect(d.pair).toBe(initOf(f.logs, d.poolId).currency0)
  })

  it("pair changes on the V4 factory", () => {
    const pair = pad(WSPYX, { size: 32 })
    const of = (topic: Hash) => decodeSentrylauncherLog({ topics: [topic, pair, pair], data: "0x" })
    expect(of(SENTRYLAUNCHER_TOPICS.baseTokenAdded)).toEqual({
      kind: "pairChange",
      change: "added",
      pair: WSPYX,
    })
    expect(
      decodeSentrylauncherLog({
        topics: [SENTRYLAUNCHER_TOPICS.stockBaseTokenAdded, pair, pair, pair],
        data: "0x",
      }),
    ).toEqual({ kind: "pairChange", change: "added", pair: WSPYX })
    expect(
      decodeSentrylauncherLog({
        topics: [SENTRYLAUNCHER_TOPICS.baseTokenRemoved, pair],
        data: "0x",
      }),
    ).toEqual({ kind: "pairChange", change: "removed", pair: WSPYX })
  })

  it("truncated data and unknown topics give null", () => {
    for (const name of ["roth", "bloob"]) {
      const { log } = launchLogOf(loadSentrylauncherFixture(name))
      expect(decodeSentrylauncherLog({ topics: log.topics.slice(0, 2), data: "0x" })).toBeNull()
      expect(
        decodeSentrylauncherLog({ topics: log.topics, data: log.data.slice(0, 40) as Hash }),
      ).toBeNull()
    }
    expect(decodeSentrylauncherLog({ topics: [INITIALIZE_TOPIC], data: "0x" })).toBeNull()
    expect(decodeSentrylauncherLog({ topics: [], data: "0x" })).toBeNull()
  })
})

describe("launchPool", () => {
  const at = (name: string) => {
    const f = loadSentrylauncherFixture(name)
    const { d, poolManager } = launchLogOf(f)
    return { f, d, poolManager, txHash: f.txHash }
  }

  it.each([
    ["bloob", ETH, "0x09d861da2b4ae48910c1934b2d722428118965cc", -887220, 194700],
    ["mcq", WETH, "0x18d155d3a8d65ab32793926392a11671c78038cc", 0, 213600],
    ["bean", WETH, "0x68ad7d7e2905656b7d89e56a43a6872f8487b0cc", 0, 213600],
    ["roth", WSPYX, "0x18195c33d8150b2e7f5166fc79e29a6c2b1fb0cc", -195600, 0],
    [
      "pair-wnvdax",
      "0xa8ddb5cd96b5222afe198316e9a57caa642850d5",
      "0x18195c33d8150b2e7f5166fc79e29a6c2b1fb0cc",
      -168600,
      0,
    ],
  ] as const)("%s: quote, hook and ticks", (name, quoteAsset, hook, tickLower, tickUpper) => {
    const { f, d, poolManager, txHash } = at(name)
    expect(launchPool({ poolManager, poolId: d.poolId, token: d.token, txHash }, f.logs)).toEqual({
      sqrtPriceX96: expect.any(BigInt),
      pool: { quoteAsset, tokenIsCurrency0: d.token < quoteAsset, hook, tickLower, tickUpper },
    })
  })

  it("QWIRE's liquidity comes in a second transaction of the block", () => {
    const init = loadSentrylauncherFixture("qwire")
    const liquidity = loadSentrylauncherFixture("qwire-liquidity")
    const { token, poolId } = SENTRYLAUNCHER_DIRECT[1]!
    const logs = [...init.logs, ...liquidity.logs]
    const pool = { poolManager: UNISWAP_V4_POOL_MANAGER, poolId, token }
    expect(launchPool(pool, logs)).toEqual({
      sqrtPriceX96: 37124200607452379828903039757164n,
      pool: {
        quoteAsset: WETH,
        tokenIsCurrency0: false,
        hook: "0x2a2b25be7ac490a9468be03a9a300fd4a9328fcc",
        tickLower: -15180,
        tickUpper: 123000,
      },
    })
    expect(launchPool({ ...pool, txHash: init.txHash }, logs)).toEqual({ skip: "no-liquidity" })
  })

  it("logs from the other PoolManager give no-initialize", () => {
    const { f, d, txHash } = at("bloob")
    expect(
      launchPool(
        { poolManager: UNISWAP_V4_POOL_MANAGER, poolId: d.poolId, token: d.token, txHash },
        f.logs,
      ),
    ).toEqual({ skip: "no-initialize" })
  })

  it("a pool without the token is skipped", () => {
    const { f, d, poolManager } = at("roth")
    expect(launchPool({ poolManager, poolId: d.poolId, token: WETH }, f.logs)).toEqual({
      skip: "currencies",
    })
  })
})

describe("sentrylauncherLaunchEvent", () => {
  it("is a launch that starts in its pool", () => {
    const f = loadSentrylauncherFixture("roth")
    const { log, d, poolManager } = launchLogOf(f)
    const r = launchPool({ poolManager, poolId: d.poolId, token: d.token }, f.logs)
    if (!("pool" in r)) throw new Error("fixture")
    const t = f.tokens[0]!
    const event = sentrylauncherLaunchEvent(
      { ...d, poolManager },
      {
        pool: r.pool,
        sqrtPriceX96: r.sqrtPriceX96,
        supply: t.totalSupply,
        name: t.name,
        ticker: t.symbol,
        feeBps: null,
        metadata: null,
      },
      { txHash: f.txHash, logIndex: log.logIndex, blockNumber: f.blockNumber, blockTimestamp: 7 },
    )
    expect(event).toEqual({
      type: "launchpad.launch",
      v: 2,
      chainId: 57073,
      launchpad: "sentrylauncher",
      token: d.token,
      launchId: pad(d.token, { size: 32 }),
      txHash: f.txHash,
      logIndex: log.logIndex,
      blockNumber: f.blockNumber.toString(),
      blockTimestamp: 7,
      hook: r.pool.hook,
      creator: f.sender,
      name: "Redacted Online Trading Habits",
      ticker: "ROTH",
      description: null,
      imageUrl: null,
      links: { telegram: null, twitter: null, website: null },
      quoteAsset: WSPYX,
      targetRaise: null,
      totalSupply: "1000000000000000000000000000",
      startsInPool: true,
      poolId: d.poolId,
      poolManager,
      customHook: false,
      hookModules: null,
      feeBps: null,
      startMarketCap: expect.any(String),
    })
  })
})

describe("parseSentrylauncherToken", () => {
  const recorded = JSON.parse(
    readFileSync(join(import.meta.dirname, "fixtures/sentrylauncher-api-tokens.json"), "utf8"),
  ).data.tokens[0]
  const IKA = "0x9fa192f485c2edbff420e068854b4d476d454fc7"
  const none = { telegram: null, twitter: null, website: null }
  const parse = (over: object) => parseSentrylauncherToken({ ...recorded, ...over })!.fields

  it("reads IKA's logo and links", () => {
    expect(parseSentrylauncherToken(recorded)).toEqual({
      address: IKA,
      fields: {
        description: null,
        imageUrl: recorded.logoUrl,
        links: {
          telegram: "https://t.me/kaijinika",
          twitter: "https://x.com/KaijinIka",
          website: "https://kaijinika.ink",
        },
      },
    })
  })

  it("makes full links of handles and links without a scheme", () => {
    for (const twitter of ["x.com/name", "@name"])
      expect(parse({ socials: { twitter } }).links.twitter).toBe("https://x.com/name")
    expect(parse({ socials: { telegram: "t.me/name" } }).links.telegram).toBe("https://t.me/name")
    expect(parse({ socials: { website: "@name" } }).links.website).toBeNull()
    expect(parse({ socials: { website: "soon" } }).links.website).toBeNull()
  })

  it("drops images and links that are not safe https", () => {
    const bidi = String.fromCharCode(0x202e)
    const nul = String.fromCharCode(0)
    for (const logoUrl of [
      "http://a.example/x.png",
      "javascript:alert(1)",
      `https://a.example/${bidi}gnp.exe`,
      `https://a.example/${nul}`,
      `https://a.example/${"a".repeat(5_000)}`,
      "https://user@a.example/x.png",
      7,
    ])
      expect(parse({ logoUrl }).imageUrl, String(logoUrl).slice(0, 60)).toBeNull()
    for (const website of [
      "http://a.example",
      "javascript:alert(1)",
      " java\tscript:alert(1)",
      `https://a.example/${bidi}`,
      `a.example/${nul}`,
      `a.example/${"a".repeat(5_000)}`,
      "https://user@a.example",
      "a example.com",
      {},
    ])
      expect(parse({ socials: { website } }).links.website, String(website).slice(0, 60)).toBeNull()
    expect(parse({ socials: "none" }).links).toEqual(none)
  })

  it("gives null for anything that is not a token object", () => {
    for (const v of [null, 7, "x", [], {}, { address: "0x12" }])
      expect(parseSentrylauncherToken(v)).toBeNull()
  })
})

describe("sentrylauncherFeeBps", () => {
  const share = (bps: bigint) => ({ recipient: ZERO_ADDRESS, bps, extra: 0n })

  it.each([
    ["rekt", 1_000],
    ["nicholas", 100],
  ])("sums the recorded schedule of %s", (name, total) => {
    const [token] = loadSentrylauncherFixture(name).tokens
    expect(sentrylauncherFeeBps(token!.schedule)).toBe(total)
  })

  it("is null for a failed or empty answer and above 10,000 (synthetic)", () => {
    expect(sentrylauncherFeeBps(undefined)).toBeNull()
    expect(sentrylauncherFeeBps([])).toBeNull()
    expect(sentrylauncherFeeBps([share(9_000n), share(1_001n)])).toBeNull()
    expect(sentrylauncherFeeBps([share(9_000n), share(1_000n)])).toBe(10_000)
  })
})
