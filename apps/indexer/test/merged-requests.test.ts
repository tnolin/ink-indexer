import type { Sql } from "@ink-indexer/db"
import { resetDb, workerDatabaseUrl } from "@ink-indexer/db/testing"
import {
  CALAMARI_POOL_MANAGER,
  CHIMERA_FACTORY,
  type ChainLog,
  DEAD_ADDRESS,
  HOOKIT_BONDING_FACTORY,
  INITIALIZE_TOPIC,
  LOG_TOPICS,
  NATIVE_QUOTE_ASSET,
  NFT_TOPICS,
  SEADROP_V1,
  SEAPORT_1_6,
  UNISWAP_V4_POOL_MANAGER,
  ZERO_TOPIC,
} from "@ink-indexer/sdk"
import type { Address, Hash } from "viem"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import {
  inkfunBoughtLog,
  inkfunLaunchCreatedLog,
  swapLog,
  transferLog,
} from "../../../packages/sdk/test/builders"
import {
  loadChimeraCampaigns,
  loadHookitFixture,
  loadNftFixture,
  loadNftxFixture,
  loadSentrylauncherFixture,
  loadTsunamiFixture,
  NFT_FIXTURES,
} from "../../../packages/sdk/test/fixtures"
import type { Chain } from "../src/chain"
import { readLogs } from "../src/log-plan"
import { Indexer } from "../src/loop"
import type { LogFilter } from "../src/rpc"
import { hookitSource } from "../src/sources/hookit/index"
import { inkfunSource } from "../src/sources/inkfun/index"
import { inkypumpSource } from "../src/sources/inkypump/index"
import { nftSource } from "../src/sources/nft/index"
import { PoolRegistry } from "../src/sources/pools"
import { sentrylauncherSource } from "../src/sources/sentrylauncher/index"
import { BACKFILL_SOURCES, type BackfillSource } from "../src/sources/source"
import { tsunamiSource } from "../src/sources/tsunami/index"
import { v4Source } from "../src/sources/v4/index"
import { v4TotalsSource } from "../src/sources/v4/totals"
import { createStore } from "../src/store"
import { matchesFilter } from "./fake-chain"
import { loadCalls, ReplayChain } from "./replay-chain"

/**
 * Proof that merging the sources' log filters into fewer eth_getLogs requests changes nothing but
 * the request count: the same recorded logs go through the per-filter path (`mergeRequests: false`)
 * and the merged path. Logs are compared for subsets of the backfill groups (see `ALL`), events and rows
 * with every group on.
 *
 * The pool is the recorded InkyPump range plus every recorded NFT log, moved into that range
 * (block order and transaction grouping kept), plus synthetic logs for what the merged requests
 * fetch beyond the old filters (see `OVERFETCH`).
 */

const calls = loadCalls()
const { from, to } = calls.range
const A1 = "0x00000000000000000000000000000000000000a1"
/** A token with a registered v4 pool, and that pool's id. */
const V4_TOKEN = "0x00000000000000000000000000000000000000a2"
const V4_POOL = `0x${"a2".repeat(32)}` as Hash
/** A token with a registered Calamari pool, and that pool's id. */
const CALAMARI_TOKEN = "0x00000000000000000000000000000000000000a7"
const CALAMARI_POOL = `0x${"a7".repeat(32)}` as Hash
const FUN_TOKEN = "0x00000000000000000000000000000000000000a5" as const
const FUN_CURVE = "0x00000000000000000000000000000000000000a6" as const
const HOOKIT_TX = `0x${(0xbad400).toString(16).padStart(64, "0")}` as Hash
const TSUNAMI_TX = `0x${(0xbad300).toString(16).padStart(64, "0")}` as Hash
const word = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as Hash
const SENTRY_TX = word(0xbad500)
const ADDR_WORD = (a: string) => `0x${"0".repeat(24)}${a.slice(2)}` as Hash

