import type { Sql } from "@ink-indexer/db"
import { resetDb, workerDatabaseUrl } from "@ink-indexer/db/testing"
import type { NftCollectionEvent } from "@ink-indexer/events"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import type { Logger } from "../src/log"
import { createAccounts } from "../src/sources/opensea/accounts"
import type { Budget } from "../src/sources/opensea/budget"
import { createDiscoveryJob, createMetadataJob } from "../src/sources/opensea/discovery"
import { createOpenSeaRest } from "../src/sources/opensea/rest"
import { createScheduler } from "../src/sources/opensea/scheduler"
import { createSnapshots } from "../src/sources/opensea/snapshot"
import { createStats } from "../src/sources/opensea/stats"
import { trackedSlugs } from "../src/sources/opensea/stream"
import { createStore } from "../src/store"
import { type FakeResponse, fakeFetch, recorded } from "./opensea/fake-fetch"

const HORNET = "0x4d243f15743f6df7c832fcd5ee9a3e8453d47a4b"
const OLD = "ink-hornet"
const NEW = "ink-hornet-renamed"
const KEY = "test-key-0123456789abcdef"
const MIN = 60_000
const HOUR = 60 * MIN
const T0 = Date.parse("2026-10-19T00:00:00Z")

let sql: Sql
let clock: number

beforeEach(async () => {
  sql = await resetDb(workerDatabaseUrl())
  clock = T0
  // Off-chain events are stamped with the chain cursor, so it needs a block.
  await createStore(sql).writeBatch([], [], {
    cursor: { block: 100n, hash: `0x${"11".repeat(32)}` },
    head: 100n,
  })
})
afterEach(() => sql.end())

const now = () => clock
const log: Logger = () => {}
const budget: Budget = { take: async () => true, block: async () => {} }

const stats = (floor: number): FakeResponse => ({
  status: 200,
  body: {
    total: { floor_price: floor, num_owners: 10 },
    intervals: [{ interval: "one_day", volume: 0, sales: 0 }],
  },
})

/** The recorded collection page, shown under another slug. */
const renamedPage = (slug: string): FakeResponse => {
  const page = recorded("collections/ink-hornet")
  return {
    ...page,
    body: {
      ...(page.body as object),
      collection: slug,
      opensea_url: `https://opensea.io/collection/${slug}`,
      name: "Ink Hornet Renamed",
    },
  }
}
const renamedContract = (slug: string): FakeResponse => {
  const found = recorded(`contract/${HORNET}`)
  return { ...found, body: { ...(found.body as object), collection: slug } }
}

function setup(routes: Record<string, FakeResponse>) {
  const fetch = fakeFetch(routes)
  const rest = createOpenSeaRest({ key: KEY, budget, fetch, log, report: () => {}, now })
  const store = createStore(sql)
  const snapshots = createSnapshots({ sql, store, now })
  const accounts = createAccounts({ sql, rest, now })
  const deps = { sql, store, rest, snapshots, accounts, log, now }
  const discovery = createDiscoveryJob(deps)
  const metadata = createMetadataJob(deps)
  const { job: statsJob } = createStats({ sql, store, rest, log, now })
  // Only discovery ticks, so a stats poll happens when a test runs it.
  const scheduler = createScheduler([discovery], {
    sql,
    log,
    report: () => {},
    now,
  })
  return { fetch, routes, discovery, metadata, statsJob, scheduler }
}

// biome-ignore lint/suspicious/noExplicitAny: rows are read by column name
const rowOf = async (): Promise<Record<string, any>> =>
  (await sql`select * from indexer.nft_collections where contract = ${HORNET}`)[0] as never
const collectionEvents = async () =>
  (
    await sql<{ payload: NftCollectionEvent }[]>`
      select payload from indexer.events where type = 'nft.collection' order by id`
  ).map((r) => r.payload)
const statRows = () => sql`select * from indexer.nft_stats where contract = ${HORNET}`

const ROUTES = (): Record<string, FakeResponse> => {
  const owner = (recorded(`collections/${OLD}`).body as { owner: string }).owner
  return {
    [`/chain/ink/contract/${HORNET}`]: recorded(`contract/${HORNET}`),
    [`/collections/${OLD}`]: recorded(`collections/${OLD}`),
    [`/collections/${OLD}/stats`]: stats(1),
    [`/accounts/${owner}`]: { status: 404, body: {} },
  }
}

/** A discovered collection with a hot stats schedule, as the scheduler leaves it. */
async function discovered(routes = ROUTES()) {
  const s = setup(routes)
  await sql`insert into indexer.nft_collections ${sql({
    contract: HORNET,
    standard: "erc721",
    verdict: "real",
    next_discovery_at: new Date(T0),
  })}`
  await s.discovery.run(HORNET)
  await sql`update indexer.nft_collections
    set stats_tier = 'hot', next_stats_at = ${new Date(T0)}, next_metadata_at = ${new Date(T0)}
    where contract = ${HORNET}`
  return s
}

