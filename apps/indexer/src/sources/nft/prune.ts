import type { Sql } from "@ink-indexer/db"
import { MAX_STORED_QTY } from "@ink-indexer/sdk"
import type { Logger } from "../../log"
import { CURSOR_ROW } from "../../store"
import { TIMESTAMP_OFFSET } from "../v4/totals"
import {
  BLOCK_S,
  LISTING_EVENTS_RETENTION_MS,
  MINTS_RETENTION_S,
  PRUNE_AT_UTC,
  RANK_CACHE_MS,
  SALES_RETENTION_S,
  STATS_RETENTION_MS,
} from "./policy"

export type PruneCounts = {
  nft_mints: number
  nft_burns: number
  nft_seadrop_mints: number
  nft_sales: number
  nft_stats: number
  nft_listing_state: number
  nft_ranks: number
  listing_events: number
}

/**
 * Writes `nft_days` for every finished UTC day that still has rows: the last floor, owners, listed
 * count and supply of its `nft_stats` polls, and the quantity its `nft_mints` rows hold. A day's
 * mints are counted only when the chain cursor is past the day and no mint row of it can have been
 * pruned (it starts at or after the oldest stored one). Writing a day again never clears a value
 * and never lowers a count, so rows that have since lost their oldest entries do not change it.
 */
async function writeNftDays(sql: Sql, now: Date, head: bigint | null) {
  const today = new Date(Math.floor(now.getTime() / 86_400_000) * 86_400_000)
  const offset = TIMESTAMP_OFFSET.toString()
  await sql`
    with stats as (
      select contract, (at at time zone 'utc')::date as day,
        (array_agg(floor_wei order by at desc) filter (where floor_wei is not null))[1] as floor_wei,
        (array_agg(owners order by at desc) filter (where owners is not null))[1] as owners,
        (array_agg(listed_count order by at desc) filter (where listed_count is not null))[1] as listed_count,
        (array_agg(listed_capped order by at desc) filter (where listed_count is not null))[1] as listed_capped,
        (array_agg(total_supply order by at desc) filter (where total_supply is not null))[1] as total_supply
      from indexer.nft_stats where at < ${today}
      group by 1, 2
    ), mints as (
      select contract, date '1970-01-01' + ((block + ${offset}::bigint) / 86400)::int as day,
        -- One row can hold the largest quantity the column takes, so a day's sum is capped to it.
        least(sum(qty), ${MAX_STORED_QTY.toString()}::numeric) as mints
      from indexer.nft_mints group by 1, 2
    )
    insert into indexer.nft_days as d
      (contract, day, floor_wei, owners, listed_count, listed_capped, total_supply, mints)
    select contract, day, s.floor_wei, s.owners, s.listed_count, s.listed_capped, s.total_supply,
      case
        when extract(epoch from day)::bigint - ${offset}::bigint >= (select min(block) from indexer.nft_mints)
          and extract(epoch from day)::bigint + 86400 - ${offset}::bigint <= ${head?.toString() ?? null}::bigint
        then coalesce(m.mints, 0)
      end
    from stats s full join mints m using (contract, day)
    where day < ${today}::timestamptz at time zone 'utc'
    on conflict (contract, day) do update set
      floor_wei = coalesce(excluded.floor_wei, d.floor_wei),
      owners = coalesce(excluded.owners, d.owners),
      listed_count = coalesce(excluded.listed_count, d.listed_count),
      listed_capped = coalesce(excluded.listed_capped, d.listed_capped),
      total_supply = coalesce(excluded.total_supply, d.total_supply),
      mints = greatest(d.mints, excluded.mints)`
}