function buildPool(): { logs: ChainLog[]; extra: ChainLog[] } {
  const nft = [
    ...NFT_FIXTURES.flatMap((n) => loadNftFixture(n)),
    ...loadChimeraCampaigns(),
    ...loadNftxFixture("arbitrage-lildudes").logs,
  ]
  const blocks = [...new Set(nft.map((l) => l.blockNumber))].sort((a, b) => Number(a - b))
  const slot = new Map(blocks.map((b, i) => [b, from + 1n + BigInt(i)]))
  const moved = nft.map((l) => ({ ...l, blockNumber: slot.get(l.blockNumber)! }))
  if (from + 1n + BigInt(blocks.length) >= to) throw new Error("pool does not fit the range")
  const at = (i: number) => from + 5n + BigInt(i)
  const mk = (i: number, address: string, topics: Hash[], logIndex = 9_000 + i): ChainLog => ({
    address: address as ChainLog["address"],
    topics,
    data: "0x",
    blockNumber: at(i),
    blockHash: word(Number(at(i))),
    transactionHash: word(0xbad000 + i),
    logIndex,
  })
  const T = NFT_TOPICS.transfer
  // Logs the old filters returned in two arrays, or that only a merged request fetches.
  const extra = [
    // ERC-20 burn (three topics): matches the 721 burn filter, decodes to nothing.
    mk(0, A1, [T, ADDR_WORD(A1), ZERO_TOPIC]),
    // A mint-and-burn in one log: matches the 721 mint and the 721 burn filter.
    mk(1, A1, [T, ZERO_TOPIC, ZERO_TOPIC, word(7)]),
    // 1155 operator 0x0: a TransferSingle with the zero address in topic1 only (matches no filter).
    mk(2, A1, [NFT_TOPICS.transferSingle, ZERO_TOPIC, ADDR_WORD(A1), ADDR_WORD(A1)]),
    // Over-fetch of the address request: Seaport events that are not OrderFulfilled.
    mk(3, SEAPORT_1_6, [word(0xca11ce1)]),
    mk(4, SEAPORT_1_6, [NFT_TOPICS.campaignCreated]),
    // The Chimera factory emitting an event of another type.
    mk(5, CHIMERA_FACTORY, [NFT_TOPICS.orderFulfilled, ADDR_WORD(A1), ADDR_WORD(A1)]),
    // A pool creation, wanted by the hourly totals.
    mk(12, UNISWAP_V4_POOL_MANAGER, [INITIALIZE_TOPIC, V4_POOL, ADDR_WORD(A1), ADDR_WORD(A1)]),
    // SeaDrop's own events are all wanted by its filter.
    mk(6, SEADROP_V1, [word(0xd0d0)]),
    // The right topic0 from a contract the filters do not name.
    mk(7, A1, [NFT_TOPICS.orderFulfilled, ADDR_WORD(A1), ADDR_WORD(A1)]),
    mk(8, A1, [NFT_TOPICS.campaignCreated]),
    // An InkyPump topic0 from anywhere is wanted by the InkyPump filter.
    mk(9, A1, [LOG_TOPICS[0]!]),
    // ERC-1155 burns: the zero address in topic3.
    mk(10, A1, [NFT_TOPICS.transferSingle, ADDR_WORD(A1), ADDR_WORD(A1), ZERO_TOPIC]),
    mk(11, A1, [NFT_TOPICS.transferBatch, ADDR_WORD(A1), ADDR_WORD(A1), ZERO_TOPIC]),
  ]
  // v4 logs: the swap filter also returns the unregistered pool's swap, which the source drops, and
  // the burn filter leaves out the transfer to another address.
  const v4 = [
    swapLog(
      {
        poolId: V4_POOL,
        sender: A1,
        amount0: -1n,
        amount1: 1n,
        sqrtPriceX96: 1n << 96n,
        liquidity: 1n,
      },
      {
        blockNumber: at(12),
        blockHash: word(Number(at(12))),
        transactionHash: word(0xbad100),
        logIndex: 9_100,
      },
    ),
    swapLog(
      {
        poolId: word(0xa3),
        sender: A1,
        amount0: -1n,
        amount1: 1n,
        sqrtPriceX96: 1n << 96n,
        liquidity: 1n,
      },
      {
        blockNumber: at(12),
        blockHash: word(Number(at(12))),
        transactionHash: word(0xbad101),
        logIndex: 9_101,
      },
    ),
    swapLog(
      {
        poolId: CALAMARI_POOL,
        sender: A1,
        amount0: -1n,
        amount1: 1n,
        sqrtPriceX96: 1n << 96n,
        liquidity: 1n,
      },
      {
        address: CALAMARI_POOL_MANAGER,
        blockNumber: at(12),
        blockHash: word(Number(at(12))),
        transactionHash: word(0xbad103),
        logIndex: 9_103,
      },
    ),
    transferLog(
      { from: A1, to: DEAD_ADDRESS, value: 1n },
      {
        address: V4_TOKEN,
        blockNumber: at(13),
        blockHash: word(Number(at(13))),
        transactionHash: word(0xbad102),
        logIndex: 9_102,
      },
    ),
    transferLog(
      { from: A1, to: CHIMERA_FACTORY, value: 1n },
      {
        address: V4_TOKEN,
        blockNumber: at(13),
        blockHash: word(Number(at(13))),
        transactionHash: word(0xbad103),
        logIndex: 9_103,
      },
    ),
  ]
  // ink.fun: a launch and a buy on its curve, which the merged InkyPump request also returns.
  const inkfun = [
    inkfunLaunchCreatedLog(
      { token: FUN_TOKEN, curve: FUN_CURVE, creator: A1, name: "Fun", symbol: "FUN" },
      {
        blockNumber: at(14),
        blockHash: word(Number(at(14))),
        transactionHash: word(0xbad200),
        logIndex: 9_200,
      },
    ),
    inkfunBoughtLog(
      { payer: A1, beneficiary: A1, quoteIn: 100n, fee: 1n, tokensOut: 10n, tokensSold: 10n },
      {
        address: FUN_CURVE,
        blockNumber: at(14),
        blockHash: word(Number(at(14))),
        transactionHash: word(0xbad200),
        logIndex: 9_201,
      },
    ),
  ]
  // Tsunami: SHITCOIN's recorded launch and seed buy, moved into the range. The pool-creation
  // events of the same transaction are left out, as they are not in the source's topics.
  const tsunamiFixture = loadTsunamiFixture("tsunami-launch-riptide")
  const tsunami = tsunamiFixture.logs
    .filter((l) => l.address !== CALAMARI_POOL_MANAGER)
    .map((l) => ({
      ...l,
      blockNumber: at(15),
      blockHash: word(Number(at(15))),
      transactionHash: TSUNAMI_TX,
    }))
  // Hookit: HOOC's recorded Classic launch and seed buy, moved into the range.
  const hookit = loadHookitFixture("hookit-hooc-launch")
    .logs.filter((l) => l.address === HOOKIT_BONDING_FACTORY)
    .map((l) => ({
      ...l,
      blockNumber: at(16),
      blockHash: word(Number(at(16))),
      transactionHash: HOOKIT_TX,
    }))
  // Sentry: ROTH's recorded launch, moved into the range.
  const sentrylauncher = loadSentrylauncherFixture("roth").logs.map((l) => ({
    ...l,
    blockNumber: at(17),
    blockHash: word(Number(at(17))),
    transactionHash: SENTRY_TX,
  }))
  const logs = [
    ...calls.logs,
    ...moved,
    ...extra,
    ...v4,
    ...inkfun,
    ...tsunami,
    ...hookit,
    ...sentrylauncher,
  ].sort((a, b) => Number(a.blockNumber - b.blockNumber) || a.logIndex - b.logIndex)
  return { logs, extra }
}

