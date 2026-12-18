// Prints the 10 newest Hookit.fun launches.
// Run: pnpm tsx examples/decode-launches.ts   (set INK_RPC_HTTP_URL to use your own RPC)
import {
  decodeHookitLog,
  HOOKIT_BONDING_FACTORY,
  HOOKIT_MASTER_FACTORIES,
  HOOKIT_START_BLOCK,
} from "@ink-indexer/sdk"
import { createPublicClient, http } from "viem"
import { ink } from "viem/chains"

const client = createPublicClient({
  chain: ink,
  transport: http(process.env.INK_RPC_HTTP_URL ?? "https://rpc-qnd.inkonchain.com"),
})
const head = await client.getBlockNumber()

let wanted = 10
for (let to = head; wanted > 0 && to >= HOOKIT_START_BLOCK; to -= 10_000n) {
  const from = to - 9_999n > HOOKIT_START_BLOCK ? to - 9_999n : HOOKIT_START_BLOCK
  const logs = await client.getLogs({
    address: [...HOOKIT_MASTER_FACTORIES, HOOKIT_BONDING_FACTORY],
    fromBlock: from,
    toBlock: to,
  })
  logs.sort((a, b) => Number(b.blockNumber - a.blockNumber) || b.logIndex - a.logIndex)
  for (const log of logs) {
    const event = decodeHookitLog(log)
    if (event?.kind !== "masterLaunched" && event?.kind !== "classicLaunched") continue
    console.log(`block ${log.blockNumber}\ttoken ${event.token}\tcreator ${event.creator}`)
    if (--wanted === 0) break
  }
}
