import { readFileSync } from "node:fs"
import { join } from "node:path"
import type { Sql } from "@ink-indexer/db"
import { resetDb, workerDatabaseUrl } from "@ink-indexer/db/testing"
import {
  CALAMARI_POOL_MANAGER,
  type ChainLog,
  decodeTsunamiLog,
  RIPTIDE_VAULT,
  TSUNAMI_FACTORY,
  TSUNAMI_FACTORY_2,
  TSUNAMI_HOOKS,
  TSUNAMI_TOPICS,
  tsunamiLaunchId,
  tsunamiMarketCap,
} from "@ink-indexer/sdk"
import { type Address, type Hash, pad, toHex } from "viem"
import { describe, expect, it } from "vitest"
import { loadTsunamiFixture } from "../../../packages/sdk/test/fixtures"
import { BlockNotServedError } from "../src/errors"
import type { Logger } from "../src/log"
import { inkypumpSource } from "../src/sources/inkypump/index"
import { PoolRegistry } from "../src/sources/pools"
import { tsunamiSource } from "../src/sources/tsunami/index"
import { v4Source } from "../src/sources/v4/index"
import { createStore } from "../src/store"
import { FakeChain } from "./fake-chain"
import { addCalamari, addFixture, ETH, seedToken } from "./tsunami-scenario"

const GATEWAY = "https://gw.example"
const SHITCOIN_CID = "QmcaeX23WJnjF1khSSyHcA9MdrK9ryz6uu4KN3zfE1kdiK"
const GM_CID = "QmNZaPhzN42DT4Z4XkuCF6fgK9sS1XR7zEoDzyH7Mmtw7V"
const recorded = (name: string) =>
  JSON.parse(
    readFileSync(join(import.meta.dirname, "../../../packages/sdk/test/fixtures", name), "utf8"),
  )
const DOCS: Record<string, unknown> = {
  [SHITCOIN_CID]: recorded("tsunami-metadata-shitcoin.json"),
  [GM_CID]: recorded("tsunami-metadata-gm.json"),
}

type Fetch = typeof fetch
const metadataFetch = (docs: Record<string, unknown> = DOCS, calls: string[] = []): Fetch =>
  (async (url: string) => {
    calls.push(url)
    const doc = docs[url.replace(`${GATEWAY}/ipfs/`, "")]
    return doc === undefined ? new Response("nope", { status: 404 }) : Response.json(doc)
  }) as unknown as Fetch

const unknownWarnings = <T extends { msg: string }>(w: T[]) =>
  w.filter((x) => x.msg === "ignoring Tsunami-shaped event from an unknown contract")

async function setup(opts: { fetch?: Fetch; blockReads?: number; live?: boolean } = {}) {
  const live = opts.live ?? false
  const sql: Sql = await resetDb(workerDatabaseUrl())
  const warnings: { msg: string; fields?: Record<string, unknown> }[] = []
  const logger: Logger = (level, msg, fields) => {
    if (level === "warn") warnings.push({ msg, fields })
  }
  const chain = new FakeChain(60_000_000n)
  const pools = new PoolRegistry()
  const source = tsunamiSource({
    sql,
    chain,
    logger,
    pools,
    ipfs: { gateway: GATEWAY, fetch: opts.fetch ?? metadataFetch() },
    blockReads: opts.blockReads,
  })
  // InkyPump's rollback removes the token, trade, pool and bond rows above a fork for every launchpad.
  const inkypump = inkypumpSource({ sql, chain, logger, pools })
  const v4 = v4Source({ sql, chain, logger, pools, blockReads: opts.blockReads })
  const store = createStore(sql)
  await inkypump.reload()
  await source.reload()
  const batchOf = (to: bigint, from = 0n) =>
    source.process([chain.logsIn(from, to)], { toBlock: to, live })
  const ingest = async (to: bigint, from = 0n) => {
    const batch = await batchOf(to, from)
    await store.writeBatch([batch], [(tx) => source.write(tx, batch)], {
      cursor: { block: to, hash: chain.hashOf(to) },
      head: to,
    })
    return batch
  }
  /** One span as `main.ts` runs it: the swap request is built before the Tsunami source registers a pool. */
  const span = async (to: bigint, from = 0n) => {
    const filters = v4.filters()
    const tsunami = await source.process([chain.logsIn(from, to)], { toBlock: to, live })
    const swaps = await v4.process(
      filters.map((f) => (f ? chain.logsIn(from, to, f) : [])),
      { toBlock: to, live },
    )
    return { tsunami, swaps }
  }
  const ingestSpan = async (to: bigint, from = 0n) => {
    const { tsunami, swaps } = await span(to, from)
    await store.writeBatch(
      [tsunami, swaps],
      [(tx) => source.write(tx, tsunami), (tx) => v4.write(tx, swaps)],
      { cursor: { block: to, hash: chain.hashOf(to) }, head: to },
    )
    return { tsunami, swaps }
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
    await inkypump.reload()
    await source.reload()
  }
  return {
    sql,
    chain,
    pools,
    source,
    warnings,
    batchOf,
    ingest,
    span,
    ingestSpan,
    rollback,
    inkypump,
  }
}

const eventsOf = (batch: { events: { event: { type: string } }[] }, type: string) =>
  batch.events.map((e) => e.event).filter((e) => e.type === type)

