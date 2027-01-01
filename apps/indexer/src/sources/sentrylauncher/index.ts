import type { Sql } from "@ink-indexer/db"
import {
  type ChainLog,
  decodeSentrylauncherLog,
  INITIALIZE_TOPIC,
  launchPool,
  MODIFY_LIQUIDITY_TOPIC,
  SENTRYLAUNCHER_DIRECT,
  SENTRYLAUNCHER_LOG_TOPICS,
  SENTRYLAUNCHER_POOL_MANAGERS,
  SENTRYLAUNCHER_TOPICS,
  SENTRYLAUNCHER_V5_FACTORY,
  sentrylauncherLaunchEvent,
  UNISWAP_V4_POOL_MANAGER,
} from "@ink-indexer/sdk"
import type { Address, Hash } from "viem"
import { settleBounded } from "../../bounded"
import type { Chain } from "../../chain"
import { BlockNotServedError } from "../../errors"
import type { Logger } from "../../log"
import type { LogFilter } from "../../rpc"
import type { Reporter } from "../../sentry"
import { droppedLogs } from "../dropped"
import type { PoolEntry, PoolRegistry } from "../pools"
import { blockSendersFor, servedAt } from "../senders"
import { type EventRow, pick, SOURCE_GROUPS, type Source } from "../source"
import { fetchSentrylauncherTokens } from "./api"
import { writeRows } from "./store"

// The Sentry launchpad (sentry.trading). The error monitor of the same name is `../../sentry`.

/** Launch blocks whose chain state a backfill span reads at once. */
const LAUNCH_READS = 4

export type SentrylauncherTokenRow = {
  address: Address
  hook: Address
  launchId: Hash
  name: string | null
  ticker: string | null
  creator: Address
  createdBlock: bigint
  createdAt: Date
  quoteAsset: Address
  totalSupply: bigint
}
export type SentrylauncherBatch = {
  tokens: SentrylauncherTokenRow[]
  pools: PoolEntry[]
  events: EventRow[]
  blocks: { number: bigint; hash: Hash }[]
}

const FACTORY_FILTER: LogFilter = {
  address: Object.keys(SENTRYLAUNCHER_POOL_MANAGERS) as Address[],
  topics: [SENTRYLAUNCHER_LOG_TOPICS],
}
// A launch's pair, hook and range are in its PoolManager's logs. Bound to addresses, so the request
// merges with the other address filters.
const POOL_FILTER: LogFilter = {
  address: Object.values(SENTRYLAUNCHER_POOL_MANAGERS),
  topics: [[INITIALIZE_TOPIC, MODIFY_LIQUIDITY_TOPIC]],
}

type Candidate = {
  token: Address
  poolId: Hash
  poolManager: Address
  /** The log the launch is positioned at: the factory's event, or a direct pool's `Initialize`. */
  log: ChainLog
  /** Null for a pool made without a factory, whose creator is the transaction's sender. */
  factory: Address | null
  creator: Address | null
  /** The pair the V5 factory names; null otherwise. */
  pair: Address | null
}

const byPosition = (a: ChainLog, b: ChainLog) =>
  a.blockNumber === b.blockNumber ? a.logIndex - b.logIndex : a.blockNumber < b.blockNumber ? -1 : 1

/**
 * Sentry launches: a token from a Sentry factory trades from its first block in a Uniswap v4 pool,
 * against any pair. A launch counts only when its factory emits it and its pool is in that factory's
 * PoolManager. The two tokens Sentry lists without a factory launch are matched by pool id. Each
 * launch registers its pool, and the `v4` source indexes the swaps and burns. The InkyPump source
 * owns the registry's lifecycle and the rollback of token and pool rows.
 */
