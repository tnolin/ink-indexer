import type { Sql } from "@ink-indexer/db"
import { resetDb, workerDatabaseUrl } from "@ink-indexer/db/testing"
import type { LaunchDetailsEvent, LaunchEvent, SwapEvent } from "@ink-indexer/events"
import {
  CALAMARI_POOL_MANAGER,
  type ChainLog,
  decodeSwap,
  INITIALIZE_TOPIC,
  poolMarketCap,
  SENTRYLAUNCHER_DIRECT,
  SENTRYLAUNCHER_TOPICS,
  SENTRYLAUNCHER_V4_FACTORY,
  SENTRYLAUNCHER_V5_FACTORY,
  UNISWAP_V4_POOL_MANAGER,
  ZERO_ADDRESS,
} from "@ink-indexer/sdk"
import { type Address, type Hash, type Hex, pad } from "viem"
import { describe, expect, it } from "vitest"
import { swapLog } from "../../../packages/sdk/test/builders"
import { loadSentrylauncherFixture } from "../../../packages/sdk/test/fixtures"
import type { Logger } from "../src/log"
import { inkypumpSource } from "../src/sources/inkypump/index"
import { PoolRegistry } from "../src/sources/pools"
import { createSentryDetails } from "../src/sources/sentrylauncher/details"
import { sentrylauncherSource } from "../src/sources/sentrylauncher/index"
import { v4Source } from "../src/sources/v4/index"
import { createStore } from "../src/store"
import { startSourceServices } from "../src/wiring"
import { FakeChain } from "./fake-chain"

const WETH: Address = "0x4200000000000000000000000000000000000006"
const [IKA, QWIRE] = SENTRYLAUNCHER_DIRECT
const SKIPPED = "a Sentry launch was skipped"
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
const LOGO = "https://img.example/logo.png"

/** The API knows every token it is asked for. */
const knownByApi = (async (url: string) => {
  const asked = new URL(url).searchParams.get("addresses")!.split(",")
  return Response.json({
    data: { tokens: asked.map((address) => ({ address, logoUrl: LOGO, socials: {} })) },
  })
}) as unknown as typeof fetch

async function setup(opts: { live?: boolean; fetch?: typeof fetch } = {}) {
  const live = opts.live ?? false
  const sql: Sql = await resetDb(workerDatabaseUrl())
  const warnings: { msg: string; fields?: Record<string, unknown> }[] = []
  const reports: { message: string; context?: Record<string, unknown> }[] = []
  const logger: Logger = (level, msg, fields) => {
    if (level === "warn") warnings.push({ msg, fields })
  }
  const report = {
    error: (message: string, context?: Record<string, unknown>) =>
      void reports.push({ message, context }),
  }
  const chain = new FakeChain(64_000_000n)
  const pools = new PoolRegistry()
  const source = sentrylauncherSource({
    sql,
    chain,
    logger,
    report,
    pools,
    fetch: opts.fetch ?? knownByApi,
    sleep: async () => {},
  })
  const inkypump = inkypumpSource({ sql, chain, logger, pools })
  const v4 = v4Source({ sql, chain, logger, pools })
  const store = createStore(sql)
  const reload = async () => {
    await inkypump.reload()
    await source.reload()
    await v4.reload()
  }
  await reload()

  /** Answers for a transaction: its sender, its block and its tokens' reads. */
  const reads = (txHash: Hash, blockNumber: bigint, sender: Address) => {
    const at = chain.senders.get(blockNumber) ?? {
      hash: chain.hashOf(blockNumber),
      senders: new Map<Hash, Address>(),
    }
    at.senders.set(txHash, sender)
    chain.senders.set(blockNumber, { ...at, hash: chain.hashOf(blockNumber) })
  }
  /** A recorded transaction, its logs passed through `edit`. */
  const seed = (name: string, edit: (l: ChainLog) => ChainLog | null = (l) => l) => {
    const f = loadSentrylauncherFixture(name)
    for (const l of f.logs) {
      const edited = edit({ ...l })
      if (edited) chain.add(edited)
    }
    reads(f.txHash, f.blockNumber, f.sender)
    for (const t of f.tokens) {
      chain.supplies.set(t.token, t.totalSupply)
      chain.erc20Names.set(t.token, { name: t.name, symbol: t.symbol })
      if (t.schedule) chain.feeSchedules.set(t.token, t.schedule)
    }
    return f
  }
  /** One span as `main.ts` runs it: filters first, then the source, then the `v4` source. */
  const span = async (from: bigint, to: bigint) => {
    const launchFilters = source.filters()
    const swapFilters = v4.filters()
    const logsFor = (filters: typeof swapFilters) =>
      filters.map((f) => (f ? chain.logsIn(from, to, f) : []))
    const launches = await source.process(logsFor(launchFilters), { toBlock: to, live })
    const swaps = await v4.process(logsFor(swapFilters), { toBlock: to, live })
    await store.writeBatch(
      [launches, swaps],
      [(tx) => source.write(tx, launches), (tx) => v4.write(tx, swaps)],
      { cursor: { block: to, hash: chain.hashOf(to) }, head: to },
    )
    return { launches, swaps }
  }
  const rollback = async (fork: bigint) => {
    const base = await inkypump.prepareRollback(fork)
    const prepared = await source.prepareRollback(fork)
    const dead = await v4.prepareRollback(fork)
    await store.rollback(fork, chain.hashOf(fork), [
      (tx) => inkypump.rollback(tx, fork, base),
      (tx) => source.rollback(tx, fork, prepared),
      (tx) => v4.rollback(tx, fork, dead),
    ])
    await reload()
  }
  const events = async <T>(type: string) =>
    (
      await sql`select payload from indexer.events where type = ${type} order by block, log_index`
    ).map((r) => r.payload as T)
  return {
    sql,
    chain,
    pools,
    source,
    span,
    seed,
    reads,
    reload,
    rollback,
    events,
    warnings,
    reports,
  }
}