describe("Tsunami launches", () => {
  it("a launch emits launchpad.launch with metadata and the hook from its Initialize", async () => {
    const calls: string[] = []
    const t = await setup({ fetch: metadataFetch(DOCS, calls) })
    try {
      const f = addFixture(t.chain, "tsunami-launch-gm")
      const batch = await t.batchOf(f.blockNumber)
      const [launch] = eventsOf(batch, "launchpad.launch")
      expect(launch).toMatchObject({
        launchpad: "tsunami",
        token: f.curves[0]?.token,
        launchId: tsunamiLaunchId(f.curves[0]!.curve),
        hook: TSUNAMI_HOOKS.current,
        quoteAsset: ETH,
        targetRaise: "4200000000000000000",
        totalSupply: "1000000000000000000000000000",
        name: "GM",
        ticker: "GM",
        description: null,
        imageUrl:
          "https://images.inkjet.trade/marks/8928869bf3444cbdce574294876e7c2761103de3804c6d5c5843ecdf95cc9d9d-1024.webp",
      })
      expect(calls).toEqual([`${GATEWAY}/ipfs/${GM_CID}`])
      // The block's real timestamp, not its number.
      expect(launch).toMatchObject({ blockTimestamp: 1_789_577_715 })
      expect(f.timestamp).toBe(1_789_577_715)
      expect(batch.tokens[0]?.createdAt).toEqual(new Date(1_789_577_715 * 1000))
    } finally {
      await t.sql.end()
    }
  })

  it("the hook is the one the launch transaction's Initialize names, here the first hook (legacy SMOKE)", async () => {
    const t = await setup({ fetch: metadataFetch({}) })
    try {
      const f = addFixture(t.chain, "tsunami-legacy-smoke")
      const batch = await t.batchOf(f.blockNumber)
      const [launch] = eventsOf(batch, "launchpad.launch")
      expect(launch).toMatchObject({
        hook: TSUNAMI_HOOKS.first,
        totalSupply: "1000000000000000000000000000",
      })
      expect(batch.tokens[0]?.hook).toBe(TSUNAMI_HOOKS.first)
    } finally {
      await t.sql.end()
    }
  })

  it("the seed buy in the launch transaction is a trade by the creator, after the launch event", async () => {
    const t = await setup()
    try {
      const f = addFixture(t.chain, "tsunami-launch-riptide")
      const batch = await t.batchOf(f.blockNumber)
      expect(batch.events.map((e) => e.event.type)).toEqual(["launchpad.launch", "launchpad.trade"])
      const [launch, trade] = batch.events.map((e) => e.event)
      expect(launch?.logIndex).toBeLessThan(trade?.logIndex ?? 0)
      expect(trade).toMatchObject({
        side: "buy",
        trader: f.sender,
        // The seed buy's buyer is the factory; the trader is the transaction's sender.
        token: f.curves[0]?.token,
        quoteAsset: ETH,
      })
      expect(batch.trades).toHaveLength(1)
      expect(batch.trades[0]?.trader).toBe(f.sender)
    } finally {
      await t.sql.end()
    }
  })

  it("a Riptide launch's market cap uses 1B, not 2B", async () => {
    const t = await setup()
    try {
      const f = addFixture(t.chain, "tsunami-launch-riptide")
      const c = f.curves[0]!
      expect(c.totalSupply).toBe(2n * 10n ** 27n)
      expect(c.vaultBalance).toBe(10n ** 27n)
      const batch = await t.batchOf(f.blockNumber)
      const [launch, trade] = batch.events.map((e) => e.event)
      expect(launch).toMatchObject({ totalSupply: String(10n ** 27n) })
      const seed = decodeTsunamiLog(f.logs.find((l) => l.topics[0] === TSUNAMI_TOPICS.bought)!)
      if (seed?.kind !== "bought") throw new Error("no seed buy")
      expect(trade).toMatchObject({
        marketCap: tsunamiMarketCap(seed.state, 10n ** 27n).toString(),
      })
      expect(batch.tokens[0]?.totalSupply).toBe(10n ** 27n)
      expect(t.chain.balanceReads).toHaveLength(1)
      expect(batch.curve[0]?.marketCap).toBe(tsunamiMarketCap(seed.state, 10n ** 27n))
    } finally {
      await t.sql.end()
    }
  })

  it("a launch without an Initialize uses the current hook and warns once (synthetic)", async () => {
    const t = await setup()
    try {
      const f = loadTsunamiFixture("tsunami-launch-riptide")
      addFixture(t.chain, "tsunami-launch-riptide")
      t.chain.logs = t.chain.logs.filter((l) => l.address !== CALAMARI_POOL_MANAGER)
      const batch = await t.batchOf(f.blockNumber)
      expect(eventsOf(batch, "launchpad.launch")[0]).toMatchObject({ hook: TSUNAMI_HOOKS.current })
      expect(
        t.warnings.filter((w) => w.msg === "launch without a Calamari Initialize"),
      ).toHaveLength(1)
    } finally {
      await t.sql.end()
    }
  })

  it("an Initialize in the launch transaction for another token is not used as the launch's hook (synthetic)", async () => {
    const t = await setup()
    try {
      const f = addFixture(t.chain, "tsunami-launch-riptide")
      const other = pad("0x00000000000000000000000000000000000000ab", { size: 32 })
      t.chain.logs = t.chain.logs.map((l) => {
        if (l.address !== CALAMARI_POOL_MANAGER) return l
        // Name another pair, and give it another hook.
        const data =
          l.data.slice(0, 2 + 64 * 2) +
          pad(TSUNAMI_HOOKS.first, { size: 32 }).slice(2) +
          l.data.slice(2 + 64 * 3)
        return {
          ...l,
          topics: [l.topics[0]!, l.topics[1]!, other, other],
          data: data as ChainLog["data"],
        }
      })
      const batch = await t.batchOf(f.blockNumber)
      expect(eventsOf(batch, "launchpad.launch")[0]).toMatchObject({ hook: TSUNAMI_HOOKS.current })
    } finally {
      await t.sql.end()
    }
  })

  it("an Initialize from a contract other than Calamari's PoolManager is not used as the hook (synthetic)", async () => {
    const t = await setup({ fetch: metadataFetch({}) })
    try {
      const f = addFixture(t.chain, "tsunami-legacy-smoke")
      // SMOKE's own Initialize names the first hook; from another emitter it must not count.
      t.chain.logs = t.chain.logs.map((l) =>
        l.address === CALAMARI_POOL_MANAGER
          ? { ...l, address: "0x360e68faccca8ca495c1b759fd9eee466db9fb32" }
          : l,
      )
      const batch = await t.batchOf(f.blockNumber)
      expect(eventsOf(batch, "launchpad.launch")[0]).toMatchObject({ hook: TSUNAMI_HOOKS.current })
    } finally {
      await t.sql.end()
    }
  })

  it("logs are processed in log order whatever order they arrive in", async () => {
    const t = await setup({ fetch: metadataFetch({}) })
    try {
      const launch = addFixture(t.chain, "tsunami-launch-gm")
      const grad = addFixture(t.chain, "tsunami-graduation-gm")
      const smoke = addFixture(t.chain, "tsunami-legacy-smoke")
      const order = (b: {
        events: { event: { type: string; logIndex: number; blockNumber: string } }[]
      }) => b.events.map((e) => `${e.event.blockNumber}:${e.event.logIndex}:${e.event.type}`)
      const logs = t.chain.logsIn(0n, grad.blockNumber)
      const forward = await t.source.process([logs], { toBlock: grad.blockNumber, live: false })
      const reversed = await t.source.process([[...logs].reverse()], {
        toBlock: grad.blockNumber,
        live: false,
      })
      expect(order(forward)).toEqual([
        `${smoke.blockNumber}:7:launchpad.launch`,
        `${smoke.blockNumber}:10:launchpad.trade`,
        `${smoke.blockNumber}:17:launchpad.bond`,
        `${launch.blockNumber}:10:launchpad.launch`,
        `${launch.blockNumber}:14:launchpad.trade`,
        `${grad.blockNumber}:13:launchpad.trade`,
        `${grad.blockNumber}:21:launchpad.bond`,
      ])
      expect(order(reversed)).toEqual(order(forward))
    } finally {
      await t.sql.end()
    }
  })

  it.each([true, false])(
    "a missing transaction sender fails the span as not served (live: %s)",
    async (live) => {
      const t = await setup({ fetch: metadataFetch({}), live })
      try {
        const f = addFixture(t.chain, "tsunami-launch-gm")
        t.chain.senders.get(f.blockNumber)?.senders.delete(f.txHash)
        await expect(t.batchOf(f.blockNumber)).rejects.toBeInstanceOf(BlockNotServedError)
      } finally {
        await t.sql.end()
      }
    },
  )

  it("the first Initialize of the launch transaction names the hook, and a later one is ignored (synthetic)", async () => {
    const t = await setup()
    try {
      const f = addFixture(t.chain, "tsunami-launch-riptide")
      const real = t.chain.logs.find((l) => l.address === CALAMARI_POOL_MANAGER)!
      // An earlier Initialize of the same pair that names the first hook.
      const withHook = (hook: Address, logIndex: number) => ({
        ...real,
        logIndex,
        data: (real.data.slice(0, 2 + 64 * 2) +
          pad(hook, { size: 32 }).slice(2) +
          real.data.slice(2 + 64 * 3)) as ChainLog["data"],
      })
      t.chain.logs.push(withHook(TSUNAMI_HOOKS.first, 3))
      const batch = await t.batchOf(f.blockNumber)
      expect(eventsOf(batch, "launchpad.launch")[0]).toMatchObject({ hook: TSUNAMI_HOOKS.first })
    } finally {
      await t.sql.end()
    }
  })

  it("an Initialize naming a hook that is not one of Tsunami's is not used (synthetic)", async () => {
    const t = await setup()
    try {
      const f = addFixture(t.chain, "tsunami-launch-riptide")
      t.chain.logs = t.chain.logs.map((l) =>
        l.address === CALAMARI_POOL_MANAGER
          ? {
              ...l,
              data: (l.data.slice(0, 2 + 64 * 2) +
                pad("0x00000000000000000000000000000000000000ab", { size: 32 }).slice(2) +
                l.data.slice(2 + 64 * 3)) as ChainLog["data"],
            }
          : l,
      )
      const batch = await t.batchOf(f.blockNumber)
      expect(eventsOf(batch, "launchpad.launch")[0]).toMatchObject({ hook: TSUNAMI_HOOKS.current })
      expect(
        t.warnings.filter((w) => w.msg === "launch without a Calamari Initialize"),
      ).toHaveLength(1)
    } finally {
      await t.sql.end()
    }
  })

  it("a launch whose metadata fetch fails is written text-only", async () => {
    const t = await setup({ fetch: metadataFetch({}) })
    try {
      const f = addFixture(t.chain, "tsunami-launch-riptide")
      const batch = await t.batchOf(f.blockNumber)
      expect(eventsOf(batch, "launchpad.launch")[0]).toMatchObject({
        name: "Shitcoin",
        description: null,
        imageUrl: null,
      })
      expect(t.warnings.filter((w) => w.msg === "token metadata not fetched")).toHaveLength(1)
    } finally {
      await t.sql.end()
    }
  })

  it("a launch with a creator-hosted https URI is written text-only without a fetch", async () => {
    const calls: string[] = []
    const t = await setup({ fetch: metadataFetch(DOCS, calls) })
    try {
      const f = addFixture(t.chain, "tsunami-launch-gm")
      // Same transaction, but the URI now points at a host of the creator's choosing.
      const d = decodeTsunamiLog(f.logs.find((l) => l.topics[0] === TSUNAMI_TOPICS.launched)!)
      if (d?.kind !== "launched") throw new Error("no launch")
      const swapped = f.logs.map((l) =>
        l.topics[0] === TSUNAMI_TOPICS.launched
          ? {
              ...l,
              data: l.data.replace(
                Buffer.from(d.uri).toString("hex"),
                Buffer.from("https://evil.example/m.json".padEnd(d.uri.length, " ")).toString(
                  "hex",
                ),
              ),
            }
          : l,
      )
      t.chain.logs = swapped as ChainLog[]
      const batch = await t.batchOf(f.blockNumber)
      expect(eventsOf(batch, "launchpad.launch")[0]).toMatchObject({
        description: null,
        imageUrl: null,
      })
      expect(calls).toEqual([])
    } finally {
      await t.sql.end()
    }
  })
})

