import type { IndexerEvent } from "@ink-indexer/events"
import type { ChainLog } from "@ink-indexer/sdk"
import type postgres from "postgres"
import type { Hash } from "viem"
import type { LogFilter } from "../rpc"

export type Tx = postgres.TransactionSql

/** One `indexer.events` row. `sub` tells apart several events from one log; omitted means `''`. */
export type EventRow = { event: IndexerEvent; block: bigint; blockHash: Hash; sub?: string }

/** What a source turns one block range into. `blocks` are the hashes its logs reported. */
export type SourceBatch = { events: EventRow[]; blocks: { number: bigint; hash: Hash }[] }

/**
 * One protocol's ingestion. The loop runs every source over the same block range, writes all
 * their batches in one transaction with the shared cursor, and rolls them back together.
 */
export interface Source<B extends SourceBatch = SourceBatch, R = unknown> {
  name: string
  /** The backfill groups this source's filters pick (`SOURCE_GROUPS`). */
  groups: readonly BackfillSource[]
  /**
   * The log filters, in the order `process` receives their logs. With `only` (backfill names such
   * as `nft-sales`), a filter the list does not pick is null: the loop reads nothing for it and
   * passes an empty array in its place.
   */
  filters(only?: readonly BackfillSource[]): (LogFilter | null)[]
  /**
   * One log array per filter, same order. Network reads allowed; no DB writes. `live` is true for
   * the live tick's spans and false for a backfill's. `readStateAt` is the block to read state
   * that is not tied to a log at, a block the endpoints serve: the span's end for the live tick,
   * the live cursor's block for a backfill running beside it; null or absent reads at the head.
   */
  process(
    logs: ChainLog[][],
    ctx: {
      /** The span's first block; the loop always passes it. */
      fromBlock?: bigint
      toBlock: bigint
      live: boolean
      readStateAt?: bigint | null
      /** The filter groups the span reads, as passed to `filters`; undefined: all. */
      only?: readonly BackfillSource[]
    },
  ): Promise<B>
  write(tx: Tx, batch: B): Promise<void>
  /** Network reads before the rollback transaction. */
  prepareRollback(fork: bigint): Promise<R>
  rollback(tx: Tx, fork: bigint, prepared: R): Promise<void>
  /**
   * Rebuilds in-memory state after a failed batch or a rollback. With `athAsOf`, a backfill asks
   * for the all-time highs as they stood at that block, so its rows do not depend on what was
   * written above its range.
   */
  reload(opts?: { athAsOf?: bigint }): Promise<void>
}

/**
 * The names `backfill --sources` takes. `inkypump` is the InkyPump source, `inkfun` the ink.fun
 * source and `tsunami` the Tsunami source (launches, curve trades and graduations), `hookit` the Hookit source (launches, markets and Classic curve trades), `sentrylauncher` the Sentry launchpad source (launches), `nftx` the NFTX source (collections, pool prices, sales, listings and auctions), and
 * `v4-swaps` the swaps and burns of tokens with a registered Uniswap v4 pool, whichever
 * PoolManager holds it. `v4-hours` is every pool's creation and swaps, for the hourly totals, and
 * `v4-pools` the creations alone. The NFT source's filters come in three
 * groups: `nft-mints` (mints, burns and SeaDrop logs), `nft-sales` (Seaport) and `nft-launches`
 * (the Chimera factory). The NFTX Locker's deposits belong to both `nft-mints` and `nft-sales`:
 * they decide which mints and which sales are left out or marked.
 */
export const BACKFILL_SOURCES = [
  "inkypump",
  "inkfun",
  "tsunami",
  "hookit",
  "sentrylauncher",
  "v4-swaps",
  "v4-hours",
  "v4-pools",
  "nft-mints",
  "nft-sales",
  "nft-launches",
  "nftx",
] as const
export type BackfillSource = (typeof BACKFILL_SOURCES)[number]

/**
 * The backfill groups each source's filters pick. Every group belongs to exactly one source, so
 * leaving a source's groups out of a span's `only` leaves the source out.
 */
export const SOURCE_GROUPS = {
  inkypump: ["inkypump"],
  inkfun: ["inkfun"],
  tsunami: ["tsunami"],
  hookit: ["hookit"],
  sentrylauncher: ["sentrylauncher"],
  v4: ["v4-swaps"],
  v4totals: ["v4-hours", "v4-pools"],
  nft: ["nft-mints", "nft-sales", "nft-launches"],
  nftx: ["nftx"],
} as const satisfies Record<string, readonly BackfillSource[]>
export type SourceName = keyof typeof SOURCE_GROUPS

/** The sources that create launchpad tokens; their tokens' swaps are read by the `v4` source. */
export const LAUNCHPAD_SOURCES = [
  "inkypump",
  "inkfun",
  "tsunami",
  "hookit",
  "sentrylauncher",
] as const satisfies readonly SourceName[]

/**
 * `filter` when `only` is absent or names `group` (any of them, for a filter several groups
 * need), else null (see `Source.filters`).
 */
export const pick = (
  only: readonly BackfillSource[] | undefined,
  group: BackfillSource | readonly BackfillSource[],
  filter: LogFilter,
) => (only === undefined || [group].flat().some((g) => only.includes(g)) ? filter : null)

/** The `entity` column: what readers look an event up by. Every event type has one case. */
export function entityOf(e: IndexerEvent): string {
  switch (e.type) {
    case "launchpad.launch":
    case "launchpad.details":
    case "launchpad.trade":
    case "launchpad.bond":
    case "launchpad.swap":
      return e.token
    case "nft.collection":
    case "nft.drop":
    case "nft.mint":
    case "nft.listing":
    case "nft.sale":
    case "nft.stats":
    case "nft.launch":
    case "nft.auction":
      return e.contract
  }
}
