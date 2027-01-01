import { createHash } from "node:crypto"
import type { Sql } from "@ink-indexer/db"
import { resetDb, workerDatabaseUrl } from "@ink-indexer/db/testing"
import type { NftCollectionEvent, NftDropEvent } from "@ink-indexer/events"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { Logger } from "../src/log"
import type { NftBatch } from "../src/sources/nft/index"
import { writeRows } from "../src/sources/nft/write"
import { createAccounts } from "../src/sources/opensea/accounts"
import type { Budget } from "../src/sources/opensea/budget"
import { createDiscoveryJob, createMetadataJob } from "../src/sources/opensea/discovery"
import { createDropsJob } from "../src/sources/opensea/drops"
import { createOpenSeaRest } from "../src/sources/opensea/rest"
import { createScheduler, type Job, startScheduler } from "../src/sources/opensea/scheduler"
import { canonicalJson, createSnapshots, snapshotHash } from "../src/sources/opensea/snapshot"
import { createStore, type Store } from "../src/store"
import { type FakeResponse, fakeFetch, recorded } from "./opensea/fake-fetch"

const HORNET = "0x4d243f15743f6df7c832fcd5ee9a3e8453d47a4b"
const PRTSCN = "0x3ea71c6abde8a1b3cf6e5683761a7378b4e9e448"
const WIRED = "0x7c701c0148e0e965065aa05e008ac9341e6efc6c"
const INKVERSE = "0xfffbd67f37e1e9fd9d9ebef9b687daa72a33da64"
const KEY = "test-key-0123456789abcdef"
const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR
const T0 = Date.parse("2026-10-19T00:00:00Z")

let sql: Sql
let store: Store
let clock: number
let budgetOpen: boolean
let reports: unknown[]
let logs: [string, string][]

beforeEach(async () => {
  sql = await resetDb(workerDatabaseUrl())
  store = createStore(sql)
  clock = T0
  budgetOpen = true
  reports = []
  logs = []
  // Off-chain events are stamped with the chain cursor, so it needs a block.
  await store.writeBatch([], [], {
    cursor: { block: 100n, hash: `0x${"11".repeat(32)}` },
    head: 100n,
  })
})
afterEach(() => sql.end())

const now = () => clock
const log: Logger = (level, msg) => void logs.push([level, msg])
const report = (e: unknown) => void reports.push(e)
const budget: Budget = { take: async () => budgetOpen, block: async () => {} }

function setup(routes: Parameters<typeof fakeFetch>[0]) {
  const fetch = fakeFetch(routes)
  const rest = createOpenSeaRest({ key: KEY, budget, fetch, log, report, now })
  const snapshots = createSnapshots({ sql, store, now })
  const accounts = createAccounts({ sql, rest, now })
  const deps = { sql, store, rest, snapshots, accounts, log, now }
  const jobs = [createDiscoveryJob(deps), createMetadataJob(deps), createDropsJob(deps)]
  const scheduler = createScheduler(jobs, { sql, log, report, now })
  return { fetch, rest, snapshots, jobs, scheduler, deps }
}

/** A collection row as the chain source leaves it, due for discovery at the test clock. */
async function addCollection(contract: string, extra: Record<string, unknown> = {}) {
  const row = {
    contract,
    standard: "erc721",
    next_discovery_at: new Date(T0),
    ...extra,
  }
  await sql`insert into indexer.nft_collections ${sql(row)}`
}
// biome-ignore lint/suspicious/noExplicitAny: rows are read by column name
type Row = Record<string, any>
const rowOf = async (contract: string): Promise<Row> =>
  (await sql`select * from indexer.nft_collections where contract = ${contract}`)[0] as Row
const eventsOf = async <T>(type: string) =>
  (
    await sql<{ tx_hash: string; payload: T }[]>`
    select tx_hash, payload from indexer.events where type = ${type} order by id`
  ).map((r) => ({
    txHash: r.tx_hash,
    ...r.payload,
  })) as (T & { txHash: string })[]
const at = (ms: number) => new Date(ms).toISOString()

const discoveryRoutes = (contract: string, slug: string) => {
  const owner = (recorded(`collections/${slug}`).body as { owner: string }).owner
  return {
    [`/chain/ink/contract/${contract}`]: recorded(`contract/${contract}`),
    [`/collections/${slug}`]: recorded(`collections/${slug}`),
    // The creator's account: the hand-built one for Hornet's owner, none for the others.
    [`/accounts/${owner}`]:
      contract === HORNET ? recorded(`accounts/${owner}-handmade`) : { status: 404, body: {} },
  }
}

function emptyBatch(over: Partial<NftBatch>): NftBatch {
  return {
    events: [],
    blocks: [],
    mints: [],
    burns: [],
    seadropMints: [],
    seadropConfig: [],
    sales: [],
    launches: [],
    chimeraTokens: [],
    chimeraPools: [],
    collections: [],
    stages: [],
    milestones: [],
    touched: [],
    ...over,
  }
}
const write = (batch: NftBatch) => sql.begin((tx) => writeRows(tx, batch))
const touch = (contract: string, over: object = {}) => ({
  contract: contract as `0x${string}`,
  standard: "erc721" as const,
  firstMint: null,
  seadrop: false,
  launch: null,
  ...over,
})

describe("hostile collection pages", () => {
  const hostile = (contract: string) => {
    const routes = discoveryRoutes(contract, "ink-hornet")
    const page = recorded("collections/ink-hornet")
    return {
      ...routes,
      "/collections/ink-hornet": {
        ...page,
        body: { ...(page.body as object), name: `a\u0000b\ud800${"x".repeat(3_000)}` },
      },
    }
  }

  it("a NUL, a lone surrogate and a 3 KB name are stored cleaned and capped", async () => {
    const s = setup(hostile(HORNET))
    await addCollection(HORNET)
    await s.scheduler.tick()
    const row = await rowOf(HORNET)
    expect(row.slug).toBe("ink-hornet")
    expect(row.name).toHaveLength(200)
    expect(row.name.startsWith("ab\ufffdx")).toBe(true)
  })

  it("a failed write after the fetch is counted and the contract is rescheduled", async () => {
    const s = setup(hostile(HORNET))
    await addCollection(HORNET)
    const boom = {
      ...s.snapshots,
      emitSnapshotIfChanged: async (): Promise<boolean> => {
        throw new Error("write failed")
      },
    }
    const jobs = [createDiscoveryJob({ ...s.deps, snapshots: boom })]
    await createScheduler(jobs, { sql, log, report, now }).tick()
    const row = await rowOf(HORNET)
    expect(row.discovery_attempts).toBe(1)
    expect(row.next_discovery_at.getTime()).toBeGreaterThan(T0)
  })

  it("a failed write in the metadata job backs the contract off", async () => {
    const s = setup(discoveryRoutes(HORNET, "ink-hornet"))
    await addCollection(HORNET)
    await s.scheduler.tick()
    await sql`update indexer.nft_collections set next_metadata_at = ${new Date(clock)} where contract = ${HORNET}`
    const boom = {
      ...s.snapshots,
      emitSnapshotIfChanged: async (): Promise<boolean> => {
        throw new Error("write failed")
      },
    }
    const jobs = [createMetadataJob({ ...s.deps, snapshots: boom })]
    await createScheduler(jobs, { sql, log, report, now }).tick()
    expect((await rowOf(HORNET)).next_metadata_at.getTime()).toBeGreaterThan(clock)
  })
})