describe("Tsunami trust", () => {
  const readdressed = (logs: ChainLog[], from: Address, to: Address) =>
    logs.map((l) => (l.address === from ? { ...l, address: to } : l))

  it("a TokenBought from an unknown contract is ignored with one warning", async () => {
    const t = await setup()
    try {
      const f = addFixture(t.chain, "tsunami-launch-riptide")
      const curve = f.curves[0]!.curve
      const stranger = "0x00000000000000000000000000000000000000f1" as Address
      t.chain.logs = readdressed(t.chain.logs, curve, stranger)
      t.chain.logs = t.chain.logs.concat(
        t.chain.logs.filter((l) => l.address === stranger).map((l) => ({ ...l, logIndex: 99 })),
      )
      const batch = await t.batchOf(f.blockNumber)
      expect(batch.events.map((e) => e.event.type)).toEqual(["launchpad.launch"])
      expect(unknownWarnings(t.warnings)).toHaveLength(1)
      expect(t.warnings[0]?.fields).toMatchObject({ address: stranger })
    } finally {
      await t.sql.end()
    }
  })

  it("warns for at most 1,000 unknown emitters, then once that there are too many", async () => {
    const t = await setup()
    try {
      const f = addFixture(t.chain, "tsunami-launch-gm")
      const buy = f.logs.find((l) => l.topics[0] === TSUNAMI_TOPICS.bought)!
      t.chain.logs = Array.from({ length: 1_100 }, (_, i) => ({
        ...buy,
        logIndex: i,
        address: `0x${(0x5000 + i).toString(16).padStart(40, "0")}` as Address,
      }))
      await t.batchOf(f.blockNumber)
      expect(unknownWarnings(t.warnings)).toHaveLength(1_000)
      expect(t.warnings.filter((w) => w.msg === "too many unknown emitters")).toHaveLength(1)
      await t.batchOf(f.blockNumber)
      expect(t.warnings.filter((w) => w.msg === "too many unknown emitters")).toHaveLength(1)
    } finally {
      await t.sql.end()
    }
  })

  it("a TokenLaunched from the second factory is accepted (synthetic)", async () => {
    const t = await setup()
    try {
      const f = addFixture(t.chain, "tsunami-launch-gm")
      t.chain.logs = readdressed(t.chain.logs, TSUNAMI_FACTORY, TSUNAMI_FACTORY_2)
      const batch = await t.batchOf(f.blockNumber)
      expect(eventsOf(batch, "launchpad.launch")).toHaveLength(1)
    } finally {
      await t.sql.end()
    }
  })

  it("a TokenLaunched from any other address is ignored", async () => {
    const t = await setup()
    try {
      const f = addFixture(t.chain, "tsunami-launch-gm")
      t.chain.logs = readdressed(
        t.chain.logs,
        TSUNAMI_FACTORY,
        "0x00000000000000000000000000000000000000f2",
      )
      const batch = await t.batchOf(f.blockNumber)
      expect(batch.events).toEqual([])
      expect(batch.tokens).toEqual([])
      expect(unknownWarnings(t.warnings).length).toBeGreaterThan(0)
    } finally {
      await t.sql.end()
    }
  })

  it("an Initialize outside a launch transaction is ignored without a warning", async () => {
    const t = await setup()
    try {
      const f = addFixture(t.chain, "tsunami-pool-move")
      t.chain.logs = t.chain.logs.filter((l) => l.address === CALAMARI_POOL_MANAGER)
      expect(t.chain.logs).toHaveLength(1)
      const batch = await t.batchOf(f.blockNumber)
      expect(batch.events).toEqual([])
      expect(t.warnings).toEqual([])
      expect(t.chain.getBlockSendersCalls).toBe(0)
    } finally {
      await t.sql.end()
    }
  })

  it.each([true, false])(
    "one getBlockSenders per block with Tsunami logs (live: %s)",
    async (live) => {
      const t = await setup({ live })
      try {
        const f = addFixture(t.chain, "tsunami-launch-riptide")
        await t.batchOf(f.blockNumber)
        expect(f.logs).toHaveLength(3)
        expect(t.chain.getBlockSendersCalls).toBe(1)
        expect(t.chain.readBalancesCalls).toBe(1)
      } finally {
        await t.sql.end()
      }
    },
  )

  it.each([true, false])(
    "a block the endpoint does not serve fails the span, and so does a mismatched hash (live: %s)",
    async (live) => {
      const t = await setup({ live })
      try {
        const f = addFixture(t.chain, "tsunami-launch-gm")
        t.chain.senders.delete(f.blockNumber)
        await expect(t.batchOf(f.blockNumber)).rejects.toBeInstanceOf(BlockNotServedError)
        t.chain.senders.set(f.blockNumber, {
          hash: pad("0x01", { size: 32 }),
          senders: new Map([[f.txHash, f.sender]]),
        })
        await expect(t.batchOf(f.blockNumber)).rejects.toBeInstanceOf(BlockNotServedError)
      } finally {
        await t.sql.end()
      }
    },
  )

  it("a malformed Tsunami log is skipped and the rest of the span is written", async () => {
    const t = await setup()
    try {
      const f = addFixture(t.chain, "tsunami-launch-gm")
      const bad = f.logs.find((l) => l.topics[0] === TSUNAMI_TOPICS.bought)!
      t.chain.logs = t.chain.logs.map((l) => (l === bad ? { ...l, data: "0x1234" } : l))
      const batch = await t.batchOf(f.blockNumber)
      expect(batch.events.map((e) => e.event.type)).toEqual(["launchpad.launch"])
    } finally {
      await t.sql.end()
    }
  })
})