describe("a collection renamed on OpenSea", () => {
  it("a stats poll that finds no collection keeps the slug and makes discovery due now", async () => {
    const s = await discovered()
    s.routes[`/collections/${OLD}/stats`] = { status: 404, body: {} }
    await sql`update indexer.nft_collections set discovery_attempts = 3 where contract = ${HORNET}`
    clock = T0 + HOUR
    await s.statsJob.run(HORNET)

    expect(await rowOf()).toMatchObject({
      slug: OLD,
      verdict: "real",
      discovery_attempts: 0,
      next_discovery_at: new Date(clock),
    })
    expect(await s.discovery.due(sql, new Date(clock))).toEqual([HORNET])
  })

  it("a metadata refresh that finds no collection does the same", async () => {
    const s = await discovered()
    s.routes[`/collections/${OLD}`] = { status: 404, body: {} }
    clock = T0 + HOUR
    await s.metadata.run(HORNET)

    expect(await rowOf()).toMatchObject({
      slug: OLD,
      discovery_attempts: 0,
      next_discovery_at: new Date(clock),
    })
  })

  it("discovery stores the new slug and page, and the next stats poll writes a row", async () => {
    const s = await discovered()
    s.routes[`/collections/${OLD}/stats`] = { status: 404, body: {} }
    clock = T0 + HOUR
    await s.statsJob.run(HORNET)
    expect(await statRows()).toHaveLength(0)

    s.routes[`/chain/ink/contract/${HORNET}`] = renamedContract(NEW)
    s.routes[`/collections/${NEW}`] = renamedPage(NEW)
    s.routes[`/collections/${NEW}/stats`] = stats(2)
    await s.scheduler.tick()
    expect(await rowOf()).toMatchObject({
      slug: NEW,
      name: "Ink Hornet Renamed",
      opensea_url: `https://opensea.io/collection/${NEW}`,
      next_discovery_at: null,
      discovery_attempts: 0,
    })
    expect((await rowOf()).image_url).toMatch(/^https:\/\//)

    clock += HOUR
    await s.statsJob.run(HORNET)
    expect(await statRows()).toHaveLength(1)
  })

  it("the stream keeps the old slug until discovery stores the new one", async () => {
    const s = await discovered()
    s.routes[`/collections/${OLD}/stats`] = { status: 404, body: {} }
    s.routes[`/chain/ink/contract/${HORNET}`] = renamedContract(NEW)
    s.routes[`/collections/${NEW}`] = renamedPage(NEW)
    clock = T0 + HOUR
    await s.statsJob.run(HORNET)
    await sql`insert into indexer.nft_overrides ${sql({ contract: HORNET, verdict: "real" })}`
    expect(await trackedSlugs(sql)).toEqual([OLD])
    await s.scheduler.tick()
    expect(await trackedSlugs(sql)).toEqual([NEW])
  })

  it("a rediscovery that finds the same page writes no second nft.collection event", async () => {
    const s = await discovered()
    expect(await collectionEvents()).toHaveLength(1)
    s.routes[`/collections/${OLD}/stats`] = { status: 404, body: {} }
    clock = T0 + HOUR
    await s.statsJob.run(HORNET)
    await s.scheduler.tick()

    expect((await rowOf()).slug).toBe(OLD)
    expect(await collectionEvents()).toHaveLength(1)
    expect(await rowOf()).toMatchObject({ verdict: "real", next_discovery_at: null })
    // The stats 404 persists under the same slug: the next poll waits for the tier's interval.
    expect(await s.statsJob.due(sql, new Date(clock))).toEqual([])
    expect(await s.statsJob.due(sql, new Date(clock + 20 * MIN))).toEqual([HORNET])
  })

  it("a renamed collection writes one nft.collection event for its new page", async () => {
    const s = await discovered()
    s.routes[`/collections/${OLD}/stats`] = { status: 404, body: {} }
    s.routes[`/chain/ink/contract/${HORNET}`] = renamedContract(NEW)
    s.routes[`/collections/${NEW}`] = renamedPage(NEW)
    clock = T0 + HOUR
    await s.statsJob.run(HORNET)
    await s.scheduler.tick()

    const events = await collectionEvents()
    expect(events).toHaveLength(2)
    expect(events.map((e) => e.verdict)).toEqual(["real", "real"])
    expect(events[1]).toMatchObject({
      slug: NEW,
      openseaUrl: `https://opensea.io/collection/${NEW}`,
    })
  })

  it("a contract lookup that finds nothing leaves the collection on discovery's backoff", async () => {
    const s = await discovered()
    s.routes[`/collections/${OLD}/stats`] = { status: 404, body: {} }
    s.routes[`/chain/ink/contract/${HORNET}`] = { status: 404, body: {} }
    clock = T0 + HOUR
    await s.statsJob.run(HORNET)
    await s.scheduler.tick()
    expect(await rowOf()).toMatchObject({
      slug: OLD,
      verdict: "real",
      discovery_attempts: 1,
      next_discovery_at: new Date(clock + 5 * MIN),
    })

    clock += 5 * MIN
    await s.scheduler.tick()
    expect(await rowOf()).toMatchObject({
      discovery_attempts: 2,
      next_discovery_at: new Date(clock + 30 * MIN),
    })
  })
})