describe("discovery", () => {
  it("a new contract is discovered: slug, socials stored, nft.collection written once", async () => {
    const s = setup(discoveryRoutes(HORNET, "ink-hornet"))
    await addCollection(HORNET)
    await s.scheduler.tick()

    const row = await rowOf(HORNET)
    expect(row).toMatchObject({
      slug: "ink-hornet",
      name: "Ink Hornet",
      twitter: "inkthehornet",
      website: "https://www.inkhornet.com/",
      discord: null,
      safelist: "not_requested",
      opensea_url: "https://opensea.io/collection/ink-hornet",
      max_rank: 2222,
      total_supply: 2222,
      discovery_attempts: 0,
      next_discovery_at: null,
      verdict_dirty: true,
      verdict: "pending",
      snapshot_n: 1,
    })
    expect(row.image_url).toMatch(/^https:\/\//)
    expect(at(row.rarity_calculated_at.getTime())).toBe("2026-10-18T12:08:38.783Z")
    expect(at(row.discovered_at.getTime())).toBe(at(T0))
    // No mint or sale in the last 7 days: the page is read weekly.
    expect(at(row.next_metadata_at.getTime())).toBe(at(T0 + 7 * DAY))
    expect(row.snapshot_hash).toMatch(/^[0-9a-f]{64}$/)

    const events = await eventsOf<NftCollectionEvent>("nft.collection")
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      txHash: `os:col:${HORNET}:1`,
      source: "opensea",
      logIndex: 0,
      contract: HORNET,
      blockTimestamp: T0 / 1000,
      blockNumber: "100",
      slug: "ink-hornet",
      name: "Ink Hornet",
      links: { twitter: "inkthehornet", website: "https://www.inkhornet.com/", discord: null },
      standard: "erc721",
      verdict: "pending",
      manual: false,
      launchpad: null,
      launchToken: null,
      maxRank: 2222,
    })
    expect(events[0]?.gates).toEqual({
      page: "pending",
      structure: "pending",
      traits: "pending",
      farm: "pending",
      farmShareBps: null,
    })

    // Found: it is not asked about again.
    const calls = s.fetch.calls.length
    clock += 11_000
    await s.scheduler.tick()
    expect(s.fetch.calls).toHaveLength(calls)
    expect(await eventsOf("nft.collection")).toHaveLength(1)
    expect(reports).toEqual([])
  })

  it("takes the standard from OpenSea when the chain has not shown one", async () => {
    const s = setup(discoveryRoutes(HORNET, "ink-hornet"))
    await addCollection(HORNET, { standard: null, seadrop: true })
    await s.scheduler.tick()
    expect((await rowOf(HORNET)).standard).toBe("erc721")
    expect(await eventsOf("nft.collection")).toHaveLength(1)
  })

  it("no slug: retries at 5m, 30m, 2h, 6h then daily; gives up after 7 days", async () => {
    const s = setup({
      [`/chain/ink/contract/${WIRED}`]: { status: 404, body: { errors: ["not found"] } },
    })
    await addCollection(WIRED)
    const offsets: number[] = []
    let seen = 0
    for (let i = 0; i < 40; i++) {
      await s.scheduler.tick()
      if (s.fetch.calls.length > seen) {
        seen = s.fetch.calls.length
        offsets.push(clock - T0)
      }
      const next = (await rowOf(WIRED)).next_discovery_at as Date | null
      if (next === null) break
      // Shortly before it is due, nothing is asked.
      clock = next.getTime() - 20_000
      await s.scheduler.tick()
      expect(s.fetch.calls).toHaveLength(seen)
      clock = next.getTime()
    }
    expect(offsets).toEqual([
      0,
      5 * MIN,
      35 * MIN,
      35 * MIN + 2 * HOUR,
      35 * MIN + 8 * HOUR,
      35 * MIN + 8 * HOUR + DAY,
      35 * MIN + 8 * HOUR + 2 * DAY,
      35 * MIN + 8 * HOUR + 3 * DAY,
      35 * MIN + 8 * HOUR + 4 * DAY,
      35 * MIN + 8 * HOUR + 5 * DAY,
      35 * MIN + 8 * HOUR + 6 * DAY,
    ])
    // The last try is inside the 7 days; the next would have been after them.
    expect(offsets.at(-1)).toBeLessThanOrEqual(7 * DAY)
    const row = await rowOf(WIRED)
    expect(row).toMatchObject({ slug: null, discovery_attempts: 11, next_discovery_at: null })
    expect(await eventsOf("nft.collection")).toHaveLength(0)

    clock += 30 * DAY
    await s.scheduler.tick()
    expect(s.fetch.calls).toHaveLength(seen)
    expect(reports).toEqual([])
  })

  it("a slug that OpenSea cannot show yet counts as an attempt too", async () => {
    const s = setup({
      [`/chain/ink/contract/${HORNET}`]: recorded(`contract/${HORNET}`),
      "/collections/ink-hornet": { status: 404, body: {} },
    })
    await addCollection(HORNET)
    await s.scheduler.tick()
    expect(await rowOf(HORNET)).toMatchObject({
      slug: null,
      discovery_attempts: 1,
      next_discovery_at: new Date(T0 + 5 * MIN),
    })
  })

  it("a transient error retries in five minutes without counting an attempt", async () => {
    const s = setup({ [`/chain/ink/contract/${HORNET}`]: { status: 500, body: {} } })
    await addCollection(HORNET)
    await s.scheduler.tick()
    expect(await rowOf(HORNET)).toMatchObject({
      discovery_attempts: 0,
      next_discovery_at: new Date(T0 + 5 * MIN),
    })
    expect(reports).toEqual([])
  })

  it("new activity on a contract with no slug restarts discovery; a contract with a slug is left alone", async () => {
    const s = setup({
      [`/chain/ink/contract/${WIRED}`]: { status: 404, body: {} },
    })
    await addCollection(WIRED)
    // Given up.
    await sql`update indexer.nft_collections set discovery_attempts = 11, next_discovery_at = null where contract = ${WIRED}`
    await addCollection(PRTSCN, {
      slug: "prtscn-ink",
      discovery_attempts: 0,
      next_discovery_at: null,
    })
    const before = Date.now()
    await write(
      emptyBatch({
        collections: [touch(WIRED), touch(PRTSCN)],
        mints: [
          {
            txHash: `0x${"aa".repeat(32)}`,
            logIndex: 0,
            idx: 0,
            contract: WIRED,
            tokenId: 1n,
            account: "0x00000000000000000000000000000000000000aa",
            qty: 1n,
            block: 90n,
          },
          {
            txHash: `0x${"bb".repeat(32)}`,
            logIndex: 0,
            idx: 0,
            contract: PRTSCN,
            tokenId: 1n,
            account: "0x00000000000000000000000000000000000000aa",
            qty: 1n,
            block: 90n,
          },
        ],
      }),
    )
    const wired = await rowOf(WIRED)
    expect(wired.discovery_attempts).toBe(0)
    expect(wired.next_discovery_at.getTime()).toBeGreaterThanOrEqual(before - 1_000)
    expect(wired.next_discovery_at.getTime()).toBeLessThan(Date.now() + 1_000)
    expect(await rowOf(PRTSCN)).toMatchObject({ next_discovery_at: null, discovery_attempts: 0 })

    // A pending retry is pulled forward to five minutes, never pushed back.
    await sql`update indexer.nft_collections set attempts_reset_at = null where contract = ${WIRED}`
    await sql`update indexer.nft_collections set discovery_attempts = 4, next_discovery_at = now() + interval '6 hours' where contract = ${WIRED}`
    await write(emptyBatch({ collections: [touch(WIRED)], sales: [saleOf(WIRED)] }))
    const pulled = await rowOf(WIRED)
    expect(pulled.discovery_attempts).toBe(0)
    expect(pulled.next_discovery_at.getTime()).toBeLessThanOrEqual(Date.now() + 5 * MIN + 1_000)
    await sql`update indexer.nft_collections set attempts_reset_at = null, discovery_attempts = 2, next_discovery_at = now() + interval '1 minute' where contract = ${WIRED}`
    await write(emptyBatch({ collections: [touch(WIRED)], sales: [saleOf(WIRED)] }))
    const kept = await rowOf(WIRED)
    expect(kept.discovery_attempts).toBe(0)
    expect(kept.next_discovery_at.getTime()).toBeLessThanOrEqual(Date.now() + MIN + 1_000)
    expect(s.fetch.calls).toHaveLength(0)
  })

  it("mint activity resets attempts at most once per 24h", async () => {
    await addCollection(WIRED)
    await sql`update indexer.nft_collections set discovery_attempts = 11, next_discovery_at = null where contract = ${WIRED}`
    const activity = () =>
      write(emptyBatch({ collections: [touch(WIRED)], sales: [saleOf(WIRED)] }))

    await activity()
    const first = await rowOf(WIRED)
    expect(first.discovery_attempts).toBe(0)
    expect(first.next_discovery_at).not.toBeNull()
    expect(first.attempts_reset_at).toBeInstanceOf(Date)

    // It fails again and gives up. Activity within the day changes nothing.
    await sql`update indexer.nft_collections set discovery_attempts = 11, next_discovery_at = null where contract = ${WIRED}`
    await activity()
    expect(await rowOf(WIRED)).toMatchObject({
      discovery_attempts: 11,
      next_discovery_at: null,
      attempts_reset_at: first.attempts_reset_at,
    })

    // A day after the reset it restarts again.
    await sql`update indexer.nft_collections set attempts_reset_at = now() - interval '24 hours 1 minute' where contract = ${WIRED}`
    await activity()
    const again = await rowOf(WIRED)
    expect(again.discovery_attempts).toBe(0)
    expect(again.next_discovery_at).not.toBeNull()
    expect(again.attempts_reset_at.getTime()).toBeGreaterThan(first.attempts_reset_at.getTime())

    // Just under a day after: not yet.
    await sql`update indexer.nft_collections set discovery_attempts = 11, next_discovery_at = null, attempts_reset_at = now() - interval '23 hours 59 minutes' where contract = ${WIRED}`
    await activity()
    expect(await rowOf(WIRED)).toMatchObject({ discovery_attempts: 11, next_discovery_at: null })
  })

  it("a new collection row is due for discovery at once", async () => {
    const before = Date.now()
    await write(emptyBatch({ collections: [touch(HORNET)] }))
    const row = await rowOf(HORNET)
    expect(row.next_discovery_at.getTime()).toBeGreaterThanOrEqual(before - 1_000)
    expect(row.next_discovery_at.getTime()).toBeLessThan(Date.now() + 1_000)
    // Seen again, it keeps its schedule.
    await sql`update indexer.nft_collections set next_discovery_at = null where contract = ${HORNET}`
    await write(emptyBatch({ collections: [touch(HORNET)] }))
    expect((await rowOf(HORNET)).next_discovery_at).toBeNull()
  })

  it("a collection that already has a SeaDrop page gets a drops fetch after discovery", async () => {
    const s = setup(discoveryRoutes(HORNET, "ink-hornet"))
    await addCollection(HORNET, { seadrop: true })
    await createScheduler([s.jobs[0]!], { sql, log, report, now }).tick()
    expect((await rowOf(HORNET)).next_drops_at).toEqual(new Date(T0))

    const t = setup(discoveryRoutes(PRTSCN, "prtscn-ink"))
    await addCollection(PRTSCN, { seadrop: false })
    await createScheduler([t.jobs[0]!], { sql, log, report, now }).tick()
    expect((await rowOf(PRTSCN)).next_drops_at).toBeNull()
  })
})