/** The recorded InkyPump answers, and every other call answered as an empty chain would. */
class PoolChain implements Chain {
  readonly asked: LogFilter[] = []
  private readonly replay = new ReplayChain(calls)
  constructor(private readonly pool: ChainLog[]) {}
  getBlockNumber = () => this.replay.getBlockNumber()
  getTransportHeads = async () => []
  async getBlock(n: bigint) {
    return this.replay.getBlock(n).catch(() => ({ hash: word(Number(n)), timestamp: n }))
  }
  async getLogs(f: bigint, t: bigint, filter: LogFilter) {
    this.asked.push(filter)
    const toBlock = t < calls.head ? t : calls.head
    return {
      logs: this.pool.filter(
        (l) => l.blockNumber >= f && l.blockNumber <= toBlock && matchesFilter(l, filter),
      ),
      toBlock,
    }
  }
  readLaunchStates = (...a: Parameters<Chain["readLaunchStates"]>) =>
    this.replay.readLaunchStates(...a)
  /** The recorded answers, and a billion tokens for a token the recording never saw (Tsunami's). */
  readTotalSupplies = (...a: Parameters<Chain["readTotalSupplies"]>) =>
    this.replay.readTotalSupplies(...a).catch(() => a[0].map(() => 10n ** 27n))
  /** A billion tokens for each Chimera campaign in the recording, as for Tsunami's tokens above. */
  readChimeraSupplies = async (items: unknown[]): Promise<(bigint | null)[]> =>
    items.map(() => 10n ** 27n)
  readErc20Meta = (...a: Parameters<Chain["readErc20Meta"]>) => this.replay.readErc20Meta(...a)
  readInkfunLaunches = async (launches: unknown[]) =>
    launches.map(() => ({
      curve: {
        virtualQuote: 1_400_000_000_000_000_000n,
        virtualTokens: 1_066_666_666_666_666_666_666_666_666n,
        curveSupply: 800_000_000n * 10n ** 18n,
        graduationTarget: 4_200_000_000_000_000_000n,
      },
      lpSupply: 200_000_000n * 10n ** 18n,
      totalSupply: 10n ** 27n,
      metadataURI: null,
    }))
  readCurveSold = async (curves: unknown[]) => curves.map(() => 0n)
  readTsunamiCurves = async (curves: unknown[]) =>
    curves.map(() => ({ realBase: 0n, realQuote: 0n, virtualBase: 1n, virtualQuote: 1n }))
  readClassicLaunches = async (ids: unknown[]) =>
    ids.map(() => loadHookitFixture("hookit-hooc-launch").classic[0]!.at)
  readMasterLaunchConfigs = async (launches: unknown[]) => launches.map(() => null)
  readMetadataUris = async (tokens: unknown[]) => tokens.map(() => null)
  readSentrylauncherTokens = async (tokens: unknown[]) =>
    tokens.map(() => ({ symbol: null, name: null, feeBps: null }))
  readErc20Names = async (tokens: string[]) => tokens.map(() => ({ symbol: null, name: null }))
  /** Answers for the block holding the Tsunami transaction only. */
  getBlockSenders = async (n: bigint) => {
    const txs = this.pool.filter(
      (l) => l.blockNumber === n && [TSUNAMI_TX, HOOKIT_TX, SENTRY_TX].includes(l.transactionHash),
    )
    return txs.length === 0
      ? null
      : {
          hash: txs[0]!.blockHash,
          timestamp: Number(n),
          senders: new Map([
            [TSUNAMI_TX, A1 as Address],
            [HOOKIT_TX, A1 as Address],
            [SENTRY_TX, A1 as Address],
          ]),
          targets: new Map<Hash, Address | null>(),
        }
  }
  readBalances = async (pairs: unknown[]) => pairs.map(() => 0n)
  readMintStats = async () => null
  readMaxSupply = async () => null
  readTotalSupplyAt = async () => null
  hasCodeAt = async () => false
  readNftxListings = async (items: unknown[]) => items.map(() => null)
  readNftxPoolCounts = async (collections: unknown[]) => collections.map(() => null)
  readOwners = async (contracts: unknown[]) => contracts.map(() => null)
  readAuctionCheckpoint = async () => null
}