describe("Tsunami curve trades", () => {
  it("a sell through a router has the transaction sender as trader", async () => {
    const t = await setup()
    try {
      const f = loadTsunamiFixture("tsunami-sell")
      const c = f.curves[0]!
      await seedToken(t.sql, { curve: c.curve, token: c.token })
      await t.source.reload()
      addFixture(t.chain, "tsunami-sell")
      const sell = decodeTsunamiLog(f.logs[0]!)
      if (sell?.kind !== "sold") throw new Error("no sell")
      expect(sell.buyer).not.toBe(f.sender)
      const batch = await t.batchOf(f.blockNumber, f.blockNumber)
      expect(batch.events[0]?.event).toMatchObject({
        type: "launchpad.trade",
        side: "sell",
        trader: f.sender,
        tokenAmount: sell.amount.toString(),
        quoteAmount: sell.amountOut.toString(),
      })
      expect(batch.trades[0]).toMatchObject({
        side: "sell",
        trader: f.sender,
        amountIn: sell.amount,
        amountOut: sell.amountOut,
      })
    } finally {
      await t.sql.end()
    }
  })

  it("curve trades carry SHITCOIN's progress as the site shows it", async () => {
    const t = await setup()
    try {
      const f = addFixture(t.chain, "tsunami-launch-riptide")
      const batch = await t.batchOf(f.blockNumber)
      const trade = eventsOf(batch, "launchpad.trade")[0]
      // 0.015048 ETH raised of 4.2: 35 bps.
      expect(trade).toMatchObject({
        curveValue: "15048000000000000",
        target: "4200000000000000000",
        progressBpsBefore: 0,
        progressBpsAfter: 35,
        soldBps: 35,
      })
      expect(batch.curve[0]).toMatchObject({ progressBps: 35, curveValue: 15_048_000_000_000_000n })
    } finally {
      await t.sql.end()
    }
  })

  it("a trade on a curve created in an earlier span is accepted after a reload (synthetic)", async () => {
    const t = await setup()
    try {
      const f = addFixture(t.chain, "tsunami-launch-riptide")
      await t.ingest(f.blockNumber)
      await t.source.reload()
      t.warnings.length = 0
      // The seed buy's log moved to a later block and transaction.
      const seed = f.logs.find((l) => l.topics[0] === TSUNAMI_TOPICS.bought)!
      const later = f.blockNumber + 10n
      const tx = pad("0xabc1", { size: 32 })
      t.chain.add({ ...seed, blockNumber: later, transactionHash: tx, logIndex: 3 })
      t.chain.senders.set(later, {
        hash: t.chain.hashOf(later),
        senders: new Map([[tx, "0x00000000000000000000000000000000000000b2"]]),
      })
      const batch = await t.batchOf(later, later)
      expect(unknownWarnings(t.warnings)).toEqual([])
      expect(batch.events.map((e) => e.event.type)).toEqual(["launchpad.trade"])
      expect(batch.events[0]?.event).toMatchObject({
        token: f.curves[0]?.token,
        progressBpsBefore: 35,
        trader: "0x00000000000000000000000000000000000000b2",
      })
    } finally {
      await t.sql.end()
    }
  })
})

describe("Tsunami through the database", () => {
  const rows = async (sql: Sql) => ({
    tokens:
      await sql`select address, hook, launch_id, launchpad, target_raise::text, sale_supply::text,
      total_supply::text, gain_bps, quote_asset, ath_market_cap::text, ath_block, phase from indexer.tokens order by address`,
    state:
      await sql`select token, progress_bps, curve_value::text, market_cap::text, updated_block from indexer.curve_state order by token`,
    trades:
      await sql`select tx_hash, log_index, side, trader, amount_in::text, amount_out::text, block, venue from indexer.trades order by block, log_index`,
    events:
      await sql`select type, entity, payload, block, tx_hash, log_index from indexer.events order by id`,
  })

  it("writes the token, its curve state and trades", async () => {
    const t = await setup()
    try {
      const f = addFixture(t.chain, "tsunami-launch-riptide")
      await t.ingest(f.blockNumber)
      const r = await rows(t.sql)
      expect(r.tokens).toMatchObject([
        {
          address: f.curves[0]?.token,
          hook: TSUNAMI_HOOKS.current,
          launchpad: "tsunami",
          launch_id: tsunamiLaunchId(f.curves[0]!.curve),
          target_raise: "4200000000000000000",
          sale_supply: "793100000000000000000000000",
          total_supply: String(10n ** 27n),
          gain_bps: null,
          quote_asset: ETH,
          phase: "curve",
        },
      ])
      expect(r.state).toMatchObject([{ progress_bps: 35, curve_value: "15048000000000000" }])
      const created = await t.sql`select created_at from indexer.tokens`
      expect(created[0]?.created_at).toEqual(new Date(f.timestamp * 1000))
      expect(r.events.map((e) => e.payload.blockTimestamp)).toEqual([f.timestamp, f.timestamp])
      expect(r.trades).toMatchObject([{ side: "buy", trader: f.sender, venue: "curve" }])
      expect(r.events.map((e) => e.type)).toEqual(["launchpad.launch", "launchpad.trade"])
    } finally {
      await t.sql.end()
    }
  })

  it("processing the same span twice writes identical rows", async () => {
    const t = await setup()
    try {
      const a = addFixture(t.chain, "tsunami-launch-riptide")
      const b = addFixture(t.chain, "tsunami-launch-usdc-buyer")
      const c = addFixture(t.chain, "tsunami-usdc-buy")
      const to = [a, b, c].map((f) => f.blockNumber).reduce((x, y) => (x > y ? x : y))
      const first = await t.ingest(to)
      expect(first.ath.length).toBeGreaterThan(0)
      const before = await rows(t.sql)
      expect(before.trades).toHaveLength(2)
      const top = first.ath.find((x) => x.token === a.curves[0]?.token)!
      expect(before.tokens.find((x) => x.address === top.token)?.ath_market_cap).toBe(
        top.marketCap.toString(),
      )
      const second = await t.ingest(to)
      expect(second.ath).toEqual([])
      expect(await rows(t.sql)).toEqual(before)
    } finally {
      await t.sql.end()
    }
  })

  it("a span processed after a later one does not move curve state back", async () => {
    const t = await setup()
    try {
      const a = addFixture(t.chain, "tsunami-launch-riptide")
      await t.ingest(a.blockNumber)
      const later = (a.blockNumber + 50n).toString()
      await t.sql`update indexer.curve_state set progress_bps = 4000, curve_value = 1, market_cap = 2, updated_block = ${later}`
      await t.ingest(a.blockNumber)
      const [state] =
        await t.sql`select progress_bps, curve_value::text, market_cap::text, updated_block from indexer.curve_state`
      expect(state).toEqual({
        progress_bps: 4000,
        curve_value: "1",
        market_cap: "2",
        updated_block: a.blockNumber + 50n,
      })
    } finally {
      await t.sql.end()
    }
  })

  it("rollback at a block below a launch reads no supply, balance or curve", async () => {
    const t = await setup({ fetch: metadataFetch({}) })
    try {
      const f = addFixture(t.chain, "tsunami-legacy-smoke")
      await t.ingest(f.blockNumber)
      expect((await t.sql`select phase from indexer.tokens`)[0]).toEqual({ phase: "bonded" })
      t.chain.balanceReads.length = 0
      t.chain.supplyReads.length = 0
      await t.rollback(f.blockNumber - 1n)
      expect(t.chain.tsunamiCurveReads).toEqual([])
      expect(t.chain.supplyReads).toEqual([])
      expect(t.chain.balanceReads).toEqual([])
    } finally {
      await t.sql.end()
    }
  })

  it("rollback restores curve state read at the fork", async () => {
    const t = await setup()
    try {
      const a = addFixture(t.chain, "tsunami-launch-riptide")
      const c = a.curves[0]!
      const atFork = c.state
      await t.ingest(a.blockNumber)
      // A later span moved the curve; the fork is the launch block.
      await t.sql`update indexer.curve_state set progress_bps = 4000, curve_value = 1, market_cap = 1, updated_block = ${(a.blockNumber + 50n).toString()}`
      t.chain.tsunamiCurves.set(c.curve, atFork)
      await t.rollback(a.blockNumber)
      expect(t.chain.tsunamiCurveReads).toEqual([{ curves: [c.curve], block: a.blockNumber }])
      const [state] =
        await t.sql`select progress_bps, curve_value::text, market_cap::text, updated_block from indexer.curve_state`
      expect(state).toMatchObject({ progress_bps: 35, curve_value: "15048000000000000" })
      expect(BigInt(state?.market_cap)).toBe(tsunamiMarketCap(atFork, 10n ** 27n))
      expect(state?.updated_block).toBe(a.blockNumber)
    } finally {
      await t.sql.end()
    }
  })

  it("rollback below a launch removes the token and reads nothing", async () => {
    const t = await setup()
    try {
      const a = addFixture(t.chain, "tsunami-launch-gm")
      await t.ingest(a.blockNumber)
      await t.rollback(a.blockNumber - 5n)
      expect(t.chain.tsunamiCurveReads).toEqual([])
      expect(await t.sql`select address from indexer.tokens where launchpad = 'tsunami'`).toEqual(
        [],
      )
    } finally {
      await t.sql.end()
    }
  })
})