function saleOf(contract: string): NftBatch["sales"][number] {
  return {
    txHash: `0x${"cc".repeat(32)}`,
    logIndex: 3,
    contract: contract as `0x${string}`,
    tokenId: 7n,
    qty: 1n,
    priceWei: 1n,
    currency: "ETH",
    buyer: "0x00000000000000000000000000000000000000aa",
    seller: "0x00000000000000000000000000000000000000bb",
    orderHash: `0x${"dd".repeat(32)}`,
    block: 90n,
  }
}

/** A sale in the window the refresh cadence looks at (the chain cursor is block 100). */
const recentSale = (contract: string) => write(emptyBatch({ sales: [saleOf(contract)] }))

describe("metadata refresh", () => {
  it("fetches the collection daily; an unchanged page writes nothing, a changed safelist writes one event", async () => {
    let safelist = "not_requested"
    const collection = recorded("collections/ink-hornet")
    const s = setup({
      ...discoveryRoutes(HORNET, "ink-hornet"),
      "/collections/ink-hornet": () => ({
        status: 200,
        body: { ...(collection.body as object), safelist_status: safelist },
      }),
    })
    await addCollection(HORNET)
    await recentSale(HORNET)
    await s.scheduler.tick()
    expect(await eventsOf("nft.collection")).toHaveLength(1)
    await sql`update indexer.nft_collections set verdict_dirty = false where contract = ${HORNET}`

    // Not yet due.
    // (Discovery read the contract, the page and the creator's account.)
    clock = T0 + DAY - 2 * MIN
    await s.scheduler.tick()
    expect(s.fetch.calls).toHaveLength(3)

    // Due, unchanged. The creator's account is cached for a week and is not read again.
    clock = T0 + DAY
    await s.scheduler.tick()
    expect(s.fetch.calls).toHaveLength(4)
    let row = await rowOf(HORNET)
    expect(at(row.next_metadata_at.getTime())).toBe(at(T0 + 2 * DAY))
    expect(row.verdict_dirty).toBe(false)
    expect(await eventsOf("nft.collection")).toHaveLength(1)

    // Due, safelist changed.
    safelist = "verified"
    clock = T0 + 2 * DAY
    await s.scheduler.tick()
    row = await rowOf(HORNET)
    expect(row).toMatchObject({ safelist: "verified", verdict_dirty: true, snapshot_n: 2 })
    const events = await eventsOf<NftCollectionEvent>("nft.collection")
    expect(events.map((e) => e.txHash)).toEqual([`os:col:${HORNET}:1`, `os:col:${HORNET}:2`])
    expect(events[1]?.safelist).toBe("verified")
  })
  it("a collection with a mint or sale in 7 days is read daily whatever its verdict; one with neither every 7 days", async () => {
    const s = setup({
      ...discoveryRoutes(HORNET, "ink-hornet"),
      ...discoveryRoutes(PRTSCN, "prtscn-ink"),
      ...discoveryRoutes(WIRED, "wiredonink"),
    })
    await addCollection(HORNET, { verdict: "filtered" })
    await recentSale(HORNET)
    await addCollection(PRTSCN, { verdict: "filtered" })
    await addCollection(WIRED, { verdict: "real" })
    await s.scheduler.tick()
    const next = async (c: string) => at((await rowOf(c)).next_metadata_at.getTime())
    expect(await next(HORNET)).toBe(at(T0 + DAY))
    expect(await next(PRTSCN)).toBe(at(T0 + 7 * DAY))
    expect(await next(WIRED)).toBe(at(T0 + 7 * DAY))

    // The same on a refresh. A sale 8 days of blocks back is outside the window.
    await sql`update indexer.cursors set block = block + ${8 * 86400}`
    await sql`update indexer.nft_collections set next_metadata_at = ${new Date(T0)}`
    clock = T0 + 2 * MIN
    await s.scheduler.tick()
    expect(await next(WIRED)).toBe(at(T0 + 2 * MIN + 7 * DAY))
  })
})