/** Every subset of the names, in binary counting order (the first is empty). */
const subsets = (names: readonly BackfillSource[]): BackfillSource[][] =>
  Array.from({ length: 2 ** names.length }, (_, mask) => names.filter((_n, i) => mask & (1 << i)))
// The hourly totals names are not in the full product: their filters don't depend on the other names.
const ALL: BackfillSource[][] = [
  ...subsets(BACKFILL_SOURCES.filter((n) => n !== "v4-hours" && n !== "v4-pools")),
  ["v4-hours"],
  ["v4-pools"],
  ["v4-hours", "v4-pools"],
  ["v4-swaps", "v4-hours"],
  ["v4-swaps", "v4-pools"],
  [...BACKFILL_SOURCES],
]
const label = (s: BackfillSource[]) => (s.length ? s.join("+") : "(none)")

const quiet = () => {}
/** The sources as `main.ts` runs them. The registry holds one pool until a reload replaces it. */
function sourcesFor(chain: Chain, sql: Sql) {
  const pools = new PoolRegistry()
  pools.add(
    {
      poolId: V4_POOL,
      poolManager: UNISWAP_V4_POOL_MANAGER,
      token: V4_TOKEN,
      launchId: V4_POOL,
      launchpad: "inkypump",
      quoteAsset: NATIVE_QUOTE_ASSET,
      tokenIsCurrency0: false,
      createdBlock: from,
    },
    10n ** 27n,
  )
  pools.add(
    {
      poolId: CALAMARI_POOL,
      poolManager: CALAMARI_POOL_MANAGER,
      token: CALAMARI_TOKEN,
      launchId: CALAMARI_POOL,
      launchpad: "tsunami",
      quoteAsset: NATIVE_QUOTE_ASSET,
      tokenIsCurrency0: false,
      createdBlock: from,
    },
    10n ** 27n,
  )
  return [
    inkypumpSource({ sql, chain, pools, logger: quiet }),
    inkfunSource({ sql, chain, pools, logger: quiet, ipfs: { gateway: "https://gw.example" } }),
    tsunamiSource({ sql, chain, pools, logger: quiet, ipfs: { gateway: "https://gw.example" } }),
    hookitSource({ sql, chain, pools, logger: quiet, ipfs: { gateway: "https://gw.example" } }),
    sentrylauncherSource({
      sql,
      chain,
      pools,
      logger: quiet,
      fetch: (async () => Response.json({ data: { tokens: [] } })) as unknown as typeof fetch,
      sleep: async () => {},
    }),
    v4Source({ sql, chain, pools, logger: quiet }),
    v4TotalsSource({ logger: quiet }),
    nftSource({ pools, sql, chain, logger: quiet }),
  ]
}