const GM_POOL = "0x62e1beee65ed1467a36c6592d85443db355e4679e2d1a347ec790bb9235c0a46"
const USDC = "0x2d270e6886d130d724215a266106e6832161eaed"
const WNVDAX = "0xa8ddb5cd96b5222afe198316e9a57caa642850d5"
const MOVE_SOURCE_POOL = "0x4e382b945a2507a78a2cea0e6579f714d3fdb000a14fdd9edd22291d7bcbf327"
const MOVE_DESTINATION_POOL = "0xed7b47a35435bac0ddc639e2bf4f138ee29d0581223d0de7ef0ff2f2f53808d0"

describe("Tsunami graduation", () => {
  it("GM: closing buy at 10000 bps, then the bond, then the pool's first swap in the same span", async () => {
    const t = await setup()
    try {
      const launch = addFixture(t.chain, "tsunami-launch-gm")
      const grad = addFixture(t.chain, "tsunami-graduation-gm")
      const first = addCalamari(t.chain, "calamari-swap-gm-first")
      const { tsunami, swaps } = await t.span(first.blockNumber, launch.blockNumber)
      const types = tsunami.events.map((e) => `${e.event.type}@${e.block}:${e.event.logIndex}`)
      expect(types).toEqual([
        `launchpad.launch@${launch.blockNumber}:10`,
        `launchpad.trade@${launch.blockNumber}:14`,
        `launchpad.trade@${grad.blockNumber}:13`,
        `launchpad.bond@${grad.blockNumber}:21`,
      ])
      const closingBuy = tsunami.events[2]?.event
      expect(closingBuy).toMatchObject({ progressBpsAfter: 10_000, soldBps: 10_000 })
      const seedBuy = tsunami.events[1]?.event
      if (seedBuy?.type !== "launchpad.trade" || closingBuy?.type !== "launchpad.trade")
        throw new Error("expected trades")
      // Each trade starts where the previous one on the curve ended.
      expect(closingBuy.progressBpsBefore).toBe(seedBuy.progressBpsAfter)
      expect(seedBuy.progressBpsAfter).toBeGreaterThan(0)
      // The curve row keeps the closing buy's value and market cap through the migration.
      expect(tsunami.curve[0]).toMatchObject({
        curveValue: BigInt(closingBuy.curveValue),
        marketCap: BigInt(closingBuy.marketCap),
        updatedBlock: grad.blockNumber,
      })
      expect(tsunami.events[3]?.event).toMatchObject({
        blockTimestamp: 1_789_577_745,
        poolId: GM_POOL,
        poolManager: CALAMARI_POOL_MANAGER,
        quoteAsset: ETH,
      })
      expect(tsunami.pools).toEqual([
        {
          poolId: GM_POOL,
          poolManager: CALAMARI_POOL_MANAGER,
          token: grad.curves[0]?.token,
          launchId: tsunamiLaunchId(grad.curves[0]!.curve),
          launchpad: "tsunami",
          quoteAsset: ETH,
          tokenIsCurrency0: false,
          createdBlock: grad.blockNumber,
        },
      ])
      expect(tsunami.bonds).toEqual([
        { token: grad.curves[0]?.token, block: grad.blockNumber, totalSupply: 10n ** 27n },
      ])
      expect(tsunami.curve[0]).toMatchObject({ progressBps: 10_000 })
      // The pool's first swap is read in the same span, on the migration supply.
      expect(swaps.events).toHaveLength(1)
      const swap = swaps.events[0]?.event
      if (swap?.type !== "launchpad.swap") throw new Error("expected a swap")
      expect(swap).toMatchObject({
        launchpad: "tsunami",
        poolId: GM_POOL,
        poolManager: CALAMARI_POOL_MANAGER,
        side: "buy",
        supply: String(10n ** 27n),
      })
      const curveCaps = tsunami.events.flatMap((e) =>
        e.event.type === "launchpad.trade" ? [BigInt(e.event.marketCap)] : [],
      )
      expect(BigInt(swap.athMarketCap)).toBeGreaterThanOrEqual(
        curveCaps.reduce((a, b) => (a > b ? a : b)),
      )
    } finally {
      await t.sql.end()
    }
  })

  it("the bond alone writes curve state at 10000 bps (synthetic)", async () => {
    const t = await setup()
    try {
      const grad = loadTsunamiFixture("tsunami-graduation-gm")
      const c = grad.curves[0]!
      await seedToken(t.sql, { curve: c.curve, token: c.token })
      await t.source.reload()
      addFixture(t.chain, "tsunami-graduation-gm")
      // Without the closing buy or an earlier trade in the span, only TokenMigrated writes the row.
      t.chain.logs = t.chain.logs.filter((l) => l.topics[0] === TSUNAMI_TOPICS.migrated)
      const batch = await t.batchOf(grad.blockNumber, grad.blockNumber)
      expect(batch.curve).toHaveLength(1)
      // Nothing earlier in the span wrote a market cap, so the migration prices the curve itself.
      const migrated = decodeTsunamiLog(
        grad.logs.find((l) => l.topics[0] === TSUNAMI_TOPICS.migrated)!,
      )
      if (migrated?.kind !== "migrated") throw new Error("no migration")
      expect(batch.curve[0]).toEqual({
        token: grad.curves[0]?.token,
        progressBps: 10_000,
        curveValue: migrated.state.realQuote,
        target: 4_200_000_000_000_000_000n,
        marketCap: tsunamiMarketCap(migrated.state, 10n ** 27n),
        updatedBlock: grad.blockNumber,
      })
    } finally {
      await t.sql.end()
    }
  })

  it("a TokenMigrated from the curve of another token is ignored with a warning (synthetic)", async () => {
    const t = await setup()
    try {
      const grad = addFixture(t.chain, "tsunami-graduation-gm")
      const other = loadTsunamiFixture("tsunami-launch-riptide").curves[0]!
      // A known curve, but of a different token than the one the log names.
      await seedToken(t.sql, { curve: other.curve, token: other.token })
      await t.source.reload()
      const migrated = grad.logs.find((l) => l.topics[0] === TSUNAMI_TOPICS.migrated)!
      t.chain.logs = t.chain.logs
        .filter((l) => l.topics[0] === TSUNAMI_TOPICS.migrated)
        .map((l) => (l === migrated ? { ...l, address: other.curve } : l))
      const batch = await t.batchOf(grad.blockNumber, grad.blockNumber)
      expect(batch.bonds).toEqual([])
      expect(batch.pools).toEqual([])
      expect(unknownWarnings(t.warnings)).toHaveLength(1)
    } finally {
      await t.sql.end()
    }
  })

  it("SMOKE: launch, trade and bond from one transaction, in that order", async () => {
    const t = await setup({ fetch: metadataFetch({}) })
    try {
      const f = addFixture(t.chain, "tsunami-legacy-smoke")
      const batch = await t.batchOf(f.blockNumber)
      expect(batch.events.map((e) => `${e.event.type}:${e.event.logIndex}`)).toEqual([
        "launchpad.launch:7",
        "launchpad.trade:10",
        "launchpad.bond:17",
      ])
      expect(batch.events[1]?.event).toMatchObject({ progressBpsAfter: 10_000 })
      expect(batch.pools).toHaveLength(1)
      expect(t.pools.byId(batch.pools[0]!.poolId)?.token).toBe(f.curves[0]?.token)
    } finally {
      await t.sql.end()
    }
  })

  it("the USDC graduation registers the pool with USDC as currency0, the token as currency1 and quote USDC", async () => {
    const t = await setup({ fetch: metadataFetch({}) })
    try {
      addFixture(t.chain, "tsunami-launch-usdc")
      const grad = addFixture(t.chain, "tsunami-usdc-graduation")
      const batch = await t.batchOf(grad.blockNumber)
      expect(batch.pools).toMatchObject([
        {
          poolId: "0xd53d54fb54efe6edb1db17919033f9b9950518489ca6a884a96ea5138c1be8f0",
          poolManager: CALAMARI_POOL_MANAGER,
          token: "0xb600d140dd47d92985304cb2fd061d70a8217bb4",
          quoteAsset: USDC,
          tokenIsCurrency0: false,
        },
      ])
      expect(eventsOf(batch, "launchpad.bond")[0]).toMatchObject({ quoteAsset: USDC })
    } finally {
      await t.sql.end()
    }
  })

  it("the wNVDAx graduation registers the pool with the token as currency0 and quote wNVDAx", async () => {
    const t = await setup()
    try {
      const f = loadTsunamiFixture("tsunami-wnvdax-graduation")
      const c = f.curves[0]!
      await seedToken(t.sql, { curve: c.curve, token: c.token, quote: WNVDAX })
      await t.source.reload()
      addFixture(t.chain, "tsunami-wnvdax-graduation")
      const batch = await t.batchOf(f.blockNumber, f.blockNumber)
      expect(batch.pools).toMatchObject([
        {
          token: c.token,
          quoteAsset: WNVDAX,
          tokenIsCurrency0: true,
          poolManager: CALAMARI_POOL_MANAGER,
        },
      ])
      // The quote of the trade events is the quote the launch named.
      expect(eventsOf(batch, "launchpad.bond")[0]).toMatchObject({ quoteAsset: WNVDAX })
    } finally {
      await t.sql.end()
    }
  })

  it("a Riptide token's graduation supply excludes the vault balance (synthetic)", async () => {
    const t = await setup()
    try {
      const launch = addFixture(t.chain, "tsunami-launch-gm")
      const grad = addFixture(t.chain, "tsunami-graduation-gm")
      const token = grad.curves[0]!.token
      // No Riptide token has graduated: a vault inventory appears at the graduation block only.
      t.chain.balances.set(`${token}:${RIPTIDE_VAULT}`, (b) =>
        b >= grad.blockNumber ? 3n * 10n ** 26n : 0n,
      )
      const batch = await t.batchOf(grad.blockNumber, launch.blockNumber)
      expect(batch.bonds).toEqual([
        { token, block: grad.blockNumber, totalSupply: 7n * 10n ** 26n },
      ])
      expect(t.pools.marks(token)?.totalSupply).toBe(7n * 10n ** 26n)
      expect(t.chain.balanceReads).toContain(grad.blockNumber)
    } finally {
      await t.sql.end()
    }
  })

  it("after reload, the pool's market cap uses the migration supply", async () => {
    const t = await setup()
    try {
      const launch = addFixture(t.chain, "tsunami-launch-gm")
      const grad = addFixture(t.chain, "tsunami-graduation-gm")
      const token = grad.curves[0]!.token
      t.chain.balances.set(`${token}:${RIPTIDE_VAULT}`, (b) =>
        b >= grad.blockNumber ? 3n * 10n ** 26n : 0n,
      )
      await t.ingestSpan(grad.blockNumber, launch.blockNumber)
      expect(
        (
          await t.sql`select total_supply::text, phase from indexer.tokens where address = ${token}`
        )[0],
      ).toEqual({ total_supply: String(7n * 10n ** 26n), phase: "bonded" })
      await t.inkypump.reload()
      expect(t.pools.marks(token)?.totalSupply).toBe(7n * 10n ** 26n)
      expect(t.pools.byId(GM_POOL)?.poolManager).toBe(CALAMARI_POOL_MANAGER)
    } finally {
      await t.sql.end()
    }
  })

  it("rollback below the migration removes the pool, un-bonds the token and restores its supply", async () => {
    const t = await setup()
    try {
      const launch = addFixture(t.chain, "tsunami-launch-gm")
      const grad = addFixture(t.chain, "tsunami-graduation-gm")
      const token = grad.curves[0]!.token
      t.chain.balances.set(`${token}:${RIPTIDE_VAULT}`, (b) =>
        b >= grad.blockNumber ? 3n * 10n ** 26n : 0n,
      )
      await t.ingestSpan(grad.blockNumber, launch.blockNumber)
      expect(await t.sql`select pool_id from indexer.pools`).toHaveLength(1)
      // At the fork the curve was still open and the vault held nothing.
      t.chain.supplies.set(token, 10n ** 27n)
      t.chain.tsunamiCurves.set(grad.curves[0]!.curve, launch.curves[0]!.state)
      await t.rollback(grad.blockNumber - 1n)
      expect(await t.sql`select pool_id from indexer.pools`).toEqual([])
      expect(
        (
          await t.sql`select phase, bonded_block, total_supply::text from indexer.tokens where address = ${token}`
        )[0],
      ).toEqual({ phase: "curve", bonded_block: null, total_supply: String(10n ** 27n) })
      expect(t.chain.balanceReads).toContain(grad.blockNumber - 1n)
    } finally {
      await t.sql.end()
    }
  })
})