const mintOf = (contract: string): NftBatch["mints"][number] => ({
  txHash: `0x${"ee".repeat(32)}`,
  logIndex: 0,
  idx: 0,
  contract: contract as `0x${string}`,
  tokenId: 1n,
  account: "0x00000000000000000000000000000000000000aa",
  qty: 1n,
  block: 90n,
})

describe("a collection just launched on Chimera", () => {
  type Page = { name?: string; image_url?: string }
  const recordedPage = recorded("collections/ink-hornet").body as Required<Page> & object

  /** Hornet's routes, with a page that the test can change between reads. */
  function hornet(first: Page, account?: FakeResponse) {
    const page = { body: { ...recordedPage, ...first } }
    const routes = discoveryRoutes(HORNET, "ink-hornet")
    const owner = (recordedPage as unknown as { owner: string }).owner
    const s = setup({
      ...routes,
      "/collections/ink-hornet": () => ({ status: 200, body: page.body }),
      ...(account ? { [`/accounts/${owner}`]: account } : {}),
    })
    return { ...s, page }
  }
  const launch = (launchpad: string) =>
    sql`
      insert into indexer.nft_launches ${sql({
        collection: HORNET,
        launchpad,
        campaign_id: 1,
        token: WIRED,
        core: WIRED,
        pool_id: `0x${"22".repeat(32)}`,
        rewards: WIRED,
        vault: WIRED,
        creator: WIRED,
        block: 90,
      })}`
  /** The wait between the read that just ran and the next one. */
  const wait = async () => (await rowOf(HORNET)).next_metadata_at.getTime() - clock
  const readAfter = async (s: ReturnType<typeof hornet>, ms: number) => {
    clock += ms
    await s.scheduler.tick()
  }

  for (const [missing, first] of [
    ["an image", { image_url: "" }],
    ["a name", { name: "" }],
  ] as const) {
    it(`a page without ${missing} is read again a minute later, until it has one (synthetic)`, async () => {
      const s = hornet(first)
      await addCollection(HORNET)
      await launch("chimera")
      await s.scheduler.tick()
      expect(await wait()).toBe(MIN)

      // Read again, unchanged: no second event.
      await readAfter(s, MIN)
      expect(await wait()).toBe(MIN)
      expect(await eventsOf("nft.collection")).toHaveLength(1)

      s.page.body = { ...recordedPage }
      await readAfter(s, MIN)
      expect(await wait()).toBe(7 * DAY)
      const events = await eventsOf<NftCollectionEvent>("nft.collection")
      expect(events).toHaveLength(2)
      expect(events[1]).toMatchObject({
        name: recordedPage.name,
        imageUrl: recordedPage.image_url,
      })
    })
  }

  it("an hour after the launch the normal wait returns (synthetic)", async () => {
    const s = hornet({ image_url: "" })
    await addCollection(HORNET)
    await launch("chimera")
    await s.scheduler.tick()

    // The launch is at block 90, and Ink has one block a second.
    await sql`update indexer.cursors set block = ${90 + 3600}`
    await readAfter(s, MIN)
    expect(await wait()).toBe(MIN)

    await sql`update indexer.cursors set block = ${90 + 3601}`
    await readAfter(s, MIN)
    expect(await wait()).toBe(7 * DAY)
  })

  it("a stored image counts when the page names none (synthetic)", async () => {
    const s = hornet({ image_url: "" })
    await addCollection(HORNET, { image_url: "https://example.com/a.png" })
    await launch("chimera")
    await s.scheduler.tick()
    expect(await wait()).toBe(7 * DAY)
  })

  for (const [kind, launchpad, first] of [
    ["a Chimera collection with a name and an image", "chimera", {}],
    ["an NFTX collection without an image", "nftx", { image_url: "" }],
    ["a collection with no launch and no image", null, { image_url: "" }],
  ] as const) {
    it(`${kind} keeps the normal wait (synthetic)`, async () => {
      const s = hornet(first)
      await addCollection(HORNET)
      if (launchpad) await launch(launchpad)
      await s.scheduler.tick()
      expect(await wait()).toBe(7 * DAY)
      await sql`update indexer.nft_collections set next_metadata_at = ${new Date(clock)}`
      await readAfter(s, MIN)
      expect(await wait()).toBe(7 * DAY)
    })
  }

  it("a failed account read does not delay the next page read past a minute (synthetic)", async () => {
    const s = hornet({ image_url: "" }, { status: 500, body: {} })
    await addCollection(HORNET)
    await launch("chimera")
    await s.scheduler.tick()
    expect(await wait()).toBe(MIN)
    await readAfter(s, MIN)
    expect(await wait()).toBe(MIN)
  })
})

