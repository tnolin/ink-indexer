import type { LaunchEvent } from "@ink-indexer/events"
import { SCHEMA_VERSION } from "@ink-indexer/events"
import { type Address, type Hash, pad } from "viem"
import type { LogMeta } from "../inkypump/events"
import { cleanText } from "../metadata"
import { CHIMERA_HOOK } from "../nft/constants"
import type { ChainLog } from "../types"
import { UNISWAP_V4_POOL_MANAGER } from "../v4/constants"
import { decodePoolLaunchLog } from "../v4/decode"

/** A Chimera token is identified by its address: campaign ids repeat per factory. */
export function chimeraLaunchId(token: Address): Hash {
  return pad(token, { size: 32 })
}

export type ChimeraLaunchPool = {
  quoteAsset: Address
  tokenIsCurrency0: boolean
  hook: Address
  tickLower: number
  tickUpper: number
}

export type ChimeraLaunchSkip = "no-initialize" | "hook" | "currencies" | "no-liquidity"

/**
 * A campaign's pool from the PoolManager's `Initialize` and `ModifyLiquidity` logs of its block.
 * Only logs of the campaign's transaction, from the PoolManager, for the campaign's pool count. The
 * launch range is the first `ModifyLiquidity` that adds liquidity. A pool whose hook is not
 * ChimeraHook404, or whose currencies do not include the token, is skipped.
 */
export function chimeraLaunchPool(
  campaign: { txHash: Hash; poolId: Hash; token: Address },
  logs: ChainLog[],
): { pool: ChimeraLaunchPool } | { skip: ChimeraLaunchSkip } {
  const decoded = logs
    .filter(
      (l) =>
        l.transactionHash === campaign.txHash &&
        l.address.toLowerCase() === UNISWAP_V4_POOL_MANAGER &&
        l.topics[1]?.toLowerCase() === campaign.poolId,
    )
    .flatMap((l) => decodePoolLaunchLog(l) ?? [])
    .filter((d) => d.poolId === campaign.poolId)
  const init = decoded.find((d) => d.kind === "initialize")
  if (init?.kind !== "initialize") return { skip: "no-initialize" }
  if (init.hooks !== CHIMERA_HOOK) return { skip: "hook" }
  const tokenIsCurrency0 = init.currency0 === campaign.token
  if (!tokenIsCurrency0 && init.currency1 !== campaign.token) return { skip: "currencies" }
  const range = decoded.find((d) => d.kind === "modifyLiquidity" && d.liquidityDelta > 0n)
  if (range?.kind !== "modifyLiquidity") return { skip: "no-liquidity" }
  return {
    pool: {
      quoteAsset: tokenIsCurrency0 ? init.currency1 : init.currency0,
      tokenIsCurrency0,
      hook: init.hooks,
      tickLower: range.tickLower,
      tickUpper: range.tickUpper,
    },
  }
}

const MAX_NAME = 100
const MAX_TICKER = 32

/** Cleaned text cut to `max` characters; null when nothing is left. */
const orNull = (s: string | null, max: number) =>
  s === null ? null : cleanText(cleanText(s).slice(0, max)) || null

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
    name: orNull(ctx.name, MAX_NAME),
    ticker: orNull(ctx.ticker, MAX_TICKER),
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
