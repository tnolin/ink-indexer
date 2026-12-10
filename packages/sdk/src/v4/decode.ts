import { type Address, decodeEventLog, type Hash, type Hex, parseAbi } from "viem"
import { INITIALIZE_TOPIC, MODIFY_LIQUIDITY_TOPIC, SWAP_TOPIC, TRANSFER_TOPIC } from "./constants"

const swapAbi = parseAbi([
  "event Swap(bytes32 indexed id, address indexed sender, int128 amount0, int128 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick, uint24 fee)",
])
const initializeAbi = parseAbi([
  "event Initialize(bytes32 indexed id, address indexed currency0, address indexed currency1, uint24 fee, int24 tickSpacing, address hooks, uint160 sqrtPriceX96, int24 tick)",
])
const modifyLiquidityAbi = parseAbi([
  "event ModifyLiquidity(bytes32 indexed id, address indexed sender, int24 tickLower, int24 tickUpper, int256 liquidityDelta, bytes32 salt)",
])
const transferAbi = parseAbi([
  "event Transfer(address indexed from, address indexed to, uint256 value)",
])

/**
 * A PoolManager `Swap`. `amount0` and `amount1` are the swapper's balance change: the currency it
 * pays is negative, the currency it receives is positive. `sender` is the contract that called the
 * PoolManager, usually a router, not the transaction's sender.
 */
export type V4Swap = {
  poolId: Hash
  sender: Address
  amount0: bigint
  amount1: bigint
  sqrtPriceX96: bigint
  liquidity: bigint
  tick: number
  fee: number
}

const lower = (a: string) => a.toLowerCase() as Address

/** Decodes a PoolManager `Swap` log. Null for any other topic0 and for data that does not decode. Does not check the emitter. */
export function decodeSwap(log: { topics: readonly Hex[]; data: Hex }): V4Swap | null {
  if (log.topics[0] !== SWAP_TOPIC) return null
  let args: ReturnType<typeof decodeEventLog<typeof swapAbi>>["args"]
  try {
    ;({ args } = decodeEventLog({
      abi: swapAbi,
      topics: log.topics as [Hex, ...Hex[]],
      data: log.data,
    }))
  } catch {
    // Truncated data: one malformed log must not fail a span.
    return null
  }
  return {
    poolId: args.id.toLowerCase() as Hash,
    sender: lower(args.sender),
    amount0: args.amount0,
    amount1: args.amount1,
    sqrtPriceX96: args.sqrtPriceX96,
    liquidity: args.liquidity,
    tick: args.tick,
    fee: args.fee,
  }
}

/**
 * Decodes an ERC-20 `Transfer` log. Null for any other topic0, and for an ERC-721 `Transfer`,
 * which shares the topic0 but indexes the token id as a fourth topic, and for data that does not decode.
 */
export function decodeTransfer(log: {
  topics: readonly Hex[]
  data: Hex
}): { from: Address; to: Address; value: bigint } | null {
  if (log.topics[0] !== TRANSFER_TOPIC || log.topics.length !== 3) return null
  let args: ReturnType<typeof decodeEventLog<typeof transferAbi>>["args"]
  try {
    ;({ args } = decodeEventLog({
      abi: transferAbi,
      topics: log.topics as [Hex, ...Hex[]],
      data: log.data,
    }))
  } catch {
    return null
  }
  return { from: lower(args.from), to: lower(args.to), value: args.value }
}

/** A PoolManager `Initialize` or `ModifyLiquidity`: what a pool's launch writes. */
export type PoolLaunchLog =
  | {
      kind: "initialize"
      poolId: Hash
      currency0: Address
      currency1: Address
      fee: number
      tickSpacing: number
      hooks: Address
      sqrtPriceX96: bigint
      tick: number
    }
  | {
      kind: "modifyLiquidity"
      poolId: Hash
      sender: Address
      tickLower: number
      tickUpper: number
      liquidityDelta: bigint
    }

/** Decodes a PoolManager `Initialize` or `ModifyLiquidity` log. Null for any other topic0 and for data that does not decode. Does not check the emitter. */
export function decodePoolLaunchLog(log: {
  topics: readonly Hex[]
  data: Hex
}): PoolLaunchLog | null {
  const topics = log.topics as [Hex, ...Hex[]]
  try {
    if (log.topics[0] === INITIALIZE_TOPIC) {
      const { args } = decodeEventLog({ abi: initializeAbi, topics, data: log.data })
      return {
        kind: "initialize",
        poolId: args.id.toLowerCase() as Hash,
        currency0: lower(args.currency0),
        currency1: lower(args.currency1),
        fee: args.fee,
        tickSpacing: args.tickSpacing,
        hooks: lower(args.hooks),
        sqrtPriceX96: args.sqrtPriceX96,
        tick: args.tick,
      }
    }
    if (log.topics[0] === MODIFY_LIQUIDITY_TOPIC) {
      const { args } = decodeEventLog({ abi: modifyLiquidityAbi, topics, data: log.data })
      return {
        kind: "modifyLiquidity",
        poolId: args.id.toLowerCase() as Hash,
        sender: lower(args.sender),
        tickLower: args.tickLower,
        tickUpper: args.tickUpper,
        liquidityDelta: args.liquidityDelta,
      }
    }
  } catch {
    // Truncated data: one malformed log must not fail a span.
  }
  return null
}