describe("page read pulled forward by activity", () => {
  const SLUGGED = { slug: "some-slug", next_discovery_at: null }
  /** Puts the collection's next page read `ms` from now, by the database clock. */
  const readIn = (contract: string, ms: number) =>
    sql`update indexer.nft_collections set next_metadata_at = now() + make_interval(secs => ${ms / 1000}::float8) where contract = ${contract}`
  const isNow = (d: Date | null, before: number) => {
    expect(d).not.toBeNull()
    expect(d!.getTime()).toBeGreaterThanOrEqual(before - 1_000)
    expect(d!.getTime()).toBeLessThanOrEqual(Date.now() + 1_000)
  }

  it("a mint for a collection whose read is 7 days away makes it due now", async () => {
    await addCollection(HORNET, SLUGGED)
    await readIn(HORNET, 7 * DAY)
    const before = Date.now()
    await write(emptyBatch({ collections: [touch(HORNET)], mints: [mintOf(HORNET)] }))
    isNow((await rowOf(HORNET)).next_metadata_at, before)
  })

  it("a sale does too", async () => {
    await addCollection(HORNET, SLUGGED)
    await readIn(HORNET, 7 * DAY)
    const before = Date.now()
    await write(emptyBatch({ sales: [saleOf(HORNET)] }))
    isNow((await rowOf(HORNET)).next_metadata_at, before)
  })

  it("a read with no time set is due now too", async () => {
    await addCollection(HORNET, SLUGGED)
    await sql`update indexer.nft_collections set next_metadata_at = null where contract = ${HORNET}`
    const before = Date.now()
    await write(emptyBatch({ sales: [saleOf(HORNET)] }))
    isNow((await rowOf(HORNET)).next_metadata_at, before)
  })

  it("a read already within a day is left where it is", async () => {
    await addCollection(HORNET, SLUGGED)
    await readIn(HORNET, 12 * HOUR)
    const planned = (await rowOf(HORNET)).next_metadata_at
    await write(emptyBatch({ collections: [touch(HORNET)], mints: [mintOf(HORNET)] }))
    expect((await rowOf(HORNET)).next_metadata_at).toEqual(planned)
  })

  it("a collection with no slug is left alone", async () => {
    await addCollection(HORNET)
    await readIn(HORNET, 7 * DAY)
    const planned = (await rowOf(HORNET)).next_metadata_at
    await write(emptyBatch({ collections: [touch(HORNET)], mints: [mintOf(HORNET)] }))
    expect((await rowOf(HORNET)).next_metadata_at).toEqual(planned)
  })

  it("one batch moves every active collection that is 7 days away and no other", async () => {
    for (const c of [HORNET, PRTSCN, WIRED]) {
      await addCollection(c, SLUGGED)
      await readIn(c, 7 * DAY)
    }
    const quiet = (await rowOf(WIRED)).next_metadata_at
    const before = Date.now()
    await write(
      emptyBatch({
        collections: [touch(HORNET)],
        mints: [mintOf(HORNET)],
        sales: [saleOf(PRTSCN)],
      }),
    )
    isNow((await rowOf(HORNET)).next_metadata_at, before)
    isNow((await rowOf(PRTSCN)).next_metadata_at, before)
    expect((await rowOf(WIRED)).next_metadata_at).toEqual(quiet)
  })

  it("a collection pulled forward is read, and its read moves a day out", async () => {
    const s = setup(discoveryRoutes(HORNET, "ink-hornet"))
    await addCollection(HORNET)
    await s.scheduler.tick()
    expect((await rowOf(HORNET)).next_metadata_at.getTime()).toBe(T0 + 7 * DAY)
    await write(emptyBatch({ collections: [touch(HORNET)], mints: [mintOf(HORNET)] }))
    const pageReads = () => s.fetch.calls.filter((c) => c.path === "/collections/ink-hornet").length
    const reads = pageReads()
    // The pull-forward uses the database clock, so the test clock catches up to it.
    clock = Date.now() + MIN
    await s.scheduler.tick()
    expect(pageReads()).toBe(reads + 1)
    expect((await rowOf(HORNET)).next_metadata_at.getTime()).toBe(clock + DAY)
  })
})

describe("total supply", () => {
  it("the metadata refresh keeps the page's total supply, and a changed supply alone leaves the verdict and the snapshot alone", async () => {
    let supply: number | null = 2222
    const collection = recorded("collections/ink-hornet")
    const s = setup({
      ...discoveryRoutes(HORNET, "ink-hornet"),
      "/collections/ink-hornet": () => ({
        status: 200,
        body: { ...(collection.body as object), total_supply: supply },
      }),
    })
    await addCollection(HORNET)
    await recentSale(HORNET)
    await s.scheduler.tick()
    expect((await rowOf(HORNET)).total_supply).toBe(2222)
    await sql`update indexer.nft_collections set verdict_dirty = false where contract = ${HORNET}`

    supply = 2300
    clock = T0 + DAY
    await s.scheduler.tick()
    expect(await rowOf(HORNET)).toMatchObject({
      total_supply: 2300,
      verdict_dirty: false,
      snapshot_n: 1,
    })

    // A page without a supply keeps the one stored.
    supply = null
    clock = T0 + 2 * DAY
    await s.scheduler.tick()
    expect((await rowOf(HORNET)).total_supply).toBe(2300)
    expect(await eventsOf("nft.collection")).toHaveLength(1)
  })
})

