import { type Address, decodeEventLog, type Hash, type Hex, parseAbi } from "viem"
import { SENTRYLAUNCHER_TOPICS as T } from "./constants"

const launchAbi = parseAbi([
  "event TokenDeployed(address indexed token, string name, string symbol, address indexed creator, bytes32 indexed poolId)",
  "event Launched(address indexed token, address indexed creator, address indexed pair, bytes32 poolId)",
])

export type SentrylauncherLog =
  | {
      kind: "launched"
      token: Address
      creator: Address
      poolId: Hash
      /** Null for V4, whose launch event names no pair. */
      pair: Address | null
    }
  | { kind: "pairChange"; change: "added" | "removed" | "set"; pair: Address | null }
  | { kind: "upgraded"; implementation: Address }

const lower = (a: string) => a.toLowerCase() as Address
const addressTopic = (t: Hex | undefined): Address | null =>
  t === undefined ? null : lower(`0x${t.slice(26)}`)
const CHANGES: Record<Hex, "added" | "removed" | "set"> = {
  [T.baseTokenAdded]: "added",
  [T.stockBaseTokenAdded]: "added",
  [T.baseTokenRemoved]: "removed",
  [T.v5PairSet]: "set",
}

/** Decodes a Sentry factory log. Null for an unknown topic0 and for data that does not decode. Does not check the emitter. */
export function decodeSentrylauncherLog(log: {
  topics: readonly Hex[]
  data: Hex
}): SentrylauncherLog | null {
  const topic0 = log.topics[0]
  if (topic0 === undefined) return null
  if (topic0 === T.tokenDeployed || topic0 === T.launched) {
    try {
      const { eventName, args } = decodeEventLog({
        abi: launchAbi,
        topics: log.topics as [Hex, ...Hex[]],
        data: log.data,
      })
      return {
        kind: "launched",
        token: lower(args.token),
        creator: lower(args.creator),
        poolId: args.poolId.toLowerCase() as Hash,
        pair: eventName === "Launched" ? lower(args.pair) : null,
      }
    } catch {
      // Truncated data: one malformed log must not fail a span.
      return null
    }
  }
  if (topic0 === T.upgraded) {
    const implementation = addressTopic(log.topics[1])
    return implementation === null ? null : { kind: "upgraded", implementation }
  }
  const change = CHANGES[topic0]
  return change === undefined
    ? null
    : { kind: "pairChange", change, pair: addressTopic(log.topics[1]) }
}
