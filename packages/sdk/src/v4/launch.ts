import type { Address, Hash } from "viem"
import type { ChainLog } from "../types"
import { decodePoolLaunchLog } from "./decode"

export type LaunchPool = {
  quoteAsset: Address
  tokenIsCurrency0: boolean
  hook: Address
  tickLower: number
  tickUpper: number
}

/**
 * A token's pool from the `Initialize` and `ModifyLiquidity` logs of its launch block. Only logs of
 * the pool from its PoolManager count, and only those of `txHash` when it is given. The launch range
 * is the first `ModifyLiquidity` that adds liquidity.
 */
export function launchPool(
  at: { poolManager: Address; poolId: Hash; token: Address; txHash?: Hash },
  logs: ChainLog[],
):
  | { pool: LaunchPool; sqrtPriceX96: bigint }
  | { skip: "no-initialize" | "currencies" | "no-liquidity" } {
  const decoded = logs
    .filter(
      (l) =>
        (at.txHash === undefined || l.transactionHash === at.txHash) &&
        l.address.toLowerCase() === at.poolManager &&
        l.topics[1]?.toLowerCase() === at.poolId,
    )
    .flatMap((l) => decodePoolLaunchLog(l) ?? [])
  const init = decoded.find((d) => d.kind === "initialize")
  if (init?.kind !== "initialize") return { skip: "no-initialize" }
  const tokenIsCurrency0 = init.currency0 === at.token
  if (!tokenIsCurrency0 && init.currency1 !== at.token) return { skip: "currencies" }
  const range = decoded.find((d) => d.kind === "modifyLiquidity" && d.liquidityDelta > 0n)
  if (range?.kind !== "modifyLiquidity") return { skip: "no-liquidity" }
  return {
    sqrtPriceX96: init.sqrtPriceX96,
    pool: {
      quoteAsset: tokenIsCurrency0 ? init.currency1 : init.currency0,
      tokenIsCurrency0,
      hook: init.hooks,
      tickLower: range.tickLower,
      tickUpper: range.tickUpper,
    },
  }
}
