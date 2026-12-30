import { readFileSync } from "node:fs"
import type { Sql } from "@ink-indexer/db"
import { resetDb, workerDatabaseUrl } from "@ink-indexer/db/testing"
import { MAX_STORED_QTY } from "@ink-indexer/sdk"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { pruneNft } from "../src/sources/nft/prune"
import { TIMESTAMP_OFFSET } from "../src/sources/v4/totals"
import { createStore } from "../src/store"

const C = "0x4d243f15743f6df7c832fcd5ee9a3e8453d47a4b"
const DAY_MS = 86_400_000
const NOW = Date.parse("2026-12-29T03:30:00Z")
/** The block at a UTC time. */
const blockAt = (iso: string) => BigInt(Date.parse(iso) / 1000) - TIMESTAMP_OFFSET
const HEAD = blockAt("2026-12-29T03:30:00Z")

let sql: Sql
beforeEach(async () => {
  sql = await resetDb(workerDatabaseUrl())
  await createStore(sql).writeBatch([], [], {
    cursor: { block: HEAD, hash: `0x${"11".repeat(32)}` },
    head: HEAD,
  })
})
afterEach(() => sql.end())

let txs = 0
const mint = (iso: string, qty: number | bigint = 1, contract = C) =>
  sql`insert into indexer.nft_mints ${sql({
    tx_hash: `0x${(++txs).toString(16).padStart(64, "0")}`,
    log_index: 0,
    idx: 0,
    contract,
    token_id: "1",
    recipient: C,
    qty: String(qty),
    block: blockAt(iso).toString(),
  })}`

const poll = (
  iso: string,
  v: { floor?: number; owners?: number; listed?: number; supply?: number },
) =>
  sql`insert into indexer.nft_stats ${sql({
    contract: C,
    at: new Date(iso),
    floor_wei: v.floor === undefined ? null : String(v.floor),
    owners: v.owners ?? null,
    listed_count: v.listed ?? null,
    listed_capped: v.listed === undefined ? null : false,
    total_supply: v.supply ?? null,
  })}`

const days = async () =>
  await sql`
    select day::text, floor_wei::text as floor, owners, listed_count as listed,
      total_supply::text as supply, mints::text
    from indexer.nft_days order by day`

describe("daily NFT totals", () => {
  it("keeps each finished day's last values and mint count before the prune deletes its rows (synthetic)", async () => {
    // Older than the 8 days the prune keeps.
    await mint("2026-12-20T00:00:01Z")
    await mint("2026-12-20T12:00:00Z", 3)
    await poll("2026-12-20T01:00:00Z", { floor: 5, owners: 10, listed: 2, supply: 100 })
    await poll("2026-12-20T23:00:00Z", { floor: 7, supply: 101 })
    await poll("2026-12-28T02:00:00Z", { floor: 9, owners: 12 })
    await mint("2026-12-29T01:00:00Z")
    await poll("2026-12-29T01:00:00Z", { floor: 11 })
    await pruneNft(sql, new Date(NOW))
    expect(await days()).toEqual([
      // The day of the oldest stored mint may have lost rows already, so it has no count.
      { day: "2026-12-20", floor: "7", owners: 10, listed: 2, supply: "101", mints: null },
      { day: "2026-12-28", floor: "9", owners: 12, listed: null, supply: null, mints: "0" },
    ])
  })

  it("counts a day's mints by quantity and keeps the count after its rows go (synthetic)", async () => {
    await mint("2026-12-19T12:00:00Z")
    await mint("2026-12-28T00:00:00Z")
    await mint("2026-12-28T23:59:59Z", 4)
    await pruneNft(sql, new Date(NOW))
    const expected = { day: "2026-12-28", floor: null, owners: null, listed: null, supply: null }
    expect((await days()).at(-1)).toEqual({ ...expected, mints: "5" })
    await sql`delete from indexer.nft_mints where qty = 4`
    await pruneNft(sql, new Date(NOW + DAY_MS))
    expect((await days()).find((d) => d.day === "2026-12-28")).toEqual({ ...expected, mints: "5" })
  })

  it("caps a mint count too large to store and still prunes (synthetic)", async () => {
    const OTHER = "0x00000000000000000000000000000000000000d2"
    await mint("2026-12-19T12:00:00Z")
    for (let i = 0; i < 9; i++) await mint("2026-12-20T12:00:00Z", 2n ** 256n - 1n)
    await mint("2026-12-20T12:00:00Z", 2, OTHER)
    expect((await pruneNft(sql, new Date(NOW))).nft_mints).toBe(11)
    const rows = await sql`
      select contract, mints::text from indexer.nft_days where day = '2026-12-20' order by contract`
    expect(rows).toEqual([
      { contract: OTHER, mints: "2" },
      { contract: C, mints: MAX_STORED_QTY.toString() },
    ])
  })

  it("fills past days from the stored nft.stats events (synthetic)", async () => {
    const event = async (n: number, iso: string, fields: object) =>
      sql`insert into indexer.events ${sql({
        type: "nft.stats",
        entity: C,
        payload: sql.json({ blockTimestamp: Date.parse(iso) / 1000, ...fields }),
        block: "1",
        block_hash: "0x1",
        tx_hash: `os:stats:${C}:${n}`,
        log_index: 0,
        confirmed: true,
      })}`
    await event(1, "2026-10-01T01:00:00Z", { floorWei: "5", owners: 8, totalSupply: "50" })
    await event(2, "2026-10-01T20:00:00Z", { floorWei: "6", owners: 0, listedCount: 3 })
    await event(3, "2026-10-02T20:00:00Z", { floorWei: null, owners: 9 })
    const migration = readFileSync(
      new URL("../../../packages/db/migrations/0023_pool_hours.sql", import.meta.url),
      "utf8",
    )
    await sql.unsafe(migration.slice(migration.indexOf("insert into indexer.nft_days")))
    expect(await days()).toEqual([
      { day: "2026-10-01", floor: "6", owners: 8, listed: 3, supply: "50", mints: null },
      { day: "2026-10-02", floor: null, owners: 9, listed: null, supply: null, mints: null },
    ])
  })
})