export function sentrylauncherSource(deps: {
  sql: Sql
  chain: Pick<Chain, "getBlockSenders" | "readTotalSupplies" | "readSentrylauncherTokens">
  logger: Logger
  report?: Pick<Reporter, "error">
  pools: PoolRegistry
  /** For the token API; tests inject both. */
  fetch?: typeof fetch
  sleep?: (ms: number) => Promise<void>
  /** Block-sender reads a backfill span keeps in flight. */
  blockReads?: number
  now?: () => number
}): Source<SentrylauncherBatch, null> {
  const { chain, logger, pools } = deps
  const report = deps.report ?? { error: () => {} }
  const dropped = droppedLogs({
    source: "sentrylauncher",
    logger,
    topics: [SENTRYLAUNCHER_TOPICS.tokenDeployed, SENTRYLAUNCHER_TOPICS.launched],
    trusted: (a) => a in SENTRYLAUNCHER_POOL_MANAGERS,
    report,
    now: deps.now,
  })

  /** The factories' launch events and the direct pools among the logs, in chain order. */
  function candidates(factoryLogs: ChainLog[], poolLogs: ChainLog[], live: boolean) {
    const found: Candidate[] = []
    for (const log of factoryLogs) {
      const poolManager = SENTRYLAUNCHER_POOL_MANAGERS[log.address]
      if (!poolManager) continue
      const d = decodeSentrylauncherLog(log)
      if (!d) {
        dropped(log)
        continue
      }
      if (d.kind === "launched") {
        found.push({ ...d, poolManager, log, factory: log.address })
      } else if (live) {
        // A backfill reads old changes, which need no one's attention. The reason is specific
        // enough that the next upgrade or pair change opens its own issue.
        const fields = { factory: log.address, tx: log.transactionHash }
        if (d.kind === "upgraded")
          report.error("a Sentry factory was upgraded", {
            ...fields,
            reason: `upgraded ${log.address} ${log.transactionHash}`,
          })
        else
          report.error("a Sentry factory changed its pairs", {
            ...fields,
            reason: `${d.change} ${log.address} ${d.pair}`,
            change: d.change,
            pair: d.pair,
          })
      }
    }
    for (const { token, poolId } of SENTRYLAUNCHER_DIRECT) {
      const log = poolLogs.find(
        (l) =>
          l.address === UNISWAP_V4_POOL_MANAGER &&
          l.topics[0] === INITIALIZE_TOPIC &&
          l.topics[1] === poolId,
      )
      if (log)
        found.push({
          token,
          poolId,
          poolManager: UNISWAP_V4_POOL_MANAGER,
          log,
          factory: null,
          creator: null,
          pair: null,
        })
    }
    return found.sort((a, b) => byPosition(a.log, b.log))
  }

  function skip(c: Candidate, reason: string) {
    const fields = { token: c.token, tx: c.log.transactionHash, factory: c.factory, reason }
    logger("warn", "a Sentry launch was skipped", fields)
    report.error("a Sentry launch was skipped", fields)
  }

  async function process(
    factoryLogs: ChainLog[],
    poolLogs: ChainLog[],
    live: boolean,
  ): Promise<SentrylauncherBatch> {
    const batch: SentrylauncherBatch = { tokens: [], pools: [], events: [], blocks: [] }
    const launches = candidates(factoryLogs, poolLogs, live).flatMap((c) => {
      const found = launchPool(
        {
          poolManager: c.poolManager,
          poolId: c.poolId,
          token: c.token,
          // A direct pool's liquidity can come in a later transaction of the block.
          txHash: c.factory === null ? undefined : c.log.transactionHash,
        },
        poolLogs.filter((l) => l.blockNumber === c.log.blockNumber),
      )
      if ("skip" in found) skip(c, found.skip)
      else if (c.pair !== null && c.pair !== found.pool.quoteAsset) skip(c, "pair")
      else return [{ ...c, pool: found.pool, sqrtPriceX96: found.sqrtPriceX96 }]
      return []
    })
    if (launches.length === 0) return batch

    const blocks = [...new Set(launches.map((l) => l.log.blockNumber))]
    const readState = async () => {
      const settled = await settleBounded(blocks, live ? 1 : LAUNCH_READS, async (block) => {
        const its = launches.filter((l) => l.log.blockNumber === block)
        const tokens = its.map((l) => l.token)
        const [supplies, names] = await servedAt(block, () =>
          Promise.all([
            chain.readTotalSupplies(tokens, block),
            chain.readSentrylauncherTokens(
              its.map((l) => ({ token: l.token, v5: l.factory === SENTRYLAUNCHER_V5_FACTORY })),
              block,
            ),
          ]),
        )
        return tokens.map((t, i) => [t, { supply: supplies[i]!, ...names[i]! }] as const)
      })
      return new Map(
        settled.flatMap((r) => {
          if (r.status === "rejected") throw r.reason
          return r.value
        }),
      )
    }
    const [reads, metadata, senders] = await Promise.all([
      readState(),
      fetchSentrylauncherTokens(
        launches.map((l) => l.token),
        { fetch: deps.fetch, sleep: deps.sleep, log: logger, live },
      ),
      blockSendersFor(chain, blocks, { live, limit: deps.blockReads }),
    ])

    for (const blockNumber of blocks) {
      const its = launches.filter((l) => l.log.blockNumber === blockNumber)
      const blockHash = its[0]!.log.blockHash
      const block = await senders(blockNumber)
      // The logs and the block can come from different endpoints on either side of a reorg.
      if (!block || block.hash !== blockHash) throw new BlockNotServedError(blockNumber)
      batch.blocks.push({ number: blockNumber, hash: blockHash })
      for (const l of its) {
        const creator = l.creator ?? block.senders.get(l.log.transactionHash)
        if (!creator) throw new BlockNotServedError(blockNumber)
        const read = reads.get(l.token)!
        const event = sentrylauncherLaunchEvent(
          { token: l.token, creator, poolId: l.poolId, poolManager: l.poolManager },
          {
            pool: l.pool,
            supply: read.supply,
            name: read.name,
            ticker: read.symbol,
            feeBps: read.feeBps,
            sqrtPriceX96: l.sqrtPriceX96,
            metadata: metadata.get(l.token) ?? null,
          },
          {
            txHash: l.log.transactionHash,
            logIndex: l.log.logIndex,
            blockNumber,
            blockTimestamp: block.timestamp,
          },
        )
        batch.tokens.push({
          address: l.token,
          hook: l.pool.hook,
          launchId: event.launchId,
          name: event.name,
          ticker: event.ticker,
          creator,
          createdBlock: blockNumber,
          createdAt: new Date(block.timestamp * 1000),
          quoteAsset: l.pool.quoteAsset,
          totalSupply: read.supply,
        })
        const pool: PoolEntry = {
          poolId: l.poolId,
          poolManager: l.poolManager,
          token: l.token,
          launchId: event.launchId,
          launchpad: "sentrylauncher",
          createdBlock: blockNumber,
          ...l.pool,
        }
        pools.add(pool, read.supply, blockNumber)
        batch.pools.push(pool)
        batch.events.push({ event, block: blockNumber, blockHash })
      }
    }
    return batch
  }

  return {
    name: "sentrylauncher",
    groups: SOURCE_GROUPS.sentrylauncher,
    filters: (only) => [
      pick(only, "sentrylauncher", FACTORY_FILTER),
      pick(only, "sentrylauncher", POOL_FILTER),
    ],
    process: ([factoryLogs = [], poolLogs = []], { live }) => process(factoryLogs, poolLogs, live),
    write: writeRows,
    // Rows of tokens and pools are removed by the InkyPump source's rollback, and nothing is cached.
    prepareRollback: async () => null,
    rollback: async () => {},
    reload: async () => {},
  }
}