/** The launch block of a fixture, as one span. */
async function launch(name: string, opts: Parameters<typeof setup>[0] = {}) {
  const t = await setup(opts)
  const f = t.seed(name)
  await t.span(f.blockNumber, f.blockNumber)
  return { ...t, f }
}

const rows = (sql: Sql) =>
  Promise.all([
    sql`select address, launchpad, hook, quote_asset, total_supply::text, phase, creator, name, ticker, target_raise from indexer.tokens`,
    sql`select pool_id, pool_manager, token, launchpad, quote_asset, token_is_currency0, hook, tick_lower, tick_upper, created_block from indexer.pools`,
    sql`select address, launchpad, kind from indexer.hooks where launchpad = 'sentrylauncher'`,
  ])

describe("launches", () => {
  it.each(LAUNCHES)("%s writes its token, pool, hook and event", async (name) => {
    const t = await launch(name)
    const [token] = t.f.tokens
    const [tokens, pools, hooks] = await rows(t.sql)
    const events = await t.events<LaunchEvent>("launchpad.launch")
    expect(events).toHaveLength(1)
    const event = events[0]!
    expect(event).toMatchObject({
      launchpad: "sentrylauncher",
      token: token!.token,
      creator: t.f.sender,
      startsInPool: true,
      imageUrl: LOGO,
    })
    expect(tokens).toMatchObject([
      {
        address: token!.token,
        launchpad: "sentrylauncher",
        hook: event.hook,
        phase: "pool",
        total_supply: token!.totalSupply.toString(),
        quote_asset: event.quoteAsset,
        creator: t.f.sender,
        target_raise: null,
      },
    ])
    expect(pools).toMatchObject([
      {
        pool_id: event.poolId,
        pool_manager: event.poolManager,
        token: token!.token,
        hook: event.hook,
        quote_asset: event.quoteAsset,
      },
    ])
    expect(pools[0]!.tick_lower).toBeLessThan(pools[0]!.tick_upper)
    expect(hooks).toEqual([
      { address: event.hook, launchpad: "sentrylauncher", kind: "sentrylauncher" },
    ])
    expect(t.warnings).toEqual([])
  })

  it("IKA and QWIRE are launched by their pool's Initialize, sent by their creator", async () => {
    const t = await setup()
    const ika = t.seed("ika")
    const qwire = t.seed("qwire")
    const liquidity = t.seed("qwire-liquidity")
    await t.span(ika.blockNumber, ika.blockNumber)
    await t.span(qwire.blockNumber, qwire.blockNumber)
    const events = await t.events<LaunchEvent>("launchpad.launch")
    expect(events).toMatchObject([
      { token: IKA!.token, creator: ika.sender, name: "Kaijin Ika", quoteAsset: WETH },
      {
        token: QWIRE!.token,
        creator: qwire.sender,
        totalSupply: "444444000000000000000000",
        poolManager: UNISWAP_V4_POOL_MANAGER,
      },
    ])
    expect(liquidity.blockNumber).toBe(qwire.blockNumber)
    const [, pools] = await rows(t.sql)
    expect(pools.find((p) => p.token === QWIRE!.token)).toMatchObject({
      tick_lower: -15180,
      tick_upper: 123000,
    })
    expect(t.warnings).toEqual([])
  })

  it.each([
    ["rekt", 1_000],
    ["nicholas", 100],
  ])("stores the fee of the V5 launch %s", async (name, feeBps) => {
    const t = await launch(name)
    expect(await t.events<LaunchEvent>("launchpad.launch")).toMatchObject([{ feeBps }])
    expect(t.chain.sentryReads).toHaveLength(1)
  })

  it("stores the starting market cap, the Initialize price times the supply", async () => {
    const t = await launch("rekt")
    const [event] = await t.events<LaunchEvent>("launchpad.launch")
    const cap = Number(BigInt(event!.startMarketCap!)) / 1e18
    expect(cap).toBeCloseTo(3.203, 3)
  })

  it("has no fee for a V4 launch", async () => {
    const t = await launch("roth")
    const [event] = await t.events<LaunchEvent>("launchpad.launch")
    expect(event).toMatchObject({ feeBps: null })
    expect(BigInt(event!.startMarketCap!)).toBeGreaterThan(0n)
  })

  it("writes the launch without a fee when the schedule read fails", async () => {
    const t = await setup()
    const f = t.seed("rekt")
    t.chain.feeSchedules.clear()
    await t.span(f.blockNumber, f.blockNumber)
    expect(await t.events<LaunchEvent>("launchpad.launch")).toMatchObject([{ feeBps: null }])
  })

  it("writes the launch without an image when the API does not answer", async () => {
    const t = await launch("roth", {
      fetch: (async () => new Response("no", { status: 500 })) as unknown as typeof fetch,
    })
    expect(await t.events<LaunchEvent>("launchpad.launch")).toMatchObject([
      { imageUrl: null, links: { telegram: null, twitter: null, website: null } },
    ])
  })

  it.each([true, false])(
    "indexes the first swaps of a token launched in the same span (live %s)",
    async (live) => {
      const t = await setup({ live })
      const launched = t.seed("hook-launch")
      const bought = t.seed("hook-buy")
      await t.span(launched.blockNumber, bought.blockNumber)
      expect(await t.events<LaunchEvent>("launchpad.launch")).toHaveLength(1)
      expect(await t.events<SwapEvent>("launchpad.swap")).toHaveLength(2)
    },
  )

  it("adds the hooks row of a hook not seen before (synthetic)", async () => {
    const hook = "0x00000000000000000000000000000000000000cc"
    const t = await setup()
    const f = t.seed("roth", (l) =>
      l.topics[0] === INITIALIZE_TOPIC
        ? {
            ...l,
            data: (l.data.slice(0, 2 + 128) + pad(hook).slice(2) + l.data.slice(2 + 192)) as Hex,
          }
        : l,
    )
    await t.span(f.blockNumber, f.blockNumber)
    const [tokens, , hooks] = await rows(t.sql)
    expect(tokens).toMatchObject([{ hook }])
    expect(hooks).toMatchObject([{ address: hook }])
  })

  it("writes a launch against an unknown pair with that address (synthetic)", async () => {
    const pair: Address = "0x0000000000000000000000000000000000000001"
    const t = await setup()
    const f = t.seed("bloob", (l) => {
      if (l.topics[0] === INITIALIZE_TOPIC)
        return { ...l, topics: [l.topics[0]!, l.topics[1]!, pad(pair), l.topics[3]!] }
      if (l.topics[0] === SENTRYLAUNCHER_TOPICS.launched)
        return { ...l, topics: [l.topics[0]!, l.topics[1]!, l.topics[2]!, pad(pair)] }
      return l
    })
    await t.span(f.blockNumber, f.blockNumber)
    expect(await t.events<LaunchEvent>("launchpad.launch")).toMatchObject([{ quoteAsset: pair }])
  })
})

