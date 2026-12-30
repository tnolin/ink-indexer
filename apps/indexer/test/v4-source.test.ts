import type { Sql } from "@ink-indexer/db"
import { resetDb, workerDatabaseUrl } from "@ink-indexer/db/testing"
import {
  CALAMARI_POOL_MANAGER,
  type ChainLog,
  DEAD_ADDRESS,
  decodeSwap,
  marketCap,
  NATIVE_QUOTE_ASSET,
  poolMarketCap,
  SWAP_TOPIC,
  TRANSFER_TOPIC,
  UNISWAP_V4_POOL_MANAGER,
  ZERO_ADDRESS,
} from "@ink-indexer/sdk"
import { type Address, type Hash, HttpRequestError, pad, toHex } from "viem"
import { describe, expect, it } from "vitest"
import { swapLog, transferLog } from "../../../packages/sdk/test/builders"
import {
  type CalamariFixtureName,
  loadCalamariFixture,
  loadNftFixture,
  loadV4Fixture,
  NFT_FIXTURES,
} from "../../../packages/sdk/test/fixtures"
import { BlockNotServedError } from "../src/errors"
import { inkypumpSource } from "../src/sources/inkypump/index"
import { type PoolEntry, PoolRegistry } from "../src/sources/pools"
import { v4Source } from "../src/sources/v4/index"
import { createStore } from "../src/store"
import { FakeChain } from "./fake-chain"
import { bond, launch, launchIdOf, tokenOf, trade } from "./scenario"
import {
  B,
  BUYER,
  burn,
  DEAD_KEY,
  entry,
  nextTx,
  POOL,
  Q96,
  ROUTER,
  SUPPLY,
  sender,
  swap,
  TOKEN,
} from "./v4-scenario"

function setup(head = B + 20n, registered: PoolEntry[] = [entry(1)], blockReads?: number) {
  const chain = new FakeChain(head)
  const pools = new PoolRegistry()
  for (const p of registered) pools.add(p, SUPPLY)
  const source = v4Source({ sql: {} as Sql, chain, logger: () => {}, pools, blockReads })
  /** Processes [from, to] as a backfill span, or as the live tick's with `live`. */
  const run = (to: bigint, from = B - 100n, live = false, readStateAt?: bigint | null) =>
    source.process(
      source.filters().map((f) => (f ? chain.logsIn(from, to, f) : [])),
      { toBlock: to, live, readStateAt },
    )
  return { chain, pools, source, run }
}

/** A transaction that accepts every statement, for a written batch whose rows the test does not read. */
const committedTx = (async () => []) as unknown as Parameters<
  ReturnType<typeof v4Source>["write"]
>[0]