describe("merged eth_getLogs requests, per-filter path against merged path", () => {
  const { logs: pool, extra } = buildPool()
  const stub = {} as Sql
  const sources = sourcesFor(new PoolChain(pool), stub)

  it("the pool covers every source with real logs and includes the over-fetch cases", () => {
    const chain = new PoolChain(pool)
    const hits = (f: LogFilter) => pool.filter((l) => matchesFilter(l, f)).length
    for (const s of sources)
      for (const f of s.filters())
        expect(hits(f!), `${s.name} ${JSON.stringify(f)}`).toBeGreaterThan(0)
    expect(extra).toHaveLength(13)
    expect(chain.asked).toEqual([])
  })

  const rows: string[] = []
  for (const only of ALL) {
    it(`logs per source are identical and requests drop: ${label(only)}`, async () => {
      const filters = sources.map((s) => s.filters(only))
      const old = new PoolChain(pool)
      const merged = new PoolChain(pool)
      const a = await readLogs(old, filters, from, to, false)
      const b = await readLogs(merged, filters, from, to, true)
      expect(b.logs).toEqual(a.logs)
      expect(b.toBlock).toBe(a.toBlock)
      // Each log array is in (block, log index) order.
      for (const ls of b.logs.flat())
        expect(ls.map((l) => [l.blockNumber, l.logIndex])).toEqual(
          [...ls]
            .sort((x, y) => Number(x.blockNumber - y.blockNumber) || x.logIndex - y.logIndex)
            .map((l) => [l.blockNumber, l.logIndex]),
        )
      const enabled = filters.flat().filter((f) => f !== null).length
      expect(old.asked).toHaveLength(enabled)
      expect(merged.asked.length).toBeLessThanOrEqual(enabled)
      rows.push(`${label(only).padEnd(46)} ${enabled} -> ${merged.asked.length}`)
    })
  }

  it("prints the calls per tick for every subset", () => {
    console.log(`getLogs calls per tick, per-filter -> merged\n${rows.join("\n")}`)
    expect(rows).toHaveLength(ALL.length)
  })

  it("asks 15 requests before and 6 after when every group is on", async () => {
    const chain = new PoolChain(pool)
    await readLogs(
      chain,
      sources.map((s) => s.filters()),
      from,
      to,
    )
    expect(chain.asked).toHaveLength(6)
  })

  it("the swap filter lists both PoolManagers in one request", async () => {
    const chain = new PoolChain(pool)
    await readLogs(
      chain,
      sources.map((s) => s.filters()),
      from,
      to,
    )
    const bound = chain.asked.filter((f) => [f.address].flat().includes(UNISWAP_V4_POOL_MANAGER))
    expect(bound).toHaveLength(1)
    expect(bound[0]?.address).toContain(CALAMARI_POOL_MANAGER)
  })
})