describe("trust", () => {
  const nothing = async (t: Awaited<ReturnType<typeof setup>>) => {
    const [tokens, pools, hooks] = await rows(t.sql)
    expect([...tokens, ...pools, ...hooks]).toEqual([])
    expect(await t.events("launchpad.launch")).toEqual([])
  }

  it("ignores a factory's launch event from another address", async () => {
    const t = await setup()
    const f = loadSentrylauncherFixture("roth")
    const forged = f.logs.map((l) =>
      l.address === SENTRYLAUNCHER_V4_FACTORY
        ? { ...l, address: "0x00000000000000000000000000000000000000bb" as Address }
        : l,
    )
    // The request is address-bound, so the logs are handed over as an unbound request would.
    const factory = forged.filter((l) => l.topics[0] === SENTRYLAUNCHER_TOPICS.tokenDeployed)
    const batch = await t.source.process(
      [factory, forged.filter((l) => l.address === UNISWAP_V4_POOL_MANAGER)],
      { toBlock: f.blockNumber, live: false },
    )
    expect(batch).toMatchObject({ tokens: [], pools: [], events: [] })
  })

  it.each([
    [
      "its pool is in Uniswap's PoolManager",
      "no-initialize",
      (l: ChainLog) =>
        l.address === CALAMARI_POOL_MANAGER ? { ...l, address: UNISWAP_V4_POOL_MANAGER } : l,
    ],
    [
      "Initialize is missing",
      "no-initialize",
      (l: ChainLog) => (l.topics[0] === INITIALIZE_TOPIC ? null : l),
    ],
    [
      "Launched names another pair",
      "pair",
      (l: ChainLog) =>
        l.topics[0] === SENTRYLAUNCHER_TOPICS.launched
          ? { ...l, topics: [l.topics[0]!, l.topics[1]!, l.topics[2]!, pad(WETH)] }
          : l,
    ],
  ])("skips a V5 launch when %s (synthetic)", async (_, reason, edit) => {
    const t = await setup()
    const f = t.seed("bloob", edit)
    await t.span(f.blockNumber, f.blockNumber)
    await nothing(t)
    expect(t.warnings.map((w) => w.msg)).toEqual([SKIPPED])
    expect(t.reports).toEqual([
      {
        message: SKIPPED,
        context: {
          token: f.tokens[0]!.token,
          tx: f.txHash,
          factory: SENTRYLAUNCHER_V5_FACTORY,
          reason,
        },
      },
    ])
  })
})

