import { readFileSync } from "node:fs"
import type { Sql } from "@ink-indexer/db"
import { resetDb, workerDatabaseUrl } from "@ink-indexer/db/testing"
import {
  CALAMARI_POOL_MANAGER,
  type ChainLog,
  INITIALIZE_TOPIC,
  UNISWAP_V4_POOL_MANAGER,
} from "@ink-indexer/sdk"
import { type Address, encodeAbiParameters, type Hash, pad, parseAbiParameters, toHex } from "viem"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { swapLog } from "../../../packages/sdk/test/builders"
import { type HookitFixtureName, loadHookitFixture } from "../../../packages/sdk/test/fixtures"
import { Indexer } from "../src/loop"
import { PoolRegistry } from "../src/sources/pools"
import type { BackfillSource, Source } from "../src/sources/source"
import { v4Source } from "../src/sources/v4/index"
import { SETTLE_BLOCKS, TIMESTAMP_OFFSET, v4TotalsSource } from "../src/sources/v4/totals"
import { createStore } from "../src/store"
import { FakeChain } from "./fake-chain"
import { addFixture, poolsOfLaunch } from "./hookit-scenario"

let sql: Sql
beforeEach(async () => {
  sql = await resetDb(workerDatabaseUrl())
})
afterEach(() => sql.end())

/** The first block of a UTC hour. */
const HOUR = (BigInt(65_000_000) + TIMESTAMP_OFFSET) / 3600n + 1n
const start = (hour: bigint) => hour * 3600n - TIMESTAMP_OFFSET
const H0 = start(HOUR)
const H1 = start(HOUR + 1n)
const H2 = start(HOUR + 2n)
const iso = (hour: bigint) => new Date(Number(hour) * 3_600_000).toISOString()

const POOL = `0x${"ab".repeat(32)}` as Hash
const HOOK: Address = "0x00000000000000000000000000000000000000c1"
const ROUTER: Address = "0x00000000000000000000000000000000000000f1"
const A: Address = "0x00000000000000000000000000000000000000a1"
const B: Address = "0x00000000000000000000000000000000000000b1"

let txs = 0
const nextTx = () => pad(toHex(0xfee000 + ++txs), { size: 32 }) as Hash

function initialize(
  chain: FakeChain,
  a: { block: bigint; pool?: Hash; manager?: Address; hook?: Address; logIndex?: number },
) {
  chain.add({
    address: a.manager ?? UNISWAP_V4_POOL_MANAGER,
    topics: [INITIALIZE_TOPIC, a.pool ?? POOL, pad(A), pad(B)],
    data: encodeAbiParameters(parseAbiParameters("uint24, int24, address, uint160, int24"), [
      0,
      60,
      a.hook ?? HOOK,
      1n << 96n,
      0,
    ]),
    blockNumber: a.block,
    blockHash: chain.hashOf(a.block),
    transactionHash: nextTx(),
    logIndex: a.logIndex ?? 0,
  })
}

/** `side` 0 pays currency0 for currency1; side 1 the other way. */
function swap(
  chain: FakeChain,
  a: {
    block: bigint
    price: bigint
    side?: 0 | 1
    pool?: Hash
    manager?: Address
    sender?: Address
    paid?: bigint
    got?: bigint
    logIndex?: number
  },
) {
  const paid = a.paid ?? 100n
  const got = a.got ?? 7n
  const log = swapLog(
    {
      poolId: a.pool ?? POOL,
      sender: a.sender ?? ROUTER,
      amount0: a.side === 1 ? got : -paid,
      amount1: a.side === 1 ? -paid : got,
      sqrtPriceX96: a.price,
      liquidity: 1n,
    },
    { blockNumber: a.block, transactionHash: nextTx(), logIndex: a.logIndex ?? 1 },
  )
  chain.add({ ...log, address: a.manager ?? UNISWAP_V4_POOL_MANAGER })
}

function indexer(chain: FakeChain, sources: Source[] = [v4TotalsSource({ logger: () => {} })]) {
  return new Indexer({ chain, store: createStore(sql), logger: () => {}, sources })
}

async function backfill(chain: FakeChain, from: bigint, to: bigint, only?: BackfillSource[]) {
  const idx = indexer(chain)
  await idx.init()
  await idx.backfill(from, to, only)
}

/** Ticks the live loop once at `head`. A fresh database starts at `from` through a cursor. */
async function seedCursor(chain: FakeChain, block: bigint) {
  await createStore(sql).writeBatch([], [], {
    cursor: { block, hash: chain.hashOf(block) },
    head: block,
  })
}

