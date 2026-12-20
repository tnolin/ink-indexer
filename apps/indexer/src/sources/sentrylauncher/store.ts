import { ZERO_ADDRESS } from "@ink-indexer/sdk"
import { chunks, s, writePools } from "../inkypump/store"
import type { Tx } from "../source"
import type { SentrylauncherBatch } from "./index"

/** Hooks, tokens and pools. Events, block hashes and the cursor are the store's. */
export async function writeRows(tx: Tx, batch: SentrylauncherBatch) {
  const hooks = batch.pools.map((p) => ({
    address: p.hook!,
    launchpad: "sentrylauncher",
    kind: "sentrylauncher",
    abi_family: "sentrylauncher",
    quote_asset: ZERO_ADDRESS,
    quote_decimals: 18,
    discovered_block: s(p.createdBlock),
  }))
  for (const part of chunks(hooks))
    await tx`insert into indexer.hooks ${tx(part)} on conflict (address) do nothing`
  const tokens = batch.tokens.map((t) => ({
    address: t.address,
    launchpad: "sentrylauncher",
    hook: t.hook,
    launch_id: t.launchId,
    name: t.name,
    ticker: t.ticker,
    creator: t.creator,
    created_block: s(t.createdBlock),
    created_at: t.createdAt,
    quote_asset: t.quoteAsset,
    total_supply: s(t.totalSupply),
    total_supply_block: s(t.createdBlock),
    target_raise: null,
    sale_supply: null,
    gain_bps: null,
    phase: "pool",
  }))
  for (const part of chunks(tokens))
    await tx`insert into indexer.tokens ${tx(part)} on conflict (address) do nothing`
  await writePools(tx, batch.pools)
}
