// Prints Hookit.fun launches from the last 50,000 Ink blocks (about 14 hours).
// Run: pnpm tsx examples/decode-launches.ts   (set INK_RPC_HTTP_URL to use your own RPC)
import { decodeHookitLog, HOOKIT_BONDING_FACTORY, HOOKIT_MASTER_FACTORIES } from "@ink-indexer/sdk"
import { createPublicClient, http } from "viem"
import { ink } from "viem/chains"

const client = createPublicClient({
  chain: ink,
  transport: http(process.env.INK_RPC_HTTP_URL ?? "https://rpc-qnd.inkonchain.com"),
})
const head = await client.getBlockNumber()

for (let from = head - 49_999n; from <= head; from += 10_000n) {
  const to = from + 9_999n < head ? from + 9_999n : head
  const logs = await client.getLogs({
    address: [...HOOKIT_MASTER_FACTORIES, HOOKIT_BONDING_FACTORY],
    fromBlock: from,
    toBlock: to,
  })
  for (const log of logs) {
    const event = decodeHookitLog(log)
    if (event?.kind === "masterLaunched" || event?.kind === "classicLaunched")
      console.log(`block ${log.blockNumber}\ttoken ${event.token}\tcreator ${event.creator}`)
  }
}