async function tickTo(chain: FakeChain, idx: Indexer, head: bigint) {
  chain.head = head
  await idx.tick()
}

type Row = Record<
  | "manager"
  | "pool_id"
  | "open"
  | "high"
  | "low"
  | "close"
  | "n0"
  | "in0"
  | "out0"
  | "n1"
  | "in1"
  | "out1",
  string
>
const read = (table: "v4_pool_hours" | "v4_pool_hours_all") =>
  sql<(Row & { hour: Date })[]>`
    select manager, pool_id, hour, open::text, high::text, low::text, close::text,
      zero_for_one_swaps::text as n0, zero_for_one_in::text as in0, zero_for_one_out::text as out0,
      one_for_zero_swaps::text as n1, one_for_zero_in::text as in1, one_for_zero_out::text as out1
    from ${sql(`indexer.${table}`)} order by manager, pool_id, hour`
const hours = async (table: "v4_pool_hours" | "v4_pool_hours_all" = "v4_pool_hours") =>
  (await read(table)).map((r): Row & { hour: string } => ({ ...r, hour: r.hour.toISOString() }))
const count = async (table: string) =>
  Number((await sql`select count(*)::int as n from ${sql(`indexer.${table}`)}`)[0]!.n)

/** A pool made at the start of HOUR with four swaps in it: two sells of currency0, one of currency1, one by the hook. */
function oneHour(chain: FakeChain) {
  initialize(chain, { block: H0 })
  swap(chain, { block: H0 + 10n, price: 500n, paid: 100n, got: 7n })
  swap(chain, { block: H0 + 20n, price: 900n, paid: 200n, got: 9n, side: 1 })
  swap(chain, { block: H0 + 30n, price: 100n, sender: HOOK, paid: 1_000_000n })
  swap(chain, { block: H1 - 1n, price: 600n, paid: 300n, got: 11n })
}

const ONE_HOUR = {
  manager: UNISWAP_V4_POOL_MANAGER,
  pool_id: POOL,
  hour: iso(HOUR),
  open: "500",
  high: "900",
  low: "100",
  close: "600",
  n0: "2",
  in0: "400",
  out0: "18",
  n1: "1",
  in1: "200",
  out1: "9",
}