describe("v4 source", () => {
  it("emits launchpad.swap for a registered pool with trader from the block", async () => {
    const f = loadV4Fixture("v4-inkypump-buy")
    const swapLogOf = f.logs.find((l) => decodeSwap(l) !== null)!
    const decoded = decodeSwap(swapLogOf)!
    const token = f.logs.find((l) => l.address !== UNISWAP_V4_POOL_MANAGER)!.address
    const { chain, run } = setup(f.blockNumber + 10n, [
      { ...entry(9), poolId: decoded.poolId, token },
    ])
    for (const l of f.logs) chain.add(l)
    chain.senders.set(f.blockNumber, {
      hash: chain.hashOf(f.blockNumber),
      senders: new Map(Object.entries(f.senders) as [Hash, Address][]),
    })
    const batch = await run(f.blockNumber, f.blockNumber)
    expect(batch.events).toHaveLength(1)
    expect(batch.events[0]).toMatchObject({
      block: f.blockNumber,
      blockHash: chain.hashOf(f.blockNumber),
      event: {
        type: "launchpad.swap",
        launchpad: "inkypump",
        token,
        launchId: launchIdOf(9),
        poolId: decoded.poolId,
        poolManager: UNISWAP_V4_POOL_MANAGER,
        side: "buy",
        trader: f.senders[f.txHash],
        router: decoded.sender,
        quoteAsset: NATIVE_QUOTE_ASSET,
        supply: String(SUPPLY),
        txHash: f.txHash,
        logIndex: swapLogOf.logIndex,
        blockNumber: String(f.blockNumber),
        blockTimestamp: Number(f.blockNumber),
      },
    })
    expect(batch.trades).toEqual([
      {
        txHash: f.txHash,
        logIndex: swapLogOf.logIndex,
        token,
        poolId: decoded.poolId,
        side: "buy",
        trader: f.senders[f.txHash],
        amountIn: -decoded.amount0,
        amountOut: decoded.amount1,
        block: f.blockNumber,
      },
    ])
  })

  it("ignores swaps in unregistered pools and makes no sender read", async () => {
    const { chain, source } = setup()
    swap(chain, { block: B, poolId: launchIdOf(2) })
    const batch = await source.process([chain.logsIn(0n, B), []], { toBlock: B, live: false })
    expect(batch.events).toEqual([])
    expect(batch.trades).toEqual([])
    expect(batch.blocks).toEqual([])
    expect(chain.getBlockSendersCalls).toBe(0)
  })

  it("ignores a swap that moves no token", async () => {
    const { chain, pools, run } = setup()
    pools.setDead(TOKEN, 0n, B - 50n)
    const tx = nextTx()
    chain.add(
      swapLog(
        {
          poolId: POOL,
          sender: ROUTER,
          amount0: 10n ** 15n,
          amount1: 0n,
          sqrtPriceX96: Q96,
          liquidity: 10n ** 21n,
        },
        { blockNumber: B, transactionHash: tx, logIndex: 0 },
      ),
    )
    sender(chain, B, tx, BUYER)
    const batch = await run(B)
    expect(batch.events).toEqual([])
    expect(batch.trades).toEqual([])
    expect(chain.getBlockSendersCalls).toBe(0)
  })

  it("ignores transfers that do not go to the dead address", async () => {
    const { chain, source, pools } = setup()
    chain.add(
      transferLog(
        { from: BUYER, to: ROUTER, value: 5n },
        { address: TOKEN, blockNumber: B, transactionHash: nextTx() },
      ),
    )
    const batch = await source.process([[], chain.logsIn(0n, B)], { toBlock: B, live: false })
    expect(batch.blocks).toEqual([])
    expect(pools.marks(TOKEN)?.deadBalance).toBe(0n)
  })

  it("one getBlockSenders call per block with tracked swaps", async () => {
    const { chain, run } = setup()
    swap(chain, { block: B, logIndex: 0 })
    swap(chain, { block: B, logIndex: 1 })
    swap(chain, { block: B + 1n })
    const batch = await run(B + 1n)
    expect(batch.events).toHaveLength(3)
    expect(chain.getBlockSendersCalls).toBe(2)
  })

  it("a block hash that differs from the logs fails the span", async () => {
    const { chain, run } = setup()
    const tx = swap(chain, { block: B })
    chain.senders.set(B, { hash: chain.hashOf(B + 1n), senders: new Map([[tx, BUYER]]) })
    await expect(run(B)).rejects.toBeInstanceOf(BlockNotServedError)
  })

  it("a block the endpoint does not serve fails the span", async () => {
    const { chain, run } = setup()
    swap(chain, { block: B })
    chain.senders.delete(B)
    await expect(run(B)).rejects.toBeInstanceOf(BlockNotServedError)
  })

  it("a swap whose tx has no sender fails the span", async () => {
    const { chain, run } = setup()
    swap(chain, { block: B })
    chain.senders.set(B, { hash: chain.hashOf(B), senders: new Map() })
    await expect(run(B)).rejects.toBeInstanceOf(BlockNotServedError)
  })

  it("the batch lists each block with a kept log and its hash", async () => {
    const { chain, pools, run } = setup()
    pools.setDead(TOKEN, 0n, B - 50n)
    swap(chain, { block: B })
    burn(chain, { block: B + 1n, value: 1n })
    swap(chain, { block: B + 2n, poolId: launchIdOf(2) })
    const batch = await run(B + 2n)
    expect(batch.blocks).toEqual([
      { number: B, hash: chain.hashOf(B) },
      { number: B + 1n, hash: chain.hashOf(B + 1n) },
    ])
  })

  it("market cap subtracts the dead balance", async () => {
    const { chain, run } = setup()
    chain.balances.set(DEAD_KEY, SUPPLY / 4n)
    swap(chain, { block: B })
    const batch = await run(B)
    expect(batch.events[0]!.event).toMatchObject({
      supply: String((SUPPLY * 3n) / 4n),
      marketCap: String((SUPPLY * 3n) / 4n),
    })
  })

  it("in a backfill, the first dead balance is read at the head and stamped there", async () => {
    const { chain, pools, run } = setup(B + 120n)
    chain.balances.set(DEAD_KEY, 100n)
    burn(chain, { block: B + 110n, value: 7n })
    const first = await run(B + 100n)
    expect(first.dead).toEqual([{ token: TOKEN, balance: 100n, block: B + 120n }])
    expect(pools.marks(TOKEN)).toMatchObject({ deadBalance: 100n, deadBalanceBlock: B + 120n })
    expect(chain.getBlockNumberCalls).toBe(1)
    expect(chain.balanceReads).toEqual([B + 120n])

    const second = await run(B + 120n, B + 101n)
    expect(second.dead).toEqual([])
    expect(pools.marks(TOKEN)).toMatchObject({ deadBalance: 100n, deadBalanceBlock: B + 120n })
    expect(chain.balanceReads).toEqual([B + 120n])
  })

  it("a backfill span reads unread dead balances at the block it is given, not at the chain head", async () => {
    const { chain, pools, run } = setup(B + 120n)
    chain.balances.set(DEAD_KEY, 100n)
    // The head is a block the endpoints may not serve yet; the block it is given is.
    const read = chain.readBalances.bind(chain)
    chain.readBalances = async (pairs, block) => {
      if (block > B + 95n) throw Object.assign(new Error("header not found"), { code: -32000 })
      return read(pairs, block)
    }
    swap(chain, { block: B })
    const batch = await run(B + 100n, B - 100n, false, B + 90n)
    expect(batch.dead).toEqual([{ token: TOKEN, balance: 100n, block: B + 90n }])
    expect(pools.marks(TOKEN)).toMatchObject({ deadBalance: 100n, deadBalanceBlock: B + 90n })
    expect(chain.getBlockNumberCalls).toBe(0)
  })

  it("a reload with an unchanged registry reads no dead balance again", async () => {
    const { chain, pools, source, run } = setup(B + 120n)
    pools.setDead(TOKEN, 0n, B - 50n)
    // The first reload follows the token for the first time, so it is read once.
    await source.reload()
    // The span is written, so its read is kept.
    await source.write(committedTx, await run(B + 100n))
    expect(chain.balanceReads).toHaveLength(1)
    await source.reload()
    await source.reload()
    await run(B + 110n, B + 101n)
    expect(chain.balanceReads).toHaveLength(1)
  })

  it("in the live tick, the first dead balance is read at the span's end and stamped there", async () => {
    const { chain, pools, run } = setup(B + 120n)
    chain.balances.set(DEAD_KEY, 100n)
    burn(chain, { block: B + 90n, value: 7n })
    burn(chain, { block: B + 110n, value: 5n })
    const first = await run(B + 100n, B - 100n, true)
    expect(first.dead).toEqual([{ token: TOKEN, balance: 100n, block: B + 100n }])
    expect(pools.marks(TOKEN)).toMatchObject({ deadBalance: 100n, deadBalanceBlock: B + 100n })
    expect(chain.getBlockNumberCalls).toBe(0)
    expect(chain.balanceReads).toEqual([B + 100n])

    // A burn after the read block raises the balance.
    const second = await run(B + 120n, B + 101n, true)
    expect(second.dead).toEqual([{ token: TOKEN, balance: 105n, block: B + 110n }])
    expect(chain.balanceReads).toEqual([B + 100n])
  })

  it("a dead balance read the endpoint refuses fails the span as not served", async () => {
    const { chain, run } = setup()
    chain.readBalances = async () => {
      throw Object.assign(new Error("header not found"), { code: -32000 })
    }
    swap(chain, { block: B })
    await expect(run(B, B - 100n, true)).rejects.toEqual(new BlockNotServedError(B))
  })

  it("a block read the endpoint refuses fails the span as not served", async () => {
    const { chain, pools, run } = setup()
    pools.setDead(TOKEN, 0n, B - 50n)
    chain.getBlockSenders = async () => {
      throw Object.assign(new Error("header not found"), { code: -32000 })
    }
    swap(chain, { block: B })
    await expect(run(B, B - 100n, true)).rejects.toEqual(new BlockNotServedError(B))
  })

  it("a refused read stays a transport error when every endpoint is down", async () => {
    const { chain, run } = setup()
    const down = new HttpRequestError({ url: "http://rpc.test", details: "fetch failed" })
    chain.readBalances = async () => {
      throw down
    }
    swap(chain, { block: B })
    await expect(run(B, B - 100n, true)).rejects.toBe(down)
  })

  it("a transfer to the dead address lowers the next swap's market cap", async () => {
    const { chain, pools, run } = setup()
    pools.setDead(TOKEN, 0n, B - 50n)
    swap(chain, { block: B - 1n })
    burn(chain, { block: B, value: SUPPLY / 4n, logIndex: 0 })
    burn(chain, { block: B, value: SUPPLY / 4n, logIndex: 1 })
    swap(chain, { block: B, logIndex: 2 })
    const batch = await run(B)
    expect(batch.events.map((e) => e.event)).toMatchObject([
      { marketCap: String(SUPPLY) },
      { marketCap: String(SUPPLY / 2n) },
    ])
    expect(batch.dead).toEqual([{ token: TOKEN, balance: SUPPLY / 2n, block: B }])
    expect(chain.readBalancesCalls).toBe(0)
  })

  it("ath carries over from the curve", async () => {
    const { chain, pools, run } = setup()
    pools.bumpAth(TOKEN, SUPPLY * 10n, B - 5n)
    swap(chain, { block: B })
    swap(chain, { block: B + 1n, sqrtPriceX96: Q96 / 4n })
    const batch = await run(B + 1n)
    expect(batch.events.map((e) => e.event)).toMatchObject([
      { marketCap: String(SUPPLY), athMarketCap: String(SUPPLY * 10n) },
      { marketCap: String(SUPPLY * 16n), athMarketCap: String(SUPPLY * 16n) },
    ])
    expect(batch.ath).toEqual([{ token: TOKEN, marketCap: SUPPLY * 16n, block: B + 1n }])
  })

  it("ath rows are empty when no swap passes the ath", async () => {
    const { chain, pools, run } = setup()
    pools.bumpAth(TOKEN, SUPPLY * 10n, B - 5n)
    swap(chain, { block: B })
    expect((await run(B)).ath).toEqual([])
  })

  it("two swaps in one transaction get their own events and one trader", async () => {
    const { chain, run } = setup()
    const tx = nextTx()
    swap(chain, { block: B, tx, logIndex: 3 })
    swap(chain, { block: B, tx, logIndex: 5, side: "sell" })
    const batch = await run(B)
    expect(batch.events.map((e) => e.event)).toMatchObject([
      { txHash: tx, logIndex: 3, trader: BUYER, side: "buy" },
      { txHash: tx, logIndex: 5, trader: BUYER, side: "sell" },
    ])
    expect(batch.trades.map((t) => [t.logIndex, t.side, t.amountIn, t.amountOut])).toEqual([
      [3, "buy", 10n ** 15n, 10n ** 20n],
      [5, "sell", 10n ** 20n, 10n ** 15n],
    ])
    expect(chain.getBlockSendersCalls).toBe(1)
  })

  it("a pool registered in the span has its swaps indexed without another request", async () => {
    const { chain, pools, source } = setup(B + 20n, [])
    const filters = source.filters()
    swap(chain, { block: B + 3n })
    const logs = filters.map((f) => chain.logsIn(B, B + 5n, f!))
    pools.add({ ...entry(1), createdBlock: B + 2n }, SUPPLY)
    const batch = await source.process(logs, { toBlock: B + 5n, live: false })
    expect(batch.events.map((e) => e.event.type)).toEqual(["launchpad.swap"])
    expect(chain.getLogsCalls).toEqual([])
  })

  it("the filters are the same with no pool registered and with 500", () => {
    const expected = [
      { address: [UNISWAP_V4_POOL_MANAGER, CALAMARI_POOL_MANAGER], topics: [SWAP_TOPIC] },
      { topics: [TRANSFER_TOPIC, null, [pad(DEAD_ADDRESS), pad(ZERO_ADDRESS)]] },
    ]
    expect(setup(B, []).source.filters()).toEqual(expected)
    const many = Array.from({ length: 500 }, (_, i) => ({
      ...entry(i + 1),
      poolId: launchIdOf(i + 1),
      token: tokenOf(i + 1),
    }))
    expect(setup(B, many).source.filters()).toEqual(expected)
  })

  /** Runs one burn or swap log through a source that records its warnings. */
  async function warningsFor(swaps: ChainLog[], burns: ChainLog[]) {
    const chain = new FakeChain(B + 20n)
    const pools = new PoolRegistry()
    pools.add(entry(1), SUPPLY)
    const warnings: string[] = []
    const logger = (level: string, msg: string) => void (level === "warn" && warnings.push(msg))
    const source = v4Source({ sql: {} as Sql, chain, logger, pools })
    const batch = await source.process([swaps, burns], { toBlock: B + 20n, live: false })
    return { warnings, batch }
  }

  it("an ERC-721 burn logs no warning", async () => {
    const nftBurn = NFT_FIXTURES.flatMap(loadNftFixture).find(
      (l) => l.topics.length === 4 && l.topics[0] === TRANSFER_TOPIC && BigInt(l.topics[2]!) === 0n,
    )!
    const { warnings, batch } = await warningsFor([], [nftBurn])
    expect(warnings).toEqual([])
    expect(batch.blocks).toEqual([])
    expect(batch.events).toEqual([])
  })

  it("an undecodable swap warns only in a registered pool (synthetic)", async () => {
    const chain = new FakeChain(B + 20n)
    swap(chain, { block: B })
    const log = { ...chain.logsIn(B, B)[0]!, data: "0x" as const }
    const other = { ...log, topics: [log.topics[0]!, launchIdOf(2), log.topics[2]!] as Hash[] }
    expect((await warningsFor([other], [])).warnings).toEqual([])
    expect((await warningsFor([log], [])).warnings).toEqual(["dropped a log that does not decode"])
  })
})