describe("drops", () => {
  const configLog = (contract: string) =>
    emptyBatch({
      collections: [touch(contract, { seadrop: true })],
      seadropConfig: [
        {
          txHash: `0x${"ee".repeat(32)}`,
          logIndex: 1,
          contract: contract as `0x${string}`,
          event: "PublicDropUpdated",
          fields: {},
          block: 95n,
        },
      ],
    })

  it("drop fetched after a config log and nft.drop written; unchanged refetch writes nothing", async () => {
    clock = Date.now()
    const s = setup({ "/drops/ink-hornet": recorded("drops/ink-hornet") })
    await addCollection(HORNET, { slug: "ink-hornet", next_discovery_at: null, seadrop: true })
    await write(configLog(HORNET))
    const due = (await rowOf(HORNET)).next_drops_at as Date
    expect(due.getTime()).toBeGreaterThan(Date.now() + 4 * MIN)
    expect(due.getTime()).toBeLessThanOrEqual(Date.now() + 5 * MIN + 1_000)

    // A second log does not push it back.
    await write(configLog(HORNET))
    expect((await rowOf(HORNET)).next_drops_at).toEqual(due)

    // Not before it is due.
    await s.scheduler.tick()
    expect(s.fetch.calls).toHaveLength(0)

    // The database keeps microseconds, a Date milliseconds.
    clock = due.getTime() + 1
    await s.scheduler.tick()
    expect(s.fetch.calls.map((c) => c.path)).toEqual(["/drops/ink-hornet"])
    const events = await eventsOf<NftDropEvent>("nft.drop")
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      txHash: `os:drop:${HORNET}:1`,
      source: "opensea",
      logIndex: 0,
      contract: HORNET,
      slug: "ink-hornet",
      maxSupply: "2222",
      blockNumber: "100",
      blockTimestamp: Math.floor(clock / 1000),
    })
    expect(events[0]?.stages.map((x) => x.label)).toEqual(["Team", "GTD", "FCFS", "Public stage"])
    expect(events[0]?.stages[3]).toEqual({
      type: "public_sale",
      label: "Public stage",
      priceWei: "500000000000000",
      startTime: Date.parse("2026-09-06T17:00:00Z") / 1000,
      endTime: Date.parse("2026-09-27T17:00:00Z") / 1000,
      maxPerWallet: 10,
      allowlistCount: null,
    })
    let row = await rowOf(HORNET)
    expect(at(row.drop_first_start.getTime())).toBe("2026-09-06T09:00:00.000Z")
    // The first start is past, so nothing more is scheduled.
    expect(row).toMatchObject({ drop_n: 1, next_drops_at: null, verdict_dirty: true })
    const [stored] = await sql`select * from indexer.nft_drops where contract = ${HORNET}`
    expect(stored).toMatchObject({ slug: "ink-hornet", max_supply: "2222" })
    expect(stored?.stages).toHaveLength(4)
    expect(stored?.fetched_at.getTime()).toBe(clock)

    // Another config log, same drop: fetched again, nothing written.
    await sql`update indexer.nft_collections set verdict_dirty = false where contract = ${HORNET}`
    await write(configLog(HORNET))
    clock += 6 * MIN
    await s.scheduler.tick()
    expect(s.fetch.calls).toHaveLength(2)
    expect(await eventsOf("nft.drop")).toHaveLength(1)
    row = await rowOf(HORNET)
    expect(row).toMatchObject({ drop_n: 1, next_drops_at: null, verdict_dirty: false })
    const [again] = await sql`select fetched_at from indexer.nft_drops where contract = ${HORNET}`
    expect(again?.fetched_at.getTime()).toBe(clock)
  })

  it("writes a new nft.drop when a stage changes", async () => {
    clock = T0
    const drop = recorded("drops/ink-hornet").body as { stages: { price: string; label: string }[] }
    let price = "500000000000000"
    const s = setup({
      "/drops/ink-hornet": () => ({
        status: 200,
        body: {
          ...drop,
          stages: drop.stages.map((x) => (x.label === "Public stage" ? { ...x, price } : x)),
        },
      }),
    })
    await addCollection(HORNET, {
      slug: "ink-hornet",
      next_discovery_at: null,
      next_drops_at: new Date(T0),
    })
    await s.scheduler.tick()
    price = "400000000000000"
    await sql`update indexer.nft_collections set next_drops_at = ${new Date(T0)} where contract = ${HORNET}`
    clock += 11_000
    await s.scheduler.tick()
    const events = await eventsOf<NftDropEvent>("nft.drop")
    expect(events.map((e) => e.txHash)).toEqual([`os:drop:${HORNET}:1`, `os:drop:${HORNET}:2`])
    expect(
      new Set(events.map((e) => e.stages.find((x) => x.label === "Public stage")?.priceWei)),
    ).toEqual(new Set(["500000000000000", "400000000000000"]))
  })

  it("schedules a refetch an hour before the first stage starts", async () => {
    const start = T0 + 3 * DAY
    const drop = recorded("drops/inkverse-920024436").body as {
      stages: { start_time: string; end_time: string | null }[]
    }
    const s = setup({
      "/drops/inkverse-920024436": {
        status: 200,
        body: {
          ...drop,
          stages: drop.stages.map((x, i) => ({
            ...x,
            start_time: new Date(start + i * HOUR).toISOString(),
            end_time: null,
          })),
        },
      },
    })
    await addCollection(INKVERSE, {
      slug: "inkverse-920024436",
      next_discovery_at: null,
      next_drops_at: new Date(T0),
    })
    await s.scheduler.tick()
    const row = await rowOf(INKVERSE)
    expect(at(row.drop_first_start.getTime())).toBe(at(start))
    expect(at(row.next_drops_at.getTime())).toBe(at(start - HOUR))
  })

  it("drop 404 rechecks daily until first mint", async () => {
    const s = setup({ "/drops/prtscn-ink": recorded("drops/prtscn-ink") })
    await addCollection(PRTSCN, {
      slug: "prtscn-ink",
      next_discovery_at: null,
      next_drops_at: new Date(T0),
    })
    await s.scheduler.tick()
    expect(await rowOf(PRTSCN)).toMatchObject({
      drop_404_at: new Date(T0),
      next_drops_at: new Date(T0 + DAY),
      drop_n: 0,
    })
    expect(await eventsOf("nft.drop")).toHaveLength(0)
    expect(await sql`select 1 from indexer.nft_drops`).toHaveLength(0)

    // Not before the day is up; then asked again, and again a day later.
    clock = T0 + DAY - MIN
    await s.scheduler.tick()
    expect(s.fetch.calls).toHaveLength(1)
    clock = T0 + DAY
    await s.scheduler.tick()
    expect(s.fetch.calls).toHaveLength(2)
    expect(await rowOf(PRTSCN)).toMatchObject({
      drop_404_at: new Date(T0 + DAY),
      next_drops_at: new Date(T0 + 2 * DAY),
    })

    // The collection mints: the next check is the last.
    await sql`update indexer.nft_collections set first_mint_block = 90, first_mint_ts = ${new Date(T0 + DAY + MIN)} where contract = ${PRTSCN}`
    clock = T0 + 2 * DAY
    await s.scheduler.tick()
    expect(s.fetch.calls).toHaveLength(3)
    expect(await rowOf(PRTSCN)).toMatchObject({
      drop_404_at: new Date(T0 + 2 * DAY),
      next_drops_at: null,
    })
    clock = T0 + 5 * DAY
    await s.scheduler.tick()
    expect(s.fetch.calls).toHaveLength(3)
  })

  it("a config log still makes a collection with a 404 drop page due again", async () => {
    const s = setup({ "/drops/prtscn-ink": recorded("drops/prtscn-ink") })
    await addCollection(PRTSCN, {
      slug: "prtscn-ink",
      next_discovery_at: null,
      next_drops_at: new Date(T0),
      first_mint_block: 90,
      first_mint_ts: new Date(T0 - DAY),
    })
    await s.scheduler.tick()
    expect((await rowOf(PRTSCN)).next_drops_at).toBeNull()
    await sql.begin((tx) =>
      writeRows(
        tx,
        emptyBatch({
          collections: [touch(PRTSCN, { seadrop: true })],
          seadropConfig: [
            {
              txHash: `0x${"ee".repeat(32)}`,
              logIndex: 1,
              contract: PRTSCN as `0x${string}`,
              event: "PublicDropUpdated",
              fields: {},
              block: 95n,
            },
          ],
        }),
      ),
    )
    expect((await rowOf(PRTSCN)).next_drops_at).not.toBeNull()
    expect(s.fetch.calls).toHaveLength(1)
  })

  it("waits for the slug: a due drops time with no slug is not fetched", async () => {
    const s = setup({})
    await addCollection(HORNET, { next_discovery_at: null, next_drops_at: new Date(T0) })
    await s.scheduler.tick()
    expect(s.fetch.calls).toHaveLength(0)
  })
})