describe("v4 hourly totals", () => {
  it("stores the pool and one row per hour; the hook's swap moves the price only (synthetic)", async () => {
    const chain = new FakeChain(H1 + SETTLE_BLOCKS)
    oneHour(chain)
    await backfill(chain, H0, H1 + SETTLE_BLOCKS)
    expect(await hours()).toEqual([ONE_HOUR])
    expect(await hours("v4_pool_hours_all")).toEqual([ONE_HOUR])
    expect(await count("v4_swaps")).toBe(0)
    const [pool] = await sql`select currency0, currency1, hook, block::text from indexer.v4_pools`
    expect(pool).toEqual({ currency0: A, currency1: B, hook: HOOK, block: H0.toString() })
  })

  it("reads no block senders and no token state (synthetic)", async () => {
    const chain = new FakeChain(H1 + SETTLE_BLOCKS)
    oneHour(chain)
    await backfill(chain, H0, H1 + SETTLE_BLOCKS)
    expect(chain.getBlockSendersCalls).toBe(0)
    expect(chain.readBalancesCalls).toBe(0)
    expect(chain.getBlockCalls).toEqual([])
  })

  it("writes an hour once it is past reorg depth, and shows it before that (synthetic)", async () => {
    const chain = new FakeChain(H0)
    oneHour(chain)
    await seedCursor(chain, H0 - 1n)
    const idx = indexer(chain)
    await idx.init()
    await tickTo(chain, idx, H1 + SETTLE_BLOCKS - 2n)
    expect(await hours()).toEqual([])
    expect(await hours("v4_pool_hours_all")).toEqual([ONE_HOUR])
    expect(await count("v4_swaps")).toBe(4)
    await tickTo(chain, idx, H1 + SETTLE_BLOCKS)
    expect(await hours()).toEqual([ONE_HOUR])
    expect(await count("v4_swaps")).toBe(0)
  })

  it("does not write an hour from part of its swaps (synthetic)", async () => {
    const chain = new FakeChain(H2 + SETTLE_BLOCKS)
    oneHour(chain)
    await backfill(chain, H0 + 25n, H2 + SETTLE_BLOCKS)
    expect(await hours()).toEqual([])
    await backfill(chain, H0, H0 + 24n)
    expect(await hours()).toEqual([ONE_HOUR])
    expect(await count("v4_swaps")).toBe(0)
  })

  it("gives the same rows when the same backfill runs twice, or again over part of an hour (synthetic)", async () => {
    const chain = new FakeChain(H2)
    oneHour(chain)
    await backfill(chain, H0, H2)
    await backfill(chain, H0, H2)
    await backfill(chain, H0 + 25n, H2)
    expect(await hours("v4_pool_hours_all")).toEqual([ONE_HOUR])
    expect(await count("v4_swaps")).toBe(0)
  })

  it("completes the hour a backfill and the live loop share (synthetic)", async () => {
    const chain = new FakeChain(H0 + 25n)
    oneHour(chain)
    await seedCursor(chain, H0 + 25n)
    const live = indexer(chain)
    await live.init()
    await tickTo(chain, live, H1 + 5n)
    expect(await hours()).toEqual([])
    await backfill(chain, H0, H0 + 40n)
    await tickTo(chain, live, H1 + SETTLE_BLOCKS)
    expect(await hours()).toEqual([ONE_HOUR])
  })

  it("keeps a half-read hour across a restart (synthetic)", async () => {
    const chain = new FakeChain(H0)
    oneHour(chain)
    await seedCursor(chain, H0 - 1n)
    const first = indexer(chain)
    await first.init()
    await tickTo(chain, first, H0 + 25n)
    const second = indexer(chain)
    await second.init()
    await tickTo(chain, second, H1 + SETTLE_BLOCKS)
    expect(await hours()).toEqual([ONE_HOUR])
  })

  it.each([
    ["inside an hour", H1 - 100n, H1 - 1n],
    ["across two hours", H1 - 100n, H1 + 50n],
  ])("replaces the swaps a reorg removed, %s (synthetic)", async (_name, fork, head) => {
    const chain = new FakeChain(H0)
    initialize(chain, { block: H0 })
    swap(chain, { block: H0 + 10n, price: 500n, paid: 100n })
    swap(chain, { block: fork + 1n, price: 9_999n, paid: 5_000n })
    if (head >= H1) swap(chain, { block: H1 + 10n, price: 8_888n, paid: 6_000n })
    await seedCursor(chain, H0 - 1n)
    const idx = indexer(chain)
    await idx.init()
    await tickTo(chain, idx, fork)
    await tickTo(chain, idx, head)
    chain.reorg(fork + 1n)
    swap(chain, { block: fork + 2n, price: 400n, paid: 3n })
    initialize(chain, { block: fork + 3n, pool: `0x${"cd".repeat(32)}` })
    await tickTo(chain, idx, head)
    await tickTo(chain, idx, H1 + SETTLE_BLOCKS)
    expect(await hours("v4_pool_hours_all")).toEqual([
      expect.objectContaining({ high: "500", low: "400", close: "400", n0: "2", in0: "103" }),
    ])
    expect(await count("v4_pools")).toBe(2)
  })

  it("drops a pool created above the fork (synthetic)", async () => {
    const chain = new FakeChain(H0)
    initialize(chain, { block: H0 + 20n })
    await seedCursor(chain, H0 - 1n)
    const idx = indexer(chain)
    await idx.init()
    await tickTo(chain, idx, H0 + 10n)
    await tickTo(chain, idx, H0 + 30n)
    expect(await count("v4_pools")).toBe(1)
    chain.reorg(H0 + 15n)
    await tickTo(chain, idx, H0 + 31n)
    expect(await count("v4_pools")).toBe(0)
  })

  it("counts rolled-back blocks as unread until they are read again (synthetic)", async () => {
    const chain = new FakeChain(H0)
    initialize(chain, { block: H0 })
    swap(chain, { block: H0 + 100n, price: 500n })
    await seedCursor(chain, H0 - 1n)
    const idx = indexer(chain)
    await idx.init()
    await tickTo(chain, idx, H0 + 200n)
    const source = v4TotalsSource({ logger: () => {} })
    await createStore(sql).rollback(H0 + 50n, chain.hashOf(H0 + 50n), [
      (tx) => source.rollback(tx, H0 + 50n, null),
    ])
    // Blocks above the fork are not read again here, so the hour is still incomplete.
    chain.head = H1 + SETTLE_BLOCKS
    await backfill(chain, H0 + 201n, H1 + SETTLE_BLOCKS)
    expect(await count("v4_hours_done")).toBe(0)
  })

  it("keeps the same pool id of the two managers apart (synthetic)", async () => {
    const chain = new FakeChain(H1 + SETTLE_BLOCKS)
    initialize(chain, { block: H0 })
    initialize(chain, { block: H0, manager: CALAMARI_POOL_MANAGER, logIndex: 1 })
    swap(chain, { block: H0 + 1n, price: 500n })
    swap(chain, { block: H0 + 2n, price: 700n, manager: CALAMARI_POOL_MANAGER })
    await backfill(chain, H0, H1 + SETTLE_BLOCKS)
    expect((await hours()).map((r) => [r.manager, r.close, r.n0])).toEqual([
      [UNISWAP_V4_POOL_MANAGER, "500", "1"],
      [CALAMARI_POOL_MANAGER, "700", "1"],
    ])
  })

  it("holds the swaps of a pool not read yet until its creation is read (synthetic)", async () => {
    const chain = new FakeChain(H2)
    // The pool was made before the range the swaps are read over.
    initialize(chain, { block: H0 - 50n })
    swap(chain, { block: H0 + 10n, price: 500n })
    swap(chain, { block: H0 + 20n, price: 100n, sender: HOOK })
    await backfill(chain, H0, H1 + SETTLE_BLOCKS)
    expect(await hours("v4_pool_hours_all")).toEqual([])
    expect(await count("v4_swaps")).toBe(2)
    await backfill(chain, H0 - 100n, H0 - 1n, ["v4-pools"])
    expect((await hours()).map((r) => [r.close, r.n0])).toEqual([["100", "1"]])
    expect(await count("v4_swaps")).toBe(0)
  })

  it("v4-pools reads only creations and counts no hour as read (synthetic)", async () => {
    const chain = new FakeChain(H2)
    oneHour(chain)
    await backfill(chain, H0, H2, ["v4-pools"])
    expect(await count("v4_pools")).toBe(1)
    expect(await count("v4_swaps")).toBe(0)
    expect(await count("v4_covered")).toBe(0)
    expect(await hours("v4_pool_hours_all")).toEqual([])
  })

  const covered = async () =>
    await sql`select from_block::text as "from", to_block::text as "to" from indexer.v4_covered`

  it("stores nothing above the live cursor, where no rollback would reach it (synthetic)", async () => {
    const N = H0 + 100n
    const chain = new FakeChain(N + 3n)
    initialize(chain, { block: H0 })
    initialize(chain, { block: N + 1n, pool: `0x${"cd".repeat(32)}` })
    swap(chain, { block: N + 2n, price: 9_999n, paid: 5_000n })
    await seedCursor(chain, N)
    await backfill(chain, N + 2n, N + 3n)
    expect(await covered()).toEqual([])
    await backfill(chain, H0, N + 3n)
    expect([await count("v4_pools"), await count("v4_swaps")]).toEqual([1, 0])
    expect(await covered()).toEqual([{ from: H0.toString(), to: N.toString() }])
    await backfill(chain, N + 1n, N + 3n)
    expect(await covered()).toEqual([{ from: H0.toString(), to: N.toString() }])
    chain.reorg(N + 2n)
    swap(chain, { block: N + 2n, price: 400n, paid: 3n })
    const idx = indexer(chain)
    await idx.init()
    await tickTo(chain, idx, N + 3n)
    expect(await hours("v4_pool_hours_all")).toEqual([
      expect.objectContaining({ open: "400", high: "400", n0: "1", in0: "3" }),
    ])
  })

  it.each([
    ["at the live cursor", H0 + 100n],
    ["below the live cursor", H0 + 200n],
    ["with no cursor", null],
  ])("stores the whole range of a backfill %s (synthetic)", async (_name, cursor) => {
    const chain = new FakeChain(H0 + 200n)
    initialize(chain, { block: H0 })
    swap(chain, { block: H0 + 100n, price: 500n })
    if (cursor !== null) await seedCursor(chain, cursor)
    await backfill(chain, H0, H0 + 100n)
    expect([await count("v4_pools"), await count("v4_swaps")]).toEqual([1, 1])
    expect(await covered()).toEqual([{ from: H0.toString(), to: (H0 + 100n).toString() }])
  })

  it("adds no eth_getLogs request beside the v4 source", async () => {
    const requests = async (withTotals: boolean) => {
      sql = await resetDb(workerDatabaseUrl())
      const chain = new FakeChain(H0 + 100n)
      const v4 = v4Source({ sql, chain, logger: () => {}, pools: new PoolRegistry() })
      const sources: Source[] = withTotals ? [v4, v4TotalsSource({ logger: () => {} })] : [v4]
      const idx = indexer(chain, sources)
      await idx.init()
      await idx.backfill(H0, H0 + 100n)
      return chain.getLogsCalls.length
    }
    await sql.end()
    const without = await requests(false)
    await sql.end()
    expect(await requests(true)).toBe(without)
  })
})

