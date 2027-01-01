import {
  CALAMARI_POOL_MANAGER,
  type ChainLog,
  decodePoolLaunchLog,
  decodeSwap,
  INITIALIZE_TOPIC,
  SWAP_TOPIC,
  UNISWAP_V4_POOL_MANAGER,
} from "@ink-indexer/sdk"
import type { Hash } from "viem"
import type { Logger } from "../../log"
import type { LogFilter } from "../../rpc"
import type { Reporter } from "../../sentry"
import { CURSOR_ROW } from "../../store"
import { droppedLogs } from "../dropped"
import { pick, SOURCE_GROUPS, type Source, type SourceBatch, type Tx } from "../source"

/** An Ink block's Unix time is its number plus this, so a swap's hour needs no block read. */
export const TIMESTAMP_OFFSET = 1_733_498_411n
/**
 * An hour is written once the read range reaches this far past its last block.
 * shortcut: a reorg deeper than this would leave a written hour with removed swaps; raise it, or
 * rebuild hours from the chain, if Ink ever reorganises that far.
 */
export const SETTLE_BLOCKS = 600n

const MANAGERS = [UNISWAP_V4_POOL_MANAGER, CALAMARI_POOL_MANAGER]
const SWAPS: LogFilter = { address: MANAGERS, topics: [SWAP_TOPIC] }
const CREATIONS: LogFilter = { address: MANAGERS, topics: [INITIALIZE_TOPIC] }

export type V4TotalsBatch = SourceBatch & {
  pools: {
    manager: string
    pool_id: Hash
    currency0: string
    currency1: string
    hook: string
    block: string
  }[]
  swaps: {
    block: string
    log_index: number
    hour: string
    manager: string
    pool_id: Hash
    sender: string
    amount0: string
    amount1: string
    sqrt_price_x96: string
  }[]
  /** True for the live tick's spans, false for a backfill's. */
  live: boolean
  /** The block range whose swaps this batch holds; null when swaps were not read. */
  read: { from: bigint; to: bigint } | null
}

const s = (x: bigint) => x.toString()

/**
 * Hourly price and volume of every pool of both PoolManagers, whatever its token. Swaps are kept
 * raw until their hour's whole block range has been read, by the live loop or a backfill, and is
 * past reorg depth; then the hour is summed into `v4_pool_hours` and its raw swaps are deleted.
 * The swaps of a pool whose creation has not been read stay raw until it is, because whether a
 * swap is a trade depends on the pool's hook.
 */
export function v4TotalsSource(deps: {
  logger: Logger
  now?: () => number
  report?: Pick<Reporter, "error">
}): Source<V4TotalsBatch, null> {
  const dropped = droppedLogs({
    source: "v4totals",
    logger: deps.logger,
    topics: [SWAP_TOPIC, INITIALIZE_TOPIC],
    report: deps.report,
    now: deps.now,
  })
  return {
    name: "v4totals",
    groups: SOURCE_GROUPS.v4totals,
    filters: (only) => [
      pick(only, "v4-hours", SWAPS),
      pick(only, SOURCE_GROUPS.v4totals, CREATIONS),
    ],
    async process([swapLogs = [], creationLogs = []], { fromBlock, toBlock, live, only }) {
      const readsSwaps = only === undefined || only.includes("v4-hours")
      const batch: V4TotalsBatch = {
        events: [],
        blocks: [],
        pools: [],
        swaps: [],
        live,
        read: readsSwaps && fromBlock !== undefined ? { from: fromBlock, to: toBlock } : null,
      }
      for (const log of creationLogs) {
        const init = decodePoolLaunchLog(log)
        if (init?.kind !== "initialize") {
          dropped(log)
          continue
        }
        batch.pools.push({
          manager: log.address.toLowerCase(),
          pool_id: init.poolId,
          currency0: init.currency0,
          currency1: init.currency1,
          hook: init.hooks,
          block: s(log.blockNumber),
        })
      }
      for (const log of swapLogs) {
        const swap = decodeSwap(log)
        if (!swap) {
          dropped(log)
          continue
        }
        batch.swaps.push({
          block: s(log.blockNumber),
          log_index: log.logIndex,
          hour: s((log.blockNumber + TIMESTAMP_OFFSET) / 3600n),
          manager: log.address.toLowerCase(),
          pool_id: swap.poolId,
          sender: swap.sender,
          amount0: s(swap.amount0),
          amount1: s(swap.amount1),
          sqrt_price_x96: s(swap.sqrtPriceX96),
        })
      }
      // The loop compares only the newest log block's hash with the chain, and keeps each listed
      // block for reorg detection. One block per span keeps that window as long as it was.
      const newest = [...swapLogs, ...creationLogs].reduce<ChainLog | undefined>(
        (a, b) => (!a || b.blockNumber > a.blockNumber ? b : a),
        undefined,
      )
      if (newest) batch.blocks.push({ number: newest.blockNumber, hash: newest.blockHash })
      return batch
    },
    write,
    prepareRollback: async () => null,
    async rollback(tx, fork) {
      const f = s(fork)
      await tx`delete from indexer.v4_swaps where block > ${f}`
      await tx`delete from indexer.v4_pools where block > ${f}`
      await tx`delete from indexer.v4_covered where from_block > ${f}`
      await tx`update indexer.v4_covered set to_block = ${f} where to_block > ${f}`
    },
    async reload() {},
  }
}