const reverseKeys = (v: unknown): unknown =>
  Array.isArray(v)
    ? v.map(reverseKeys)
    : v !== null && typeof v === "object"
      ? Object.fromEntries(
          Object.entries(v)
            .reverse()
            .map(([k, x]) => [k, reverseKeys(x)]),
        )
      : v

describe("snapshot", () => {
  const fields = {
    slug: "ink-hornet",
    name: "Ink Hornet",
    image_url: "https://example.test/i.png",
    twitter: "inkthehornet",
    website: "https://example.test",
    safelist: "not_requested",
    next_discovery_at: null,
  }

  it("unchanged writes nothing; a changed safelist writes one event", async () => {
    const snapshots = createSnapshots({ sql, store, now })
    await addCollection(HORNET, fields)
    expect(await snapshots.emitSnapshotIfChanged(HORNET)).toBe(true)
    expect(await snapshots.emitSnapshotIfChanged(HORNET)).toBe(false)
    clock += 5_000
    expect(await snapshots.emitSnapshotIfChanged(HORNET)).toBe(false)
    expect(await eventsOf("nft.collection")).toHaveLength(1)

    expect(await snapshots.emitSnapshotIfChanged(HORNET, { safelist: "verified" })).toBe(true)
    const events = await eventsOf<NftCollectionEvent>("nft.collection")
    expect(events.map((e) => [e.txHash, e.safelist])).toEqual([
      [`os:col:${HORNET}:1`, "not_requested"],
      [`os:col:${HORNET}:2`, "verified"],
    ])
    expect((await rowOf(HORNET)).safelist).toBe("verified")
    expect(await snapshots.emitSnapshotIfChanged(HORNET)).toBe(false)
  })

  it("a patch that changes nothing in the event is stored without one", async () => {
    const snapshots = createSnapshots({ sql, store, now })
    await addCollection(HORNET, fields)
    await snapshots.emitSnapshotIfChanged(HORNET)
    expect(await snapshots.emitSnapshotIfChanged(HORNET, { verdict_dirty: false })).toBe(false)
    expect((await rowOf(HORNET)).verdict_dirty).toBe(false)
    expect(await eventsOf("nft.collection")).toHaveLength(1)
  })

  it("the hash ignores the base fields and nothing else", async () => {
    const snapshots = createSnapshots({ sql, store, now })
    await addCollection(HORNET, fields)
    await snapshots.emitSnapshotIfChanged(HORNET)
    const [e] = await eventsOf<NftCollectionEvent>("nft.collection")
    const same = { ...e!, txHash: "os:col:x:9", logIndex: 4, blockNumber: "5", blockTimestamp: 1 }
    expect(snapshotHash(same)).toBe(snapshotHash(e!))
    expect(snapshotHash({ ...e!, name: "Other" })).not.toBe(snapshotHash(e!))
    expect(snapshotHash({ ...e!, links: { ...e!.links, discord: "x" } })).not.toBe(snapshotHash(e!))
    // Key order is irrelevant.
    expect(snapshotHash(reverseKeys(e!) as NftCollectionEvent)).toBe(snapshotHash(e!))
    expect((await rowOf(HORNET)).snapshot_hash).toBe(snapshotHash(e!))
  })

  it("the hash does not change with the schema version, so hashes stored under v1 still match", async () => {
    const snapshots = createSnapshots({ sql, store, now })
    await addCollection(HORNET, fields)
    await snapshots.emitSnapshotIfChanged(HORNET)
    const [e] = await eventsOf<NftCollectionEvent>("nft.collection")
    expect(e!.v).toBe(2)
    const { txHash, logIndex, blockNumber, blockTimestamp, ...body } = e!
    const storedUnderV1 = createHash("sha256")
      .update(canonicalJson({ ...body, v: 1 }))
      .digest("hex")
    expect(snapshotHash(e!)).toBe(storedUnderV1)
  })

  it("carries the launchpad and token of a Chimera collection, and marks gates that do not apply", async () => {
    const snapshots = createSnapshots({ sql, store, now })
    const token = "0x00000000000000000000000000000000000000cc"
    await addCollection(HORNET, {
      ...fields,
      kind: "continuous",
      launchpad: "chimera",
      launch_token: token,
      max_supply: "5000",
      seadrop: false,
    })
    await snapshots.emitSnapshotIfChanged(HORNET)
    const [e] = await eventsOf<NftCollectionEvent>("nft.collection")
    expect(e).toMatchObject({
      kind: "continuous",
      launchpad: "chimera",
      launchToken: token,
      maxSupply: "5000",
      seadrop: false,
    })
    expect(e?.gates).toEqual({
      page: "pending",
      structure: "n/a",
      traits: "pending",
      farm: "n/a",
      farmShareBps: null,
    })
  })

  it("a collection whose standard is not known yet writes no event", async () => {
    const snapshots = createSnapshots({ sql, store, now })
    await addCollection(HORNET, { ...fields, standard: null })
    expect(await snapshots.emitSnapshotIfChanged(HORNET)).toBe(false)
    expect(await eventsOf("nft.collection")).toHaveLength(0)
    expect(
      await snapshots.emitSnapshotIfChanged("0x0000000000000000000000000000000000000001"),
    ).toBe(false)
  })

  it("a failed event write leaves the patch unapplied", async () => {
    const snapshots = createSnapshots({ sql, store, now })
    await addCollection(HORNET, fields)
    await sql`delete from indexer.cursors`
    await expect(
      snapshots.emitSnapshotIfChanged(HORNET, { safelist: "verified" }),
    ).rejects.toThrow()
    expect(await rowOf(HORNET)).toMatchObject({ safelist: "not_requested", snapshot_n: 0 })
  })
})