describe("merged eth_getLogs requests, events and rows", () => {
  let sql: Sql
  beforeEach(async () => {
    sql = await resetDb(workerDatabaseUrl())
  })
  afterEach(() => sql.end())

  /** Columns set from the wall clock when a row is first written differ between two runs. */
  const stripClock = (row: Record<string, unknown>) =>
    Object.fromEntries(
      Object.entries(row).filter(([k]) => !/^(created_at|updated_at|next_\w+_at)$/.test(k)),
    )

  async function dump(): Promise<Record<string, unknown[]>> {
    const tables = await sql<{ t: string }[]>`
      select table_name as t from information_schema.tables
      where table_schema = 'indexer' and table_type = 'BASE TABLE'
        and table_name not in ('opensea_budget', 'migrations') order by 1`
    const out: Record<string, unknown[]> = {}
    for (const { t } of tables)
      out[t] = (
        await sql.unsafe(`select to_jsonb(x) as j from indexer.${t} x order by 1::text`)
      ).map((r) => stripClock(r.j))
    return out
  }

  async function run(merge: boolean) {
    await sql.end()
    sql = await resetDb(workerDatabaseUrl())
    const chain = new PoolChain(buildPool().logs)
    const idx = new Indexer({
      chain,
      store: createStore(sql),
      logger: quiet,
      sources: sourcesFor(chain, sql),
      mergeRequests: merge,
    })
    await idx.init()
    await idx.backfill(from, to, [...BACKFILL_SOURCES])
    return { rows: await dump(), requests: chain.asked.length }
  }

  it("writes identical events and rows", async () => {
    const old = await run(false)
    const merged = await run(true)
    expect(merged.rows).toEqual(old.rows)
    expect(merged.requests).toBeLessThanOrEqual(old.requests)
    expect(Object.values(merged.rows).some((r) => r.length > 0)).toBe(true)
  })
})
