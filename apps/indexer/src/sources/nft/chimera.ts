import {
  CALAMARI_POOL_MANAGER,
  chimeraLaunchEvent,
  chimeraLaunchId,
  chimeraLaunchPool,
  INITIALIZE_TOPIC,
  MODIFY_LIQUIDITY_TOPIC,
  UNISWAP_V4_POOL_MANAGER,
} from "@ink-indexer/sdk"
import type { Address, Hash } from "viem"
import type { Chain } from "../../chain"
import { BlockNotServedError } from "../../errors"
import type { Logger } from "../../log"
import type { Reporter } from "../../sentry"
import type { PoolEntry, PoolRegistry } from "../pools"
import { servedAt } from "../senders"
import type { EventRow } from "../source"
import type { LaunchRow } from "./index"

/** What the writer needs of a Chimera token; its id follows from the address and its phase is always `pool`. */
export type ChimeraTokenRow = {
  address: Address
  hook: Address
  creator: Address
  name: string | null
  ticker: string | null
  createdBlock: bigint
  createdAt: Date
  quoteAsset: Address
  totalSupply: bigint
}

export type TokenNames = { symbol: string | null; name: string | null }

type Placed = {
  launch: LaunchRow
  pool: Extract<ReturnType<typeof chimeraLaunchPool>, { pool: unknown }>["pool"]
}

/**
 * A Chimera campaign is also a token that trades in a Uniswap v4 pool from its first block. For
 * each campaign: the pool's key and launch range come from the two PoolManagers' logs at the
 * campaign's block, the supply is read once, the pool is registered so the `v4` source indexes its
 * swaps, and `launchpad.launch` is emitted under its own `sub` (the campaign's log already holds
 * `nft.launch` under the empty one). A campaign the token side cannot place is skipped with a
 * warning and an error report and keeps its `nft.launch`; a failed read fails the span so the loop
 * retries it.
 */
export async function chimeraTokenSide(
  launches: LaunchRow[],
  deps: {
    chain: Pick<Chain, "getLogs" | "getBlockNumber" | "readChimeraSupplies">
    pools: PoolRegistry
    logger: Logger
    report?: Pick<Reporter, "error">
  },
  at: {
    toBlock: bigint
    live: boolean
    readStateAt?: bigint | null
    names: Map<Address, TokenNames>
    times: Map<bigint, number>
    hashes: Map<bigint, Hash>
  },
): Promise<{ tokens: ChimeraTokenRow[]; pools: PoolEntry[]; events: EventRow[] }> {
  const { chain, pools, logger } = deps
  const skip = (l: LaunchRow, reason: string) => {
    const message = "skipping the token of a Chimera campaign"
    const fields = { token: l.token, poolId: l.poolId, tx: l.txHash, reason }
    logger("warn", message, fields)
    deps.report?.error(message, fields)
  }

  const placed: Placed[] = []
  for (const launch of launches) {
    const read = await chain.getLogs(launch.block, launch.block, {
      address: [UNISWAP_V4_POOL_MANAGER, CALAMARI_POOL_MANAGER],
      topics: [[INITIALIZE_TOPIC, MODIFY_LIQUIDITY_TOPIC], launch.poolId],
    })
    if (read.toBlock < launch.block) throw new BlockNotServedError(launch.block)
    const found = chimeraLaunchPool(launch, read.logs)
    if ("skip" in found) skip(launch, found.skip)
    else placed.push({ launch, pool: found.pool })
  }
  if (placed.length === 0) return { tokens: [], pools: [], events: [] }

  // The constant supply never changes, so any block the endpoints serve will do: the block the v4
  // source reads dead balances at.
  const readAt = at.readStateAt ?? (at.live ? at.toBlock : await chain.getBlockNumber())
  const supplies = await servedAt(readAt, () =>
    chain.readChimeraSupplies(
      placed.map((p) => ({ token: p.launch.token, collection: p.launch.collection })),
      readAt,
    ),
  )

  const out: { tokens: ChimeraTokenRow[]; pools: PoolEntry[]; events: EventRow[] } = {
    tokens: [],
    pools: [],
    events: [],
  }
  placed.forEach(({ launch: l, pool }, i) => {
    const supply = supplies[i]
    if (supply === null || supply === undefined) {
      skip(l, "supply")
      return
    }
    const timestamp = at.times.get(l.block)!
    const names = at.names.get(l.token)
    const event = chimeraLaunchEvent(
      l,
      {
        quoteAsset: pool.quoteAsset,
        hook: pool.hook,
        poolManager: pool.poolManager,
        supply,
        name: names?.name ?? null,
        ticker: names?.symbol ?? null,
      },
      { txHash: l.txHash, logIndex: l.logIndex, blockNumber: l.block, blockTimestamp: timestamp },
    )
    const entry: PoolEntry = {
      poolId: l.poolId,
      poolManager: pool.poolManager,
      token: l.token,
      launchId: chimeraLaunchId(l.token),
      launchpad: "chimera",
      quoteAsset: pool.quoteAsset,
      tokenIsCurrency0: pool.tokenIsCurrency0,
      createdBlock: l.block,
      hook: pool.hook,
      tickLower: pool.tickLower,
      tickUpper: pool.tickUpper,
    }
    // The supply mark is the campaign's block, so a rollback never re-reads this token's plain
    // totalSupply(), which activations lower.
    pools.add(entry, supply, l.block)
    out.tokens.push({
      address: l.token,
      hook: pool.hook,
      creator: l.creator,
      name: event.name,
      ticker: event.ticker,
      createdBlock: l.block,
      createdAt: new Date(timestamp * 1000),
      quoteAsset: pool.quoteAsset,
      totalSupply: supply,
    })
    out.pools.push(entry)
    out.events.push({ event, block: l.block, blockHash: at.hashes.get(l.block)!, sub: "token" })
  })
  return out
}
