import { type Address, erc20Abi } from "viem"
import { cleanErc20Text, type StateReader } from "../inkypump/state"
import { SENTRYLAUNCHER_FEE_SCHEDULE, sentrylauncherFeeScheduleAbi } from "./constants"

const MAX_FEE_BPS = 10_000n

/** The total a V5 token takes on each trade: its schedule's shares summed. Null for no usable answer. */
export function sentrylauncherFeeBps(schedule: unknown): number | null {
  if (!Array.isArray(schedule) || schedule.length === 0) return null
  let total = 0n
  for (const share of schedule as { bps: bigint }[]) total += share.bps
  return total > MAX_FEE_BPS ? null : Number(total)
}

/**
 * `symbol()` and `name()` of each token and the fee of each V5 token at one block, in one multicall.
 * A read that fails gives null and leaves the others.
 */
export async function readSentrylauncherTokens(
  client: StateReader,
  tokens: { token: Address; v5: boolean }[],
  blockNumber: bigint,
): Promise<{ symbol: string | null; name: string | null; feeBps: number | null }[]> {
  if (tokens.length === 0) return []
  const results = await client.multicall({
    allowFailure: true,
    blockNumber,
    contracts: tokens.flatMap(({ token, v5 }) => [
      { address: token, abi: erc20Abi, functionName: "symbol" } as const,
      { address: token, abi: erc20Abi, functionName: "name" } as const,
      ...(v5
        ? [
            {
              address: SENTRYLAUNCHER_FEE_SCHEDULE,
              abi: sentrylauncherFeeScheduleAbi,
              functionName: "schedule",
              args: [token],
            } as const,
          ]
        : []),
    ]),
  })
  let i = 0
  return tokens.map(({ v5 }) => {
    const symbol = cleanErc20Text(results[i++])
    const name = cleanErc20Text(results[i++])
    const schedule = v5 ? results[i++] : undefined
    return {
      symbol,
      name,
      feeBps: sentrylauncherFeeBps(schedule?.status === "success" ? schedule.result : undefined),
    }
  })
}
