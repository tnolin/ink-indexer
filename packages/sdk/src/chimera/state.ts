import { type Address, parseAbi } from "viem"
import type { StateReader } from "../inkypump/state"

const supplyAbi = parseAbi([
  "function totalSupply() view returns (uint256)",
  "function unit() view returns (uint256)",
  "function permanentSupply() view returns (uint256)",
])

/**
 * The supply of each Chimera token that activating or redeeming an NFT does not change:
 * `totalSupply + permanentSupply × unit`. Activating an NFT burns `unit` tokens and makes the NFT
 * permanent, so `totalSupply` alone shrinks with every activation. One multicall; null for a token
 * whose reads revert.
 */
export async function readChimeraSupplies(
  client: StateReader,
  items: { token: Address; collection: Address }[],
  blockNumber: bigint,
): Promise<(bigint | null)[]> {
  if (items.length === 0) return []
  const results = await client.multicall({
    allowFailure: true,
    blockNumber,
    contracts: items.flatMap((i) => [
      { address: i.token, abi: supplyAbi, functionName: "totalSupply" } as const,
      { address: i.token, abi: supplyAbi, functionName: "unit" } as const,
      { address: i.collection, abi: supplyAbi, functionName: "permanentSupply" } as const,
    ]),
  })
  return items.map((_, i) => {
    const [total, unit, permanent] = results.slice(i * 3, i * 3 + 3)
    if (
      total?.status !== "success" ||
      unit?.status !== "success" ||
      permanent?.status !== "success"
    )
      return null
    return (total.result as bigint) + (permanent.result as bigint) * (unit.result as bigint)
  })
}