describe("Tsunami pool moves", () => {
  /** Launch, graduation, the move and the first swap in the destination pool, as one span. */
  async function movedScenario(t: Awaited<ReturnType<typeof setup>>) {
    const launch = addFixture(t.chain, "tsunami-launch-pool-moved")
    const grad = addFixture(t.chain, "tsunami-graduation-moved")
    const move = addFixture(t.chain, "tsunami-pool-move")
    const swap = addCalamari(t.chain, "calamari-swap-moved")
    return { launch, grad, move, swap }
  }

  it("a pool move registers the destination pool, and a destination swap in the same span is indexed", async () => {
    const t = await setup({ fetch: metadataFetch({}) })
    try {
      const { launch, move, swap } = await movedScenario(t)
      const { tsunami, swaps } = await t.span(swap.blockNumber, launch.blockNumber)
      expect(tsunami.pools.map((p) => p.poolId)).toEqual([MOVE_SOURCE_POOL, MOVE_DESTINATION_POOL])
      expect(tsunami.pools[1]).toMatchObject({
        token: tsunami.pools[0]?.token,
        poolManager: CALAMARI_POOL_MANAGER,
        quoteAsset: ETH,
        tokenIsCurrency0: false,
        createdBlock: move.blockNumber,
      })
      // The move emits no event of its own.
      expect(tsunami.events.map((e) => e.event.type)).toEqual([
        "launchpad.launch",
        "launchpad.trade",
        "launchpad.trade",
        "launchpad.bond",
      ])
      expect(swaps.events).toHaveLength(1)
      expect(swaps.events[0]?.event).toMatchObject({
        type: "launchpad.swap",
        poolId: MOVE_DESTINATION_POOL,
        poolManager: CALAMARI_POOL_MANAGER,
        supply: String(10n ** 27n),
      })
      const moved = swaps.events[0]?.event
      if (moved?.type !== "launchpad.swap") throw new Error("expected a swap")
      expect(BigInt(moved.marketCap)).toBeGreaterThan(0n)
      expect(t.pools.byId(MOVE_SOURCE_POOL)).toBeDefined()
    } finally {
      await t.sql.end()
    }
  })

  it("the CreatorPoolMigrated emitter is the launched curve", async () => {
    const t = await setup({ fetch: metadataFetch({}) })
    try {
      const { launch, move } = await movedScenario(t)
      const moved = move.logs.find((l) => l.topics[0] === TSUNAMI_TOPICS.poolMoved)
      expect(moved?.address).toBe(launch.curves[0]?.curve)
    } finally {
      await t.sql.end()
    }
  })

  it("a pool move from an unknown source pool is ignored with one warning", async () => {
    const t = await setup()
    try {
      const f = loadTsunamiFixture("tsunami-launch-pool-moved")
      const c = f.curves[0]!
      // The curve and token are known, but no pool was ever registered for them.
      await seedToken(t.sql, { curve: c.curve, token: c.token })
      await t.source.reload()
      const move = addFixture(t.chain, "tsunami-pool-move")
      const batch = await t.batchOf(move.blockNumber, move.blockNumber)
      expect(batch.pools).toEqual([])
      expect(
        t.warnings.filter((w) => w.msg === "pool move from an unregistered pool"),
      ).toHaveLength(1)
      // A second move log from the same curve adds no second warning.
      const again = await t.batchOf(move.blockNumber, move.blockNumber)
      expect(again.pools).toEqual([])
      expect(
        t.warnings.filter((w) => w.msg === "pool move from an unregistered pool"),
      ).toHaveLength(1)
    } finally {
      await t.sql.end()
    }
  })

  it("a pool move naming another token's pool as its source is ignored (synthetic)", async () => {
    const t = await setup()
    try {
      const f = loadTsunamiFixture("tsunami-launch-pool-moved")
      const c = f.curves[0]!
      await seedToken(t.sql, { curve: c.curve, token: c.token })
      await t.source.reload()
      // The source pool exists, but it belongs to a different token.
      t.pools.add(
        {
          poolId: MOVE_SOURCE_POOL,
          poolManager: CALAMARI_POOL_MANAGER,
          token: "0x00000000000000000000000000000000000000ee",
          launchId: tsunamiLaunchId(c.curve),
          launchpad: "tsunami",
          quoteAsset: ETH,
          tokenIsCurrency0: false,
          createdBlock: 1n,
        },
        10n ** 27n,
      )
      const move = addFixture(t.chain, "tsunami-pool-move")
      const batch = await t.batchOf(move.blockNumber, move.blockNumber)
      expect(batch.pools).toEqual([])
      expect(t.pools.byId(MOVE_DESTINATION_POOL)).toBeUndefined()
      expect(
        t.warnings.filter((w) => w.msg === "pool move from an unregistered pool"),
      ).toHaveLength(1)
    } finally {
      await t.sql.end()
    }
  })

  it("a pool move from a contract that is not a launched curve is ignored", async () => {
    const t = await setup()
    try {
      const move = addFixture(t.chain, "tsunami-pool-move")
      const batch = await t.batchOf(move.blockNumber, move.blockNumber)
      expect(batch.pools).toEqual([])
      expect(unknownWarnings(t.warnings)).toHaveLength(1)
    } finally {
      await t.sql.end()
    }
  })

  it("rollback below a pool move removes only the destination pool", async () => {
    const t = await setup({ fetch: metadataFetch({}) })
    try {
      const { launch, grad, move, swap } = await movedScenario(t)
      await t.ingestSpan(swap.blockNumber, launch.blockNumber)
      expect(
        (await t.sql`select pool_id from indexer.pools order by created_block`).map(
          (r) => r.pool_id,
        ),
      ).toEqual([MOVE_SOURCE_POOL, MOVE_DESTINATION_POOL])
      t.chain.tsunamiCurves.set(grad.curves[0]!.curve, grad.curves[0]!.state)
      await t.rollback(move.blockNumber - 1n)
      expect((await t.sql`select pool_id from indexer.pools`).map((r) => r.pool_id)).toEqual([
        MOVE_SOURCE_POOL,
      ])
      expect(
        (await t.sql`select phase from indexer.tokens where address = ${grad.curves[0]!.token}`)[0],
      ).toEqual({ phase: "bonded" })
    } finally {
      await t.sql.end()
    }
  })
})