describe("swaps and burns of Sentry pools", () => {
  it("leaves out the hook's own buy, also after a restart", async () => {
    const t = await setup()
    const launched = t.seed("hook-launch")
    await t.span(launched.blockNumber, launched.blockNumber)
    await t.reload()
    const bought = t.seed("hook-buy")
    await t.span(bought.blockNumber, bought.blockNumber)
    const swaps = bought.logs.flatMap((l) => {
      const s = decodeSwap(l)
      return s ? [s] : []
    })
    expect(swaps).toHaveLength(3)
    const events = await t.events<SwapEvent>("launchpad.swap")
    expect(events).toHaveLength(2)
    const last = swaps[2]!
    expect(events[1]!.marketCap).toBe(
      poolMarketCap(last.sqrtPriceX96, true, BigInt(events[1]!.supply)).toString(),
    )
  })

  it.each([false, true])(
    "lowers a token's supply by burns to the zero address (restart %s)",
    async (restart) => {
      const t = await setup()
      const qwire = t.seed("qwire")
      t.seed("qwire-liquidity")
      await t.span(qwire.blockNumber, qwire.blockNumber)
      if (restart) {
        t.chain.supplies.set(QWIRE!.token, 444_444n * 10n ** 18n)
        await t.reload()
      }
      const burn = t.seed("qwire-burn")
      const burned = BigInt(burn.logs[0]!.data)
      const block = burn.blockNumber + 1n
      const sqrtPriceX96 = 1n << 96n
      t.chain.add(
        swapLog(
          {
            poolId: QWIRE!.poolId,
            sender: WETH,
            amount0: -(10n ** 15n),
            amount1: 10n ** 15n,
            sqrtPriceX96,
            liquidity: 10n ** 20n,
          },
          { blockNumber: block, transactionHash: pad("0x5a"), logIndex: 1 },
        ),
      )
      t.reads(pad("0x5a"), block, qwire.sender)
      // The supply read after a restart is the one at its block, before the burn.
      await t.span(burn.blockNumber, block)
      const supply = 444_444n * 10n ** 18n - burned
      const [swap] = await t.events<SwapEvent>("launchpad.swap")
      expect(swap).toMatchObject({
        supply: supply.toString(),
        marketCap: poolMarketCap(sqrtPriceX96, false, supply).toString(),
      })
    },
  )
})

