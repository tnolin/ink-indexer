import type { LaunchEvent } from "@ink-indexer/events"
import { SCHEMA_VERSION } from "@ink-indexer/events"
import { type Address, type Hash, pad } from "viem"
import type { LogMeta } from "../inkypump/events"
import { type LaunchMetadataFields, shortName, shortTicker } from "../metadata"
import type { LaunchPool } from "../v4/launch"

/** A Sentry token is identified by its address. */
export function sentrylauncherLaunchId(token: Address): Hash {
  return pad(token, { size: 32 })
}

/** The `launchpad.launch` of a Sentry token: it trades in its pool from the first block. */
export function sentrylauncherLaunchEvent(
  d: { token: Address; creator: Address; poolId: Hash; poolManager: Address },
  ctx: {
    pool: LaunchPool
    supply: bigint
    name: string | null
    ticker: string | null
    metadata: LaunchMetadataFields | null
  },
  m: LogMeta,
): LaunchEvent {
  return {
    type: "launchpad.launch",
    v: SCHEMA_VERSION,
    chainId: 57073,
    launchpad: "sentrylauncher",
    token: d.token,
    launchId: sentrylauncherLaunchId(d.token),
    txHash: m.txHash,
    logIndex: m.logIndex,
    blockNumber: m.blockNumber.toString(),
    blockTimestamp: m.blockTimestamp,
    hook: ctx.pool.hook,
    creator: d.creator,
    name: shortName(ctx.name),
    ticker: shortTicker(ctx.ticker),
    description: ctx.metadata?.description ?? null,
    imageUrl: ctx.metadata?.imageUrl ?? null,
    links: ctx.metadata?.links ?? { telegram: null, twitter: null, website: null },
    quoteAsset: ctx.pool.quoteAsset,
    targetRaise: null,
    totalSupply: ctx.supply.toString(),
    startsInPool: true,
    poolId: d.poolId,
    poolManager: d.poolManager,
    customHook: false,
    hookModules: null,
  }
}