describe("Tsunami backfill reads", () => {
  const LAUNCHES = [
    "tsunami-launch-riptide",
    "tsunami-launch-gm",
    "tsunami-launch-usdc",
    "tsunami-launch-usdc-buyer",
    "tsunami-launch-pool-moved",
  ] as const

  /** Everything the burst has: launches, curve trades, a graduation and the pool's first swap. */
  function burst(chain: FakeChain) {
    const fixtures = [
      addFixture(chain, "tsunami-launch-riptide"),
      addFixture(chain, "tsunami-launch-gm"),
      addFixture(chain, "tsunami-launch-usdc-buyer"),
      addFixture(chain, "tsunami-usdc-buy"),
      addFixture(chain, "tsunami-graduation-gm"),
    ]
    const first = addCalamari(chain, "calamari-swap-gm-first")
    const to = [...fixtures.map((f) => f.blockNumber), first.blockNumber].reduce((a, b) =>
      a > b ? a : b,
    )
    return { to }
  }

  /** The last reads to finish are the first blocks', so a reader that took them in completion order would mix blocks up. */
  const reverseDelays = (chain: FakeChain, blocks: bigint[]) => {
    const order = [...blocks].sort((a, b) => (a < b ? -1 : 1))
    chain.sendersDelayMs = (n) => (order.length - order.indexOf(n)) * 3
    chain.supplyDelayMs = (n) => (order.length - order.indexOf(n)) * 3
  }

  /** `count` trades on the USDC curve, each in its own later block. */
  function manyTrades(chain: FakeChain, count: number) {
    addFixture(chain, "tsunami-launch-usdc-buyer")
    const trade = addFixture(chain, "tsunami-usdc-buy")
    const blocks: bigint[] = []
    for (let i = 0; i < count; i++) {
      const block = trade.blockNumber + 10n + BigInt(i)
      const tx = pad(toHex(0xfeed00 + i), { size: 32 }) as Hash
      for (const l of trade.logs) chain.add({ ...l, blockNumber: block, transactionHash: tx })
      chain.senders.set(block, {
        hash: chain.hashOf(block),
        senders: new Map([[tx, trade.sender]]),
      })
      blocks.push(block)
    }
    return { blocks, to: blocks[blocks.length - 1]! }
  }

  const copyOfRows = async (sql: Sql) => ({
    events:
      await sql`select type, entity, payload, block, block_hash, tx_hash, log_index, confirmed from indexer.events order by block, log_index, type`,
    tokens: await sql`select * from indexer.tokens order by address`,
    trades: await sql`select * from indexer.trades order by block, tx_hash, log_index`,
    pools: await sql`select * from indexer.pools order by pool_id`,
    curve: await sql`select * from indexer.curve_state order by token`,
  })

  it("a backfill span gives the same batch with 4 reads in flight as with 1", async () => {
    const batches = []
    const widest = []
    for (const blockReads of [1, undefined]) {
      const t = await setup({ blockReads })
      try {
        const { to } = burst(t.chain)
        reverseDelays(t.chain, [...t.chain.senders.keys()])
        batches.push(await t.span(to))
        widest.push(t.chain.maxSendersInFlight)
      } finally {
        await t.sql.end()
      }
    }
    expect(widest).toEqual([1, 4])
    expect(batches[0]!.tsunami.events.length).toBeGreaterThan(5)
    expect(batches[0]!.swaps.events).toHaveLength(1)
    expect(batches[1]).toEqual(batches[0])
  })

  it("the same span written twice, with 1 and with 4 reads in flight, leaves identical rows", async () => {
    const written = []
    for (const blockReads of [1, undefined]) {
      const t = await setup({ blockReads })
      try {
        const { to } = burst(t.chain)
        reverseDelays(t.chain, [...t.chain.senders.keys()])
        await t.ingestSpan(to)
        written.push(await copyOfRows(t.sql))
      } finally {
        await t.sql.end()
      }
    }
    expect(written[0]!.events.length).toBeGreaterThan(5)
    expect(written[0]!.trades.length).toBeGreaterThan(2)
    const strip = <T extends Record<string, unknown>>(rows: T[]) =>
      rows.map(({ created_at: _a, updated_at: _b, ...rest }) => rest)
    expect(strip(written[1]!.tokens)).toEqual(strip(written[0]!.tokens))
    expect(strip(written[1]!.trades)).toEqual(strip(written[0]!.trades))
    expect(strip(written[1]!.pools)).toEqual(strip(written[0]!.pools))
    expect(strip(written[1]!.curve)).toEqual(strip(written[0]!.curve))
    expect(written[1]!.events).toEqual(written[0]!.events)
  })

  it("a backfill span reads each block with Tsunami logs once, at most 4 at a time", async () => {
    const t = await setup()
    try {
      const { blocks, to } = manyTrades(t.chain, 24)
      reverseDelays(t.chain, blocks)
      const batch = await t.batchOf(to)
      const tsunamiBlocks = batch.blocks.length
      expect(tsunamiBlocks).toBeGreaterThanOrEqual(25)
      expect(t.chain.getBlockSendersCalls).toBe(tsunamiBlocks)
      expect(new Set(t.chain.sendersOrder).size).toBe(tsunamiBlocks)
      expect(t.chain.maxSendersInFlight).toBe(4)
    } finally {
      await t.sql.end()
    }
  })

  it("a backfill span reads launch supplies at most 4 blocks at a time", async () => {
    const t = await setup()
    try {
      const fixtures = LAUNCHES.map((name) => addFixture(t.chain, name))
      const launchBlocks = new Set(fixtures.map((f) => f.blockNumber))
      expect(launchBlocks.size).toBe(LAUNCHES.length)
      t.chain.supplyDelayMs = () => 5
      const to = fixtures.map((f) => f.blockNumber).reduce((a, b) => (a > b ? a : b))
      await t.batchOf(to)
      expect(t.chain.maxSupplyInFlight).toBe(4)
      expect(t.chain.supplyReads.map((r) => r.block).sort()).toEqual([...launchBlocks].sort())
      expect(t.chain.balanceReads.sort()).toEqual([...launchBlocks].sort())
    } finally {
      await t.sql.end()
    }
  })

  it("a failed supply read fails the span at the first launch block that failed, and starts no later one", async () => {
    for (const live of [true, false]) {
      const t = await setup({ live })
      try {
        const fixtures = LAUNCHES.map((name) => addFixture(t.chain, name))
        const blocks = fixtures.map((f) => f.blockNumber).sort((a, b) => (a < b ? -1 : 1))
        const to = blocks[blocks.length - 1]!
        const read = t.chain.readTotalSupplies.bind(t.chain)
        t.chain.readTotalSupplies = async (tokens, block) => {
          if (block === blocks[1]) throw new Error(`supply ${block}`)
          if (block === blocks[3]) throw new Error(`supply ${block}`)
          return read(tokens, block)
        }
        await expect(t.batchOf(to)).rejects.toThrow(`supply ${blocks[1]}`)
        if (live) expect(t.chain.supplyReads.map((r) => r.block)).toEqual([blocks[0]])
        else expect(t.chain.supplyReads.map((r) => r.block)).not.toContain(blocks[4])
      } finally {
        await t.sql.end()
      }
    }
  })

  it("a backfill span starts metadata fetches before its block and supply reads finish", async () => {
    const times = {
      firstFetch: Number.POSITIVE_INFINITY,
      lastBlockRead: 0,
      firstSupplyRead: Number.POSITIVE_INFINITY,
    }
    const base = metadataFetch()
    const fetched: Fetch = (async (url: string) => {
      times.firstFetch = Math.min(times.firstFetch, performance.now())
      return base(url)
    }) as unknown as Fetch
    const t = await setup({ fetch: fetched })
    try {
      const { to } = manyTrades(t.chain, 10)
      addFixture(t.chain, "tsunami-launch-gm")
      const read = t.chain.getBlockSenders.bind(t.chain)
      t.chain.getBlockSenders = async (n) => {
        const r = await read(n)
        times.lastBlockRead = performance.now()
        return r
      }
      const supplies = t.chain.readTotalSupplies.bind(t.chain)
      t.chain.readTotalSupplies = async (tokens, block) => {
        const r = await supplies(tokens, block)
        times.firstSupplyRead = Math.min(times.firstSupplyRead, performance.now())
        return r
      }
      t.chain.sendersDelayMs = () => 40
      t.chain.supplyDelayMs = () => 40
      await t.batchOf(to)
      expect(times.firstFetch).toBeLessThan(times.lastBlockRead)
      expect(times.firstFetch).toBeLessThan(times.firstSupplyRead)
    } finally {
      await t.sql.end()
    }
  })

  it("the live tick keeps its read order: supplies, then metadata, then each block in order, one at a time", async () => {
    const order: string[] = []
    const base = metadataFetch()
    const fetched: Fetch = (async (url: string) => {
      order.push("metadata")
      return base(url)
    }) as unknown as Fetch
    const t = await setup({ fetch: fetched, live: true })
    try {
      const { blocks, to } = manyTrades(t.chain, 6)
      addFixture(t.chain, "tsunami-launch-gm")
      const supplies = t.chain.readTotalSupplies.bind(t.chain)
      t.chain.readTotalSupplies = async (tokens, block) => {
        order.push("supply")
        return supplies(tokens, block)
      }
      const read = t.chain.getBlockSenders.bind(t.chain)
      t.chain.getBlockSenders = async (n) => {
        order.push("block")
        return read(n)
      }
      t.chain.sendersDelayMs = (n) => Number(blocks.length - blocks.indexOf(n)) * 2
      t.chain.supplyDelayMs = () => 3
      await t.batchOf(to)
      const kinds = order.filter((k, i) => k !== order[i - 1])
      expect(kinds).toEqual(["supply", "metadata", "block"])
      expect(t.chain.maxSendersInFlight).toBe(1)
      expect(t.chain.maxSupplyInFlight).toBe(1)
      expect(t.chain.sendersOrder).toEqual(
        [...t.chain.sendersOrder].sort((a, b) => (a < b ? -1 : 1)),
      )
    } finally {
      await t.sql.end()
    }
  })
})
