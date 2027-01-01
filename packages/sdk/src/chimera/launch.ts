import type { LaunchEvent } from "@ink-indexer/events"
import { SCHEMA_VERSION } from "@ink-indexer/events"
import { type Address, type Hash, pad } from "viem"
import type { LogMeta } from "../inkypump/events"
import { shortName, shortTicker } from "../metadata"
import { CALAMARI_POOL_MANAGER } from "../tsunami/constants"
import type { ChainLog } from "../types"
import { UNISWAP_V4_POOL_MANAGER } from "../v4/constants"
import { type LaunchPool, launchPool } from "../v4/launch"

/** A Chimera token is identified by its address: campaign ids repeat per factory. */
export function chimeraLaunchId(token: Address): Hash {
  return pad(token, { size: 32 })
}

export type ChimeraLaunchPool = LaunchPool & { poolManager: Address }

export type ChimeraLaunchSkip = "no-initialize" | "two-managers" | "currencies" | "no-liquidity"

const POOL_MANAGERS: readonly Address[] = [UNISWAP_V4_POOL_MANAGER, CALAMARI_POOL_MANAGER]

/**
 * A campaign's pool, from the logs of the campaign's transaction in Uniswap's or Calamari's
 * PoolManager. The pool id comes from the trusted factory, so the hook and quote asset of that pool
 * are taken as they are. A pool id does not name its PoolManager: the liquidity must come from the
 * one that emitted `Initialize`, and an id initialized in both is skipped.
 */
export function chimeraLaunchPool(
  campaign: { txHash: Hash; poolId: Hash; token: Address },
  logs: ChainLog[],
): { pool: ChimeraLaunchPool } | { skip: ChimeraLaunchSkip } {
  const initialized = POOL_MANAGERS.flatMap((poolManager) => {
    const found = launchPool({ ...campaign, poolManager }, logs)
    return "skip" in found && found.skip === "no-initialize" ? [] : [{ poolManager, found }]
  })
  const [first, second] = initialized
  if (!first) return { skip: "no-initialize" }
  if (second) return { skip: "two-managers" }
  const { poolManager, found } = first
  return "pool" in found ? { pool: { ...found.pool, poolManager } } : found
}

/** The `launchpad.launch` of a Chimera campaign: the token trades in its pool from the first block. */
export function chimeraLaunchEvent(
  c: { token: Address; creator: Address; poolId: Hash },
  ctx: {
    quoteAsset: Address
    hook: Address
    poolManager: Address
    supply: bigint
    name: string | null
    ticker: string | null
  },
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
    hook: ctx.hook,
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
    poolManager: ctx.poolManager,
    customHook: false,
    hookModules: null,
  }
}