describe("reorg", () => {
  it("keeps one launch and one pool when the token launches again in another block", async () => {
    const t = await launch("roth")
    const fork = t.f.blockNumber - 1n
    t.chain.reorg(t.f.blockNumber)
    await t.rollback(fork)
    expect((await rows(t.sql))[0]).toEqual([])
    expect((await rows(t.sql))[1]).toEqual([])
    const block = t.f.blockNumber + 3n
    t.seed("roth", (l) => ({ ...l, blockNumber: block }))
    t.reads(t.f.txHash, block, t.f.sender)
    await t.span(t.f.blockNumber, block)
    const [tokens, pools] = await rows(t.sql)
    expect(tokens).toHaveLength(1)
    expect(pools).toMatchObject([{ created_block: block }])
    expect(await t.events<LaunchEvent>("launchpad.launch")).toMatchObject([
      { blockNumber: block.toString() },
    ])
  })
})

describe("warnings about the factories", () => {
  const TX = pad("0x7e")
  const word = pad(WETH)
  const factoryLog = (address: Address, topics: Hex[], logIndex: number): ChainLog => ({
    address,
    topics,
    data: "0x",
    blockNumber: 63_900_000n,
    blockHash: pad("0x1"),
    transactionHash: TX,
    logIndex,
  })
  const run = async (live: boolean, logs: ChainLog[]) => {
    const t = await setup({ live })
    await t.source.process([logs, []], { toBlock: 63_900_000n, live })
    return t.reports
  }
  const changes = [
    factoryLog(SENTRYLAUNCHER_V4_FACTORY, [SENTRYLAUNCHER_TOPICS.baseTokenAdded, word, word], 1),
    factoryLog(SENTRYLAUNCHER_V5_FACTORY, [SENTRYLAUNCHER_TOPICS.v5PairSet, pad(ZERO_ADDRESS)], 2),
    factoryLog(SENTRYLAUNCHER_V4_FACTORY, [SENTRYLAUNCHER_TOPICS.upgraded, word], 3),
    factoryLog(SENTRYLAUNCHER_V5_FACTORY, [SENTRYLAUNCHER_TOPICS.upgraded, word], 4),
  ]

  it("reports pair changes and upgrades once each while live, with factory and transaction", async () => {
    const reports = await run(true, changes)
    expect(reports.map((r) => r.context?.change)).toEqual(["added", "set", undefined, undefined])
    expect(reports.slice(0, 2).map((r) => r.context?.pair)).toEqual([WETH, ZERO_ADDRESS])
    expect(reports.map((r) => [r.message, r.context?.factory, r.context?.tx])).toEqual([
      ["a Sentry factory changed its pairs", SENTRYLAUNCHER_V4_FACTORY, TX],
      ["a Sentry factory changed its pairs", SENTRYLAUNCHER_V5_FACTORY, TX],
      ["a Sentry factory was upgraded", SENTRYLAUNCHER_V4_FACTORY, TX],
      ["a Sentry factory was upgraded", SENTRYLAUNCHER_V5_FACTORY, TX],
    ])
  })

  /** The reason of each report, which with the message decides its Sentry issue. */
  const reasons = async (logs: ChainLog[]) => (await run(true, logs)).map((r) => r.context?.reason)
  const other = pad("0xcc")
  const added = (factory: Address, pair: Hex) =>
    factoryLog(factory, [SENTRYLAUNCHER_TOPICS.baseTokenAdded, pair, word], 1)
  const removed = (factory: Address, pair: Hex) =>
    factoryLog(factory, [SENTRYLAUNCHER_TOPICS.baseTokenRemoved, pair], 2)
  const upgraded = (factory: Address, transactionHash: Hash): ChainLog => ({
    ...factoryLog(factory, [SENTRYLAUNCHER_TOPICS.upgraded, word], 3),
    transactionHash,
  })

  it("gives each factory, kind of change and pair its own reason", async () => {
    const found = await reasons([
      added(SENTRYLAUNCHER_V4_FACTORY, word),
      added(SENTRYLAUNCHER_V4_FACTORY, other),
      removed(SENTRYLAUNCHER_V4_FACTORY, word),
      added(SENTRYLAUNCHER_V5_FACTORY, word),
    ])
    expect(new Set(found).size).toBe(4)
    expect(await reasons([added(SENTRYLAUNCHER_V4_FACTORY, word)])).toEqual([found[0]])
  })

  it("gives each factory's upgrade transaction its own reason", async () => {
    const found = await reasons([
      upgraded(SENTRYLAUNCHER_V4_FACTORY, TX),
      upgraded(SENTRYLAUNCHER_V4_FACTORY, other),
      upgraded(SENTRYLAUNCHER_V5_FACTORY, TX),
    ])
    expect(new Set(found).size).toBe(3)
    expect(await reasons([upgraded(SENTRYLAUNCHER_V4_FACTORY, TX)])).toEqual([found[0]])
  })

  it("reports a factory's launch event that does not decode", async () => {
    const reports = await run(true, [
      factoryLog(SENTRYLAUNCHER_V5_FACTORY, [SENTRYLAUNCHER_TOPICS.launched], 1),
    ])
    expect(reports).toHaveLength(1)
    expect(reports[0]!.context).toMatchObject({ emitter: SENTRYLAUNCHER_V5_FACTORY, tx: TX })
  })

  it("ignores an Upgraded from any other address", async () => {
    const other: Address = "0x00000000000000000000000000000000000000bb"
    expect(await run(true, [factoryLog(other, [SENTRYLAUNCHER_TOPICS.upgraded, word], 1)])).toEqual(
      [],
    )
  })

  it("makes no report of pair changes and upgrades in a backfill", async () => {
    expect(await run(false, changes)).toEqual([])
  })
})