/**
 * A rollback starts from the live cursor, so a block replaced above it is never undone there. A
 * backfill therefore stores nothing above the cursor; the live tick reads those blocks. The store
 * lock, held by this transaction, keeps the cursor still.
 */
async function upToCursor(tx: Tx, batch: V4TotalsBatch): Promise<V4TotalsBatch> {
  const [cursor] = await tx<{ block: string }[]>`
    select block::text as block from indexer.cursors where source = ${CURSOR_ROW}`
  if (!cursor) return batch
  const head = BigInt(cursor.block)
  const { read } = batch
  return {
    ...batch,
    pools: batch.pools.filter((p) => BigInt(p.block) <= head),
    swaps: batch.swaps.filter((w) => BigInt(w.block) <= head),
    read:
      read && read.from <= head ? { from: read.from, to: read.to < head ? read.to : head } : null,
  }
}

async function write(tx: Tx, read: V4TotalsBatch) {
  const batch = read.live ? read : await upToCursor(tx, read)
  const added =
    batch.pools.length === 0
      ? []
      : await tx<{ manager: string; pool_id: string }[]>`
          insert into indexer.v4_pools
          select * from jsonb_populate_recordset(null::indexer.v4_pools, ${tx.json(batch.pools)})
          on conflict do nothing
          returning manager, pool_id`
  // A written hour of a known pool is final: reading its blocks again must not store its swaps.
  if (batch.swaps.length > 0)
    await tx`
      insert into indexer.v4_swaps
      select * from jsonb_populate_recordset(null::indexer.v4_swaps, ${tx.json(batch.swaps)}) x
      where not exists (
        select 1 from indexer.v4_hours_done d
        join indexer.v4_pools p on p.manager = x.manager and p.pool_id = x.pool_id
        where d.hour = x.hour)
      on conflict do nothing`
  // Swaps held for a pool that is now known, in hours already written for the others.
  if (added.length > 0) {
    const late = await tx<{ hour: number }[]>`
      select distinct s.hour from indexer.v4_swaps s
      join indexer.v4_hours_done d on d.hour = s.hour
      where (s.manager, s.pool_id) in (
        select * from unnest(${added.map((p) => p.manager)}::text[], ${added.map((p) => p.pool_id)}::text[]))`
    await rollUp(
      tx,
      late.map((r) => r.hour),
    )
  }
  if (batch.read) await cover(tx, batch.read)
}

/** Records the range as read and writes the hours it completes. */
async function cover(tx: Tx, { from, to }: { from: bigint; to: bigint }) {
  const [range] = await tx<{ from_block: string; to_block: string }[]>`
    with joined as (
      delete from indexer.v4_covered
      where from_block <= ${s(to + 1n)} and to_block >= ${s(from - 1n)}
      returning *)
    insert into indexer.v4_covered
    select least(${s(from)}::bigint, min(from_block)), greatest(${s(to)}::bigint, max(to_block))
    from joined
    returning from_block::text, to_block::text`
  // The first hour that starts inside the range, and the last that ends SETTLE_BLOCKS below its end.
  const first = (BigInt(range!.from_block) + TIMESTAMP_OFFSET + 3599n) / 3600n
  const last = (BigInt(range!.to_block) - SETTLE_BLOCKS + TIMESTAMP_OFFSET + 1n) / 3600n - 1n
  if (last < first) return
  const hours = await tx<{ hour: number }[]>`
    insert into indexer.v4_hours_done
    select g from generate_series(${s(first)}::int, ${s(last)}::int) g
    on conflict do nothing
    returning hour`
  await rollUp(
    tx,
    hours.map((r) => r.hour),
  )
}

/** Writes the hours of every known pool, then deletes the swaps they were summed from. */
async function rollUp(tx: Tx, hours: number[]) {
  if (hours.length === 0) return
  await tx`
    insert into indexer.v4_pool_hours
    select manager, pool_id, to_timestamp(hour * 3600::bigint), open, high, low, close,
      zero_for_one_swaps, zero_for_one_in, zero_for_one_out,
      one_for_zero_swaps, one_for_zero_in, one_for_zero_out
    from indexer.v4_swap_hours where hour = any(${hours}::int[])
    on conflict do nothing`
  await tx`
    delete from indexer.v4_swaps s using indexer.v4_pools p
    where p.manager = s.manager and p.pool_id = s.pool_id and s.hour = any(${hours}::int[])`
}