describe("v4 source in Calamari pools", () => {
  const USDC = "0x2d270e6886d130d724215a266106e6832161eaed" as Address
  const WNVDAX = "0xa8ddb5cd96b5222afe198316e9a57caa642850d5" as Address
  const POOLS: Record<
    CalamariFixtureName,
    { token: Address; quote: Address; tokenIsCurrency0: boolean; quoteDecimals: number }
  > = {
    // The GM token is currency1 against native ETH (the zero address).
    "calamari-swap-gm": {
      token: "0x1d6a5f9e7f00f89b764262a776fcf27159a6a0cc",
      quote: NATIVE_QUOTE_ASSET,
      tokenIsCurrency0: false,
      quoteDecimals: 18,
    },
    "calamari-swap-gm-first": {
      token: "0x1d6a5f9e7f00f89b764262a776fcf27159a6a0cc",
      quote: NATIVE_QUOTE_ASSET,
      tokenIsCurrency0: false,
      quoteDecimals: 18,
    },
    "calamari-swap-moved": {
      token: "0x9ea7eecd0cddcdd0d287cd37f6c6ad6e320d9c9d",
      quote: NATIVE_QUOTE_ASSET,
      tokenIsCurrency0: false,
      quoteDecimals: 18,
    },
    // USDC sorts below the token, so the token is currency1 and the quote has 6 decimals.
    "calamari-swap-usdc": {
      token: "0xb600d140dd47d92985304cb2fd061d70a8217bb4",
      quote: USDC,
      tokenIsCurrency0: false,
      quoteDecimals: 6,
    },
    // The token sorts below its quote, so it is currency0.
    "calamari-swap-wnvdax": {
      token: "0x074ac2e3223b1ea149b8c0f5404b73612ad64179",
      quote: WNVDAX,
      tokenIsCurrency0: true,
      quoteDecimals: 18,
    },
  }

  /** The recorded transaction in a chain, with a registry holding the swap's pool on Calamari. */
  function recorded(name: CalamariFixtureName, manager: Address = CALAMARI_POOL_MANAGER) {
    const f = loadCalamariFixture(name)
    const logs = f.logs.filter((l) => decodeSwap(l) !== null)
    const decoded = decodeSwap(logs[0]!)!
    const p = POOLS[name]
    const { chain, pools, source, run } = setup(f.blockNumber + 10n, [
      {
        poolId: decoded.poolId,
        poolManager: CALAMARI_POOL_MANAGER,
        token: p.token,
        launchId: pad(p.token, { size: 32 }),
        launchpad: "tsunami",
        quoteAsset: p.quote,
        tokenIsCurrency0: p.tokenIsCurrency0,
        createdBlock: f.blockNumber - 10n,
      },
    ])
    for (const l of f.logs)
      chain.add({ ...l, address: l.address === logs[0]!.address ? manager : l.address })
    chain.senders.set(f.blockNumber, {
      hash: chain.hashOf(f.blockNumber),
      senders: new Map(Object.entries(f.senders) as [Hash, Address][]),
    })
    return { f, decoded, p, chain, pools, source, run: () => run(f.blockNumber, f.blockNumber) }
  }

  it("a Calamari swap in a registered Calamari pool is indexed", async () => {
    const { f, decoded, p, run } = recorded("calamari-swap-gm")
    const batch = await run()
    expect(batch.events).toHaveLength(1)
    expect(batch.events[0]?.event).toMatchObject({
      type: "launchpad.swap",
      launchpad: "tsunami",
      token: p.token,
      poolId: decoded.poolId,
      poolManager: CALAMARI_POOL_MANAGER,
      side: "buy",
      trader: f.senders[f.txHash],
      router: decoded.sender,
      quoteAsset: NATIVE_QUOTE_ASSET,
      // Recorded: 0.000495 ETH paid for 708.476731883691433815 GM.
      quoteAmount: "495000000000000",
      tokenAmount: "708476731883691433815",
    })
  })

  it("a Calamari-shaped swap from the Uniswap PoolManager for a Calamari pool id is ignored (synthetic)", async () => {
    // The swap request covers both PoolManagers, so the re-addressed log is fetched and only the
    // emitter check keeps it out.
    const { f, chain, pools, source } = recorded("calamari-swap-gm", UNISWAP_V4_POOL_MANAGER)
    pools.add(entry(1), SUPPLY)
    const [swapRequest] = source.filters()
    const batch = await source.process(
      [chain.logsIn(f.blockNumber, f.blockNumber, swapRequest!), []],
      { toBlock: f.blockNumber, live: false },
    )
    expect(batch.events).toEqual([])
    expect(batch.trades).toEqual([])
    expect(chain.getBlockSendersCalls).toBe(0)
  })

  it("a swap from another contract for a registered pool id is ignored (synthetic)", async () => {
    const { f, chain, source } = recorded(
      "calamari-swap-gm",
      "0x00000000000000000000000000000000000000f9",
    )
    const batch = await source.process(
      [chain.logsIn(f.blockNumber, f.blockNumber, { topics: [SWAP_TOPIC] }), []],
      {
        toBlock: f.blockNumber,
        live: false,
      },
    )
    expect(batch.events).toEqual([])
  })

  it("swaps in a Uniswap pool and a Calamari pool are both indexed in one span", async () => {
    const { f, chain, pools, source } = recorded("calamari-swap-gm")
    pools.add(entry(1), SUPPLY)
    swap(chain, { block: B })
    const batch = await source.process(
      source.filters().map((flt) => (flt ? chain.logsIn(B - 100n, f.blockNumber, flt) : [])),
      { toBlock: f.blockNumber, live: false },
    )
    expect(batch.events.map((e) => (e.event as { poolManager: string }).poolManager)).toEqual([
      UNISWAP_V4_POOL_MANAGER,
      CALAMARI_POOL_MANAGER,
    ])
  })

  it("a Calamari pool registered in the span has its swaps indexed without another request", async () => {
    const { f, decoded, p, chain, pools } = recorded("calamari-swap-gm")
    const entryOf = pools.byId(decoded.poolId)!
    const late = setup(f.blockNumber + 10n, [])
    for (const l of f.logs) late.chain.add(l)
    late.chain.senders.set(f.blockNumber, chain.senders.get(f.blockNumber)!)
    const logs = late.source.filters().map((flt) => late.chain.logsIn(0n, f.blockNumber, flt!))
    late.pools.add({ ...entryOf, createdBlock: f.blockNumber - 1n }, SUPPLY)
    const batch = await late.source.process(logs, { toBlock: f.blockNumber, live: false })
    expect(batch.events).toHaveLength(1)
    expect(batch.events[0]?.event).toMatchObject({
      token: p.token,
      poolManager: CALAMARI_POOL_MANAGER,
    })
    expect(late.chain.getLogsCalls).toEqual([])
  })

  const QUOTE_LIQUIDITY = {
    // Post-swap liquidity 49,827,707,290,221,572 at √P 1.587e39 (USDC is currency0): 2.48684 USDC.
    "calamari-swap-usdc": "2486840",
    // Liquidity 102,124,144,697,556,272,531,684 at √P 4.125e25 (the token is currency0): 53.17 wNVDAx.
    "calamari-swap-wnvdax": "53173809750392932681",
  } as const

  it.each(["calamari-swap-usdc", "calamari-swap-wnvdax"] as const)(
    "%s: market cap and liquidity are in the quote's base units, from the pool's price",
    async (name) => {
      const { f, decoded, p, run } = recorded(name)
      const batch = await run()
      const ev = batch.events[0]!.event as {
        marketCap: string
        quoteLiquidity: string
        quoteAmount: string
        tokenAmount: string
        side: string
        supply: string
      }
      expect(ev.supply).toBe(String(SUPPLY))
      expect(ev.quoteLiquidity).toBe(QUOTE_LIQUIDITY[name])
      expect(ev.side).toBe(name === "calamari-swap-usdc" ? "sell" : "buy")

      // The price the swap executed at lies between the pool's price before and after it. Dollars
      // and tokens are in different decimals, so a wrong scale puts the cap orders of magnitude away.
      // The swap's amounts include the pool fee on the input side (hundredths of a basis point).
      const after = BigInt(ev.marketCap)
      const before = poolMarketCap(f.before.sqrtPriceX96, p.tokenIsCurrency0, SUPPLY)
      const fee = BigInt(decoded.fee)
      const quote = BigInt(ev.quoteAmount)
      const tokens = BigInt(ev.tokenAmount)
      const executed =
        ev.side === "buy"
          ? (SUPPLY * quote * (1_000_000n - fee)) / (tokens * 1_000_000n)
          : (SUPPLY * quote * 1_000_000n) / (tokens * (1_000_000n - fee))
      const [low, high] = before < after ? [before, after] : [after, before]
      expect(
        executed >= low && executed <= high,
        `${before} before, ${executed} executed, ${after} after`,
      ).toBe(true)
      // The cap after a buy is above the cap before it, and after a sell below.
      expect(ev.side === "buy" ? after > before : after < before).toBe(true)
      expect(after * 100n).toBeGreaterThan(executed)
      expect(after).toBeLessThan(executed * 100n)
    },
  )
})