describe("scheduler", () => {
  it("budget exhaustion defers the job instead of failing", async () => {
    const s = setup({
      ...discoveryRoutes(HORNET, "ink-hornet"),
      ...discoveryRoutes(WIRED, "wiredonink"),
    })
    await addCollection(HORNET)
    await addCollection(WIRED)
    budgetOpen = false
    await s.scheduler.tick()
    expect(s.fetch.calls).toHaveLength(0)
    expect(await rowOf(HORNET)).toMatchObject({ slug: null, discovery_attempts: 0 })
    expect(await rowOf(WIRED)).toMatchObject({ slug: null, discovery_attempts: 0 })
    expect(reports).toEqual([])
    expect(logs.filter(([l]) => l === "error")).toEqual([])

    budgetOpen = true
    clock += 10_000
    await s.scheduler.tick()
    expect((await rowOf(HORNET)).slug).toBe("ink-hornet")
    expect((await rowOf(WIRED)).slug).toBe("wiredonink")
  })

  it("a rate limit defers without counting an attempt", async () => {
    const s = setup({
      [`/chain/ink/contract/${HORNET}`]: { status: 429, headers: { "retry-after": "30" } },
    })
    await addCollection(HORNET)
    await s.scheduler.tick()
    expect(await rowOf(HORNET)).toMatchObject({
      discovery_attempts: 0,
      next_discovery_at: new Date(T0),
    })
    expect(reports).toEqual([])
  })

  it("a refused key pauses every job for an hour", async () => {
    const s = setup({
      [`/chain/ink/contract/${HORNET}`]: { status: 401, body: {} },
      "/drops/prtscn-ink": recorded("drops/prtscn-ink"),
    })
    await addCollection(HORNET)
    await addCollection(PRTSCN, {
      slug: "prtscn-ink",
      next_discovery_at: null,
      next_drops_at: new Date(T0),
    })
    await s.scheduler.tick()
    // The drops job did not run after the discovery job was refused.
    expect(s.fetch.calls.map((c) => c.path)).toEqual([`/chain/ink/contract/${HORNET}`])
    expect(await rowOf(HORNET)).toMatchObject({ discovery_attempts: 0 })

    clock = T0 + HOUR - 1_000
    await s.scheduler.tick()
    expect(s.fetch.calls).toHaveLength(1)
    clock = T0 + HOUR
    await s.scheduler.tick()
    expect(s.fetch.calls.length).toBeGreaterThan(1)
  })

  it("a key refusal pauses the jobs that call OpenSea and not the others", async () => {
    const ran: string[] = []
    const jobs: Job[] = [
      {
        name: "refused",
        everyMs: 10_000,
        usesApi: true,
        due: async () => ["a"],
        run: async (c) => {
          ran.push(c)
          return "rejected"
        },
      },
      {
        name: "api",
        everyMs: 10_000,
        usesApi: true,
        due: async () => ["b"],
        run: async (c) => void ran.push(c),
      },
      {
        name: "local",
        everyMs: 10_000,
        due: async () => ["z"],
        run: async (c) => void ran.push(c),
      },
    ]
    const sch = createScheduler(jobs, { sql, log, report, now })
    await sch.tick()
    expect(ran).toEqual(["a", "z"])
    clock += 10_000
    await sch.tick()
    expect(ran).toEqual(["a", "z", "z"])
  })

  it("a job error is logged and reported, the other contracts still run, and it retries next tick", async () => {
    let fail = true
    const ran: string[] = []
    const jobs: Job[] = [
      {
        name: "flaky",
        everyMs: 10_000,
        due: async () => ["a", "b", "c"],
        run: async (c) => {
          ran.push(c)
          if (c === "a" && fail) throw new Error("db down")
        },
      },
      {
        name: "after",
        everyMs: 10_000,
        due: async () => ["z"],
        run: async (c) => void ran.push(c),
      },
    ]
    const sch = createScheduler(jobs, { sql, log, report, now })
    await sch.tick()
    expect(ran).toEqual(["a", "b", "c", "z"])
    expect(reports).toHaveLength(1)
    expect(logs).toContainEqual(["error", "opensea job failed"])
    fail = false
    clock += 10_000
    await sch.tick()
    expect(ran.slice(4)).toEqual(["a", "b", "c", "z"])
  })

  it("runs at most 20 contracts per job per tick, in order, and each job at its own pace", async () => {
    const ran: string[] = []
    const many = Array.from({ length: 30 }, (_, i) => `c${i}`)
    const jobs: Job[] = [
      { name: "many", everyMs: 10_000, due: async () => many, run: async (c) => void ran.push(c) },
      { name: "slow", everyMs: 60_000, due: async () => ["s"], run: async (c) => void ran.push(c) },
    ]
    const sch = createScheduler(jobs, { sql, log, report, now })
    await sch.tick()
    expect(ran).toEqual([...many.slice(0, 20), "s"])
    clock += 10_000
    await sch.tick()
    expect(ran.filter((c) => c === "s")).toHaveLength(1)
    clock += 50_000
    await sch.tick()
    expect(ran.filter((c) => c === "s")).toHaveLength(2)
  })

  it("a deferral stops that job for the tick but not the others", async () => {
    const ran: string[] = []
    const jobs: Job[] = [
      {
        name: "starved",
        everyMs: 10_000,
        due: async () => ["a", "b"],
        run: async (c) => {
          ran.push(c)
          return "deferred"
        },
      },
      {
        name: "other",
        everyMs: 10_000,
        due: async () => ["z"],
        run: async (c) => void ran.push(c),
      },
    ]
    await createScheduler(jobs, { sql, log, report, now }).tick()
    expect(ran).toEqual(["a", "z"])
  })

  it("a failing due query is reported and does not stop the other jobs", async () => {
    const ran: string[] = []
    const jobs: Job[] = [
      {
        name: "broken",
        everyMs: 10_000,
        due: async () => {
          throw new Error("no table")
        },
        run: async () => {},
      },
      {
        name: "other",
        everyMs: 10_000,
        due: async () => ["z"],
        run: async (c) => void ran.push(c),
      },
    ]
    await createScheduler(jobs, { sql, log, report, now }).tick()
    expect(ran).toEqual(["z"])
    expect(reports).toHaveLength(1)
  })

  it("startScheduler ticks on an interval until stopped", async () => {
    vi.useFakeTimers()
    try {
      let runs = 0
      const stop = startScheduler(
        [{ name: "j", everyMs: 0, due: async () => ["a"], run: async () => void runs++ }],
        { sql, log, report, tickMs: 10_000 },
      )
      await vi.advanceTimersByTimeAsync(10_000)
      await vi.advanceTimersByTimeAsync(10_000)
      expect(runs).toBe(2)
      stop()
      await vi.advanceTimersByTimeAsync(30_000)
      expect(runs).toBe(2)
    } finally {
      vi.useRealTimers()
    }
  })
})

export type { FakeResponse }
