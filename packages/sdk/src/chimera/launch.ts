import type { LaunchEvent } from "@ink-indexer/events"
import { SCHEMA_VERSION } from "@ink-indexer/events"
import { type Address, type Hash, pad } from "viem"
import type { LogMeta } from "../inkypump/events"
import { shortName, shortTicker } from "../metadata"
import { CHIMERA_HOOK } from "../nft/constants"
import type { ChainLog } from "../types"
import { UNISWAP_V4_POOL_MANAGER } from "../v4/constants"
import { type LaunchPool, launchPool } from "../v4/launch"

/** A Chimera token is identified by its address: campaign ids repeat per factory. */
export function chimeraLaunchId(token: Address): Hash {
  return pad(token, { size: 32 })
}

export type ChimeraLaunchPool = LaunchPool

export type ChimeraLaunchSkip = "no-initialize" | "hook" | "currencies" | "no-liquidity"

/**
 * A campaign's pool in Uniswap's PoolManager, from the logs of the campaign's transaction. A pool
 * whose hook is not ChimeraHook404 is skipped.
 */
export function chimeraLaunchPool(
  campaign: { txHash: Hash; poolId: Hash; token: Address },
  logs: ChainLog[],
): { pool: ChimeraLaunchPool } | { skip: ChimeraLaunchSkip } {
  const found = launchPool({ ...campaign, poolManager: UNISWAP_V4_POOL_MANAGER }, logs)
  if (!("pool" in found)) return found
  return found.pool.hook !== CHIMERA_HOOK ? { skip: "hook" } : { pool: found.pool }
}

/** The `launchpad.launch` of a Chimera campaign: the token trades in its pool from the first block. */
export function chimeraLaunchEvent(
  c: { token: Address; creator: Address; poolId: Hash },
  ctx: { quoteAsset: Address; supply: bigint; name: string | null; ticker: string | null },
  m: LogMeta,
): LaunchEvent {
  return {
    type: "launchpad.launch",
    v: SCHEMA_VERSION,
    chainId: 57073,
    launchpad: "chimera",
    token: c.token,
    launchId: chimeraLaunchId(c.token),
    txHash: m.txHash,
    logIndex: m.logIndex,
    blockNumber: m.blockNumber.toString(),
    blockTimestamp: m.blockTimestamp,
    hook: CHIMERA_HOOK,
    creator: c.creator,
    name: shortName(ctx.name),
    ticker: shortTicker(ctx.ticker),
    description: null,
    imageUrl: null,
    links: { telegram: null, twitter: null, website: null },
    quoteAsset: ctx.quoteAsset,
    targetRaise: null,
    totalSupply: ctx.supply.toString(),
    startsInPool: true,
    poolId: c.poolId,
    poolManager: UNISWAP_V4_POOL_MANAGER,
    customHook: false,
    hookModules: null,
  }
}