describe("v4 source through the database", () => {
  /** The InkyPump and v4 sources sharing one registry, in the order `main.ts` runs them. */
  async function db() {
    const sql: Sql = await resetDb(workerDatabaseUrl())
    const chain = new FakeChain(B + 10n)
    const pools = new PoolRegistry()
    const ink = inkypumpSource({ sql, chain, logger: () => {}, pools })
    const v4 = v4Source({ sql, chain, logger: () => {}, pools })
    const store = createStore(sql)
    await ink.reload()
    await v4.reload()
    const logs = (fs: ReturnType<typeof ink.filters>, from: bigint, to: bigint) =>
      fs.map((f) => (f ? chain.logsIn(from, to, f) : []))
    const ingest = async (from: bigint, to: bigint) => {
      const inkFilters = ink.filters()
      const v4Filters = v4.filters()
      const a = await ink.process(logs(inkFilters, from, to), { toBlock: to, live: false })
      const b = await v4.process(logs(v4Filters, from, to), { toBlock: to, live: false })
      await store.writeBatch([a, b], [(tx) => ink.write(tx, a), (tx) => v4.write(tx, b)], {
        cursor: { block: to, hash: chain.hashOf(to) },
        head: to,
      })
      return b
    }
    const rollback = async (fork: bigint) => {
      const pi = await ink.prepareRollback(fork)
      const pv = await v4.prepareRollback(fork)
      await store.rollback(fork, chain.hashOf(fork), [
        (tx) => ink.rollback(tx, fork, pi),
        (tx) => v4.rollback(tx, fork, pv),
      ])
      await ink.reload()
      await v4.reload()
    }
    /** Launch at B, a curve trade at B+1, bond at B+2. */
    const bonded = async () => {
      launch(chain, { n: 1, block: B })
      trade(chain, { n: 1, block: B + 1n, sold: 1n, price: 1000n })
      bond(chain, { n: 1, block: B + 2n })
      await ingest(0n, B + 2n)
    }
    return { sql, chain, pools, v4, ingest, rollback, bonded }
  }

  it("a dead balance never moves back to an older block", async () => {
    const { sql, v4, bonded } = await db()
    try {
      await bonded()
      const write = (balance: bigint, block: bigint) =>
        sql.begin((tx) =>
          v4.write(tx, {
            trades: [],
            events: [],
            ath: [],
            dead: [{ token: TOKEN, balance, block }],
            supply: [],
            blocks: [],
          }),
        )
      const dead = () =>
        sql`select dead_balance::text as balance, dead_balance_block as block from indexer.tokens`
      await write(50n, B + 200n)
      await write(20n, B + 150n)
      expect(await dead()).toEqual([{ balance: "50", block: B + 200n }])
      await write(55n, B + 200n)
      expect(await dead()).toEqual([{ balance: "55", block: B + 200n }])
      await write(70n, B + 210n)
      expect(await dead()).toEqual([{ balance: "70", block: B + 210n }])
    } finally {
      await sql.end()
    }
  })

  it("writing a pool trade twice keeps one row", async () => {
    const { sql, chain, v4, ingest, bonded } = await db()
    try {
      await bonded()
      swap(chain, { block: B + 3n })
      const batch = await ingest(B + 3n, B + 3n)
      await sql.begin((tx) => v4.write(tx, batch))
      expect(
        await sql`select venue, pool_id, side, trader, block from indexer.trades where venue = 'pool'`,
      ).toEqual([{ venue: "pool", pool_id: POOL, side: "buy", trader: BUYER, block: B + 3n }])
    } finally {
      await sql.end()
    }
  })

  it("rollback below the swap that set the ath restores it", async () => {
    const { sql, chain, pools, ingest, rollback, bonded } = await db()
    try {
      await bonded()
      expect(pools.marks(TOKEN)?.ath).toBe(marketCap(1000n, SUPPLY))
      swap(chain, { block: B + 3n })
      await ingest(B + 3n, B + 3n)
      swap(chain, { block: B + 6n, sqrtPriceX96: Q96 / 2n })
      await ingest(B + 4n, B + 6n)
      const ath = () => sql`select ath_market_cap::text as ath, ath_block from indexer.tokens`
      expect(await ath()).toEqual([{ ath: String(SUPPLY * 4n), ath_block: B + 6n }])

      await rollback(B + 4n)
      expect(await ath()).toEqual([{ ath: String(SUPPLY), ath_block: B + 3n }])
      expect(pools.marks(TOKEN)).toMatchObject({ ath: SUPPLY, athBlock: B + 3n })
      expect(await sql`select block from indexer.trades where venue = 'pool'`).toEqual([
        { block: B + 3n },
      ])
    } finally {
      await sql.end()
    }
  })

  it("rollback re-reads the dead balance at the fork", async () => {
    const { sql, chain, pools, ingest, rollback, bonded } = await db()
    try {
      chain.balances.set(DEAD_KEY, 50n)
      await bonded()
      await ingest(B + 3n, B + 3n)
      const dead = () =>
        sql`select dead_balance::text as balance, dead_balance_block as block from indexer.tokens`
      expect(await dead()).toEqual([{ balance: "50", block: B + 10n }])

      chain.balances.set(DEAD_KEY, 20n)
      chain.balanceReads = []
      await rollback(B + 4n)
      expect(chain.balanceReads).toEqual([B + 4n])
      expect(await dead()).toEqual([{ balance: "20", block: B + 4n }])
      expect(pools.marks(TOKEN)).toMatchObject({ deadBalance: 20n, deadBalanceBlock: B + 4n })
    } finally {
      await sql.end()
    }
  })
  describe("block sender reads", () => {
    /** `count` swap blocks from B, reads finishing in reverse order. */
    function manySwaps(chain: FakeChain, count: number) {
      const blocks: bigint[] = []
      for (let i = 0; i < count; i++) {
        const block = B + BigInt(i)
        blocks.push(block)
        swap(chain, {
          block,
          sqrtPriceX96: Q96 + BigInt(i) * 10n ** 20n,
          trader: tokenOf(100 + i),
          tx: pad(toHex(0xabc000 + i), { size: 32 }) as Hash,
        })
      }
      chain.sendersDelayMs = (n) => (count - Number(n - B)) * 2
      return blocks
    }

    it("a backfill span reads each swap block's senders once, at most 4 at a time", async () => {
      const { chain, pools, run } = setup()
      pools.setDead(TOKEN, 0n, B - 50n)
      const blocks = manySwaps(chain, 30)
      await run(B + 30n)
      expect(chain.getBlockSendersCalls).toBe(30)
      expect(chain.maxSendersInFlight).toBe(4)
      expect([...chain.sendersOrder].sort()).toEqual([...blocks].sort())
    })

    it("a backfill span gives the same batch with 4 reads in flight as with 1", async () => {
      const make = async (blockReads?: number) => {
        const { chain, pools, run } = setup(B + 20n, [entry(1)], blockReads)
        pools.setDead(TOKEN, 0n, B - 50n)
        manySwaps(chain, 12)
        burn(chain, { block: B + 5n, value: 3n, logIndex: 4 })
        const batch = await run(B + 12n)
        return { batch, widest: chain.maxSendersInFlight }
      }
      const { batch: one, widest: widestOne } = await make(1)
      const { batch: four, widest: widestFour } = await make()
      expect([widestOne, widestFour]).toEqual([1, 4])
      expect(one.trades).toHaveLength(12)
      expect(four).toEqual(one)
    })

    it("the live tick reads swap blocks one at a time in block order", async () => {
      const { chain, pools, run } = setup()
      pools.setDead(TOKEN, 0n, B - 50n)
      const blocks = manySwaps(chain, 10)
      await run(B + 10n, B - 100n, true)
      expect(chain.maxSendersInFlight).toBe(1)
      expect(chain.sendersOrder).toEqual(blocks)
    })

    it("in a backfill span the first block not served fails the span at that block", async () => {
      const { chain, pools, run } = setup()
      pools.setDead(TOKEN, 0n, B - 50n)
      const blocks = manySwaps(chain, 10)
      chain.senders.delete(blocks[6]!)
      chain.senders.delete(blocks[2]!)
      await expect(run(B + 10n)).rejects.toEqual(new BlockNotServedError(blocks[2]!))
    })

    it("a burn-only block is not read in a backfill span", async () => {
      const { chain, pools, run } = setup()
      pools.setDead(TOKEN, 0n, B - 50n)
      swap(chain, { block: B })
      burn(chain, { block: B + 3n, value: 2n })
      await run(B + 5n)
      expect(chain.sendersOrder).toEqual([B])
    })
  })
})