describe("late details", () => {
  const MINUTE = 60_000
  const none = { telegram: null, twitter: null, website: null }

  type Answer = { logoUrl?: string; socials?: Record<string, string> } | 429 | "unlisted"

  /** A stored launch with no logo and no links, then the details lookup on a settable clock. */
  async function late() {
    const t = await launch("rekt", {
      fetch: (async () => Response.json({ data: { tokens: [] } })) as unknown as typeof fetch,
    })
    const [stored] = await t.events<LaunchEvent>("launchpad.launch")
    const launched = stored!.blockTimestamp * 1_000
    let at = launched
    let answer: Answer = "unlisted"
    const asked: string[] = []
    const fetch = (async (url: string) => {
      asked.push(url)
      if (answer === 429) return new Response("slow down", { status: 429 })
      const tokens = answer === "unlisted" ? [] : [{ address: stored!.token, ...answer }]
      return Response.json({ data: { tokens } })
    }) as unknown as typeof globalThis.fetch
    const create = () =>
      createSentryDetails({
        sql: t.sql,
        store: createStore(t.sql),
        log: () => {},
        report: () => {},
        fetch,
        now: () => at,
      })
    let details = create()
    return {
      ...t,
      token: stored!.token,
      launched,
      asked,
      restart: () => {
        details = create()
      },
      tick: async (minutes: number, next: Answer) => {
        at = launched + minutes * MINUTE
        answer = next
        await details.tick()
      },
      found: () => t.events<LaunchDetailsEvent>("launchpad.details"),
    }
  }

  it("writes one event when the logo arrives on a later request", async () => {
    const t = await late()
    await t.tick(0.25, "unlisted")
    expect(await t.found()).toEqual([])
    await t.tick(3, { logoUrl: LOGO, socials: { twitter: "@rekt" } })
    expect(await t.found()).toMatchObject([
      {
        type: "launchpad.details",
        launchpad: "sentrylauncher",
        token: t.token,
        txHash: `launchpad:details:${t.token}`,
        logIndex: 0,
        imageUrl: LOGO,
        links: { ...none, twitter: "https://x.com/rekt" },
      },
    ])
    const requests = t.asked.length
    await t.tick(3.25, { logoUrl: LOGO })
    t.restart()
    await t.tick(3.5, { logoUrl: LOGO })
    expect(t.asked).toHaveLength(requests)
    expect(await t.found()).toHaveLength(1)
  })

  it("writes links without a logo only at 10 minutes, and stops asking", async () => {
    const t = await late()
    const links = { socials: { website: "rekt.example" } }
    await t.tick(9.9, links)
    expect(await t.found()).toEqual([])
    await t.tick(10, links)
    expect(await t.found()).toMatchObject([
      { imageUrl: null, links: { ...none, website: "https://rekt.example" } },
    ])
    await t.tick(10.25, links)
    expect(t.asked).toHaveLength(2)
  })

  it("keeps the links of an earlier answer when the last request is refused", async () => {
    const t = await late()
    await t.tick(9, { socials: { website: "rekt.example" } })
    await t.tick(10, 429)
    expect(await t.found()).toMatchObject([{ links: { website: "https://rekt.example" } }])
  })

  it("writes nothing for a token the API never lists", async () => {
    const t = await late()
    await t.tick(1, "unlisted")
    await t.tick(10, "unlisted")
    await t.tick(11, { logoUrl: LOGO })
    expect(t.asked).toHaveLength(2)
    expect(await t.found()).toEqual([])
  })

  it("asks once per tick after HTTP 429 and writes when the API answers", async () => {
    const t = await late()
    await t.tick(1, 429)
    expect(t.asked).toHaveLength(1)
    await t.tick(1.25, { logoUrl: LOGO })
    expect(await t.found()).toHaveLength(1)
  })

  it("rebuilds the list after a restart", async () => {
    const t = await late()
    await t.tick(1, "unlisted")
    t.restart()
    await t.tick(2, { logoUrl: LOGO })
    expect(await t.found()).toHaveLength(1)
  })

  it("does not pick up a launch older than 10 minutes after a restart", async () => {
    const t = await late()
    await t.tick(10.5, { logoUrl: LOGO })
    expect(t.asked).toEqual([])
  })

  it("is started by the services of the sentrylauncher platform", async () => {
    const t = await late()
    const services = await startSourceServices(
      { names: ["sentrylauncher"], groups: ["sentrylauncher"], openSea: false, nftx: false },
      {
        env: {},
        sql: t.sql,
        store: createStore(t.sql),
        chain: t.chain,
        log: () => {},
        report: () => {},
        fetch: (async () =>
          Response.json({
            data: { tokens: [{ address: t.token, logoUrl: LOGO }] },
          })) as unknown as typeof fetch,
        now: () => t.launched,
      },
    )
    await expect.poll(t.found).toHaveLength(1)
    services.stop()
  })

  it("keeps the event through a rollback", async () => {
    const t = await late()
    await t.tick(1, { logoUrl: LOGO })
    await t.sql`update indexer.events set block = block + 5 where type = 'launchpad.details'`
    await t.rollback(t.f.blockNumber)
    expect(await t.found()).toMatchObject([{ blockNumber: t.f.blockNumber.toString() }])
  })
})