describe("v4 hourly totals on recorded swaps", () => {
  const HKT_TOKEN = "0xcf010ba185fd6ee6027b141e2c32614d673f8258"
  const HKT_POOL = "0xdc2f8c6d0a436fd2fb35c1003caf4acb25da7b58bd1475c7039917a30cb3ad59"
  const HKT: HookitFixtureName[] = [
    "hookit-hkt-launch",
    "hookit-hkt-first-swap",
    "hookit-hkt-sell",
    "hookit-hkt-buyback",
  ]

  it("counts and sums HKT's swaps as the v4 source writes them to trades", async () => {
    const fixtures = HKT.map(loadHookitFixture)
    const blocks = fixtures.map((f) => f.blockNumber).sort((a, b) => Number(a - b))
    const from = start((blocks[0]! + TIMESTAMP_OFFSET) / 3600n)
    const to = blocks.at(-1)! + 7_200n
    const chain = new FakeChain(to)
    chain.maxSpan = to - from + 1n
    for (const f of fixtures) addFixture(chain, f)
    await backfill(chain, from, to)

    const pools = new PoolRegistry()
    for (const p of poolsOfLaunch("hookit-hkt-launch")) pools.add(p, 10n ** 27n, from)
    pools.setDead(HKT_TOKEN, 0n, to)
    const v4 = v4Source({ sql: {} as Sql, chain, logger: () => {}, pools })
    const { trades } = await v4.process(
      v4.filters().map((f) => (f ? chain.logsIn(from, to, f) : [])),
      { toBlock: to, live: false },
    )
    const mine = trades.filter((t) => t.poolId === HKT_POOL)
    expect(mine.length).toBeGreaterThan(2)
    const [{ currency0 }] = (await sql`
      select currency0 from indexer.v4_pools where pool_id = ${HKT_POOL}`) as unknown as [
      { currency0: string },
    ]
    // A buy pays the quote currency and receives the token.
    const zeroForOne = (side: string) => (side === "buy") !== (currency0 === HKT_TOKEN)
    const expected = (dir: boolean) => {
      const t = mine.filter((x) => zeroForOne(x.side) === dir)
      return [
        t.length.toString(),
        t.reduce((a, x) => a + x.amountIn, 0n).toString(),
        t.reduce((a, x) => a + x.amountOut, 0n).toString(),
      ]
    }
    const rows = (await read("v4_pool_hours_all")).filter((r) => r.pool_id === HKT_POOL)
    const total = (n: string, i: string, o: string) =>
      [n, i, o].map((k) => rows.reduce((a, r) => a + BigInt(r[k as keyof Row]), 0n).toString())
    expect(total("n0", "in0", "out0")).toEqual(expected(true))
    expect(total("n1", "in1", "out1")).toEqual(expected(false))
  })

  it.each([
    ["MIM", "v4-pool-mim"],
    ["THINK", "v4-pool-think"],
  ])("stores rows for %s from its recorded creation and swaps", async (_symbol, name) => {
    const fixture = JSON.parse(
      readFileSync(
        new URL(`../../../packages/sdk/test/fixtures/${name}.json`, import.meta.url),
        "utf8",
      ),
    ) as { poolId: Hash; logs: (Omit<ChainLog, "blockNumber"> & { blockNumber: string })[] }
    const logs = fixture.logs.map((l) => ({
      ...l,
      blockNumber: BigInt(l.blockNumber.slice(0, -1)),
    }))
    const [made, ...swaps] = logs
    const chain = new FakeChain(swaps.at(-1)!.blockNumber + 7_200n)
    for (const l of logs) chain.add(l)
    await backfill(chain, made!.blockNumber, made!.blockNumber, ["v4-pools"])
    await backfill(chain, swaps[0]!.blockNumber - 3_600n, chain.head)
    const rows = (await read("v4_pool_hours_all")).filter((r) => r.pool_id === fixture.poolId)
    expect(rows.length).toBeGreaterThan(0)
    expect(rows.reduce((a, r) => a + Number(r.n0) + Number(r.n1), 0)).toBe(swaps.length)
  })
})