/**
 * Deletes the NFT rows past their retention and returns how many of each were deleted:
 * - `nft_mints`, `nft_burns` and `nft_seadrop_mints` more than 8 days of blocks below the chain
 *   cursor, and `nft_sales` more than 90 days below it (the rows carry blocks, not times; with no
 *   cursor yet they are kept);
 * - `nft_stats` polled more than 8 days ago;
 * - `nft_listing_state` rows that have expired (an expired row is replaced by the next listing
 *   anyway, so deleting it changes nothing);
 * - `nft_ranks` fetched 7 days ago or more (no longer valid);
 * - `nft.listing` rows of `indexer.events` written more than 48 hours ago. No other event type is
 *   deleted.
 *
 * Before deleting, it writes the daily totals of the stats and mint rows to `nft_days`; a failure
 * there deletes nothing.
 *
 * shortcut: each kind of row is deleted in one statement, so the first run after a long backfill can
 * delete millions of rows at once (a daily run deletes about a day's worth). Delete in batches by
 * block if that run holds locks too long.
 *
 * shortcut: `nft_items_seen` has no retention: one row per item ever listed in a tracked collection.
 * Prune it by `seen_at`, keeping items with a recent sale, if the table grows past what is useful.
 */
export async function pruneNft(sql: Sql, now: Date): Promise<PruneCounts> {
  const [cursor] = await sql<{ block: string }[]>`
    select block::text as block from indexer.cursors where source = ${CURSOR_ROW}`
  const head = cursor ? BigInt(cursor.block) : null
  const below = async (table: string, seconds: number) => {
    if (head === null) return 0
    const cut = (head - BigInt(Math.floor(seconds / BLOCK_S))).toString()
    return (await sql`delete from ${sql(`indexer.${table}`)} where block < ${cut}::bigint`).count
  }
  const t = now.getTime()
  await writeNftDays(sql, now, head)
  return {
    nft_mints: await below("nft_mints", MINTS_RETENTION_S),
    nft_burns: await below("nft_burns", MINTS_RETENTION_S),
    nft_seadrop_mints: await below("nft_seadrop_mints", MINTS_RETENTION_S),
    nft_sales: await below("nft_sales", SALES_RETENTION_S),
    nft_stats: (
      await sql`delete from indexer.nft_stats where at < ${new Date(t - STATS_RETENTION_MS)}`
    ).count,
    nft_listing_state: (await sql`delete from indexer.nft_listing_state where expires_at <= ${now}`)
      .count,
    nft_ranks: (
      await sql`delete from indexer.nft_ranks where fetched_at <= ${new Date(t - RANK_CACHE_MS)}`
    ).count,
    listing_events: (
      await sql`delete from indexer.events where type = 'nft.listing' and created_at < ${new Date(t - LISTING_EVENTS_RETENTION_MS)}`
    ).count,
  }
}

/** The first prune time (03:30 UTC) strictly after `nowMs`. */
export function nextPruneAt(nowMs: number): number {
  const d = new Date(nowMs)
  const today = Date.UTC(
    d.getUTCFullYear(),
    d.getUTCMonth(),
    d.getUTCDate(),
    PRUNE_AT_UTC.hour,
    PRUNE_AT_UTC.minute,
  )
  return today > nowMs ? today : today + 86_400_000
}

/** Runs `pruneNft` daily at 03:30 UTC until the returned function is called. A failure is logged and reported, and the next day runs as usual. */
export function startPrune(deps: {
  sql: Sql
  log: Logger
  report: (err: unknown) => void
  now?: () => number
}): () => void {
  const { sql, log, report } = deps
  const now = deps.now ?? Date.now
  let timer: ReturnType<typeof setTimeout> | undefined
  let stopped = false

  // The next run is planned from the one just due, so a timer that fires early never runs twice.
  const plan = (after: number) => {
    if (stopped) return
    const at = nextPruneAt(Math.max(now(), after))
    timer = setTimeout(() => void run(at), Math.max(0, at - now()))
    timer.unref?.()
  }
  async function run(at: number) {
    try {
      log("info", "nft prune done", await pruneNft(sql, new Date(now())))
    } catch (err) {
      log("error", "nft prune failed", {
        error: err instanceof Error ? (err.stack ?? err.message) : String(err),
      })
      try {
        report(err)
      } catch {}
    }
    plan(at)
  }

  plan(now())
  return () => {
    stopped = true
    clearTimeout(timer)
  }
}
