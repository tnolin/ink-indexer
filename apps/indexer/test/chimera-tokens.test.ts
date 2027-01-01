import type { Sql } from "@ink-indexer/db"
import { resetDb, workerDatabaseUrl } from "@ink-indexer/db/testing"
import type { LaunchEvent, SwapEvent } from "@ink-indexer/events"
import {
  CALAMARI_POOL_MANAGER,
  CHIMERA_FACTORY,
  CHIMERA_HOOK,
  type ChainLog,
  chimeraLaunchId,
  decodeChimeraCampaign,
  decodeSwap,
  INITIALIZE_TOPIC,
  MODIFY_LIQUIDITY_TOPIC,
  poolMarketCap,
  reservesInRange,
  SWAP_TOPIC,
  UNISWAP_V4_POOL_MANAGER,
  ZERO_ADDRESS,
} from "@ink-indexer/sdk"
import type { Address, Hash, Hex } from "viem"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { swapLog } from "../../../packages/sdk/test/builders"
import {
  type ChimeraFixture,
  type ChimeraFixtureName,
  loadChimeraFixture,
  loadChimeraPoolState,
} from "../../../packages/sdk/test/fixtures"
import type { Level } from "../src/log"
import { Indexer } from "../src/loop"
import { inkypumpSource } from "../src/sources/inkypump/index"
import { nftSource } from "../src/sources/nft/index"
import { PoolRegistry } from "../src/sources/pools"
import { v4Source } from "../src/sources/v4/index"
import { createStore, type Store } from "../src/store"
import { FakeChain } from "./fake-chain"
import { sender } from "./v4-scenario"

const WIRED: Address = "0xc7d264d906b488ef6660005af5450c979f58006c"
const WIRED_POOL: Hash = "0x63a8a790907aa6e9e956c843a671f4221fe9c39ad383bd5690909ddfe0094bce"
const GM: Address = "0x00e63bb9534551d2e7eed8cce4320b8ef5368634"
const GM_POOL: Hash = "0x1a60882ada61560322924b8d274dcba62a43c6c8d807621115caf1facc041631"
const WETH: Address = "0x4200000000000000000000000000000000000006"
const WIRED_SUPPLY = 999n * 10n ** 18n
const GM_SUPPLY = 10n ** 27n
const LAUNCH_BLOCK = 58_346_281n
const BUY_BLOCK = 63_334_561n

let sql: Sql
let store: Store
beforeEach(async () => {
  sql = await resetDb(workerDatabaseUrl())
  store = createStore(sql)
})
afterEach(() => sql.end())

type Warning = { msg: string; fields: Record<string, unknown> | undefined }

/** An indexer with the sources in main.ts order (InkyPump, NFT, v4) over one registry. */
function build(head: bigint) {
  const chain = new FakeChain(head)
  const pools = new PoolRegistry()
  const warnings: Warning[] = []
  const logger = (level: Level, msg: string, fields?: Record<string, unknown>) => {
    if (level === "warn") warnings.push({ msg, fields })
  }
  const reports: { message: string; context?: Record<string, unknown> }[] = []
  const report = {
    error: (message: string, context?: Record<string, unknown>) =>
      void reports.push({ message, context }),
  }
  const idx = new Indexer({
    chain,
    store,
    logger,
    sources: [
      inkypumpSource({ sql, chain, logger, pools }),
      nftSource({ sql, chain, logger, report, pools, combineNftx: () => false }),
      v4Source({ sql, chain, logger, pools }),
    ],
  })
  return { chain, pools, idx, warnings, reports }
}

/** The recorded logs of a transaction and its sender, as the chain holds them. */
function addTx(chain: FakeChain, f: ChimeraFixture, only: (l: ChainLog) => boolean = () => true) {
  for (const l of f.logs) if (only(l)) chain.add({ ...l })
  sender(chain, f.blockNumber, f.txHash, f.sender)
  chain.senders.get(f.blockNumber)!.timestamp = f.timestamp
  chain.blockTimes.set(f.blockNumber, BigInt(f.timestamp))
}

/** The token side's read of a campaign's pool: both launch topics, for one pool id. */
const isPoolRead = (f: { topics: unknown[] }) =>
  Array.isArray(f.topics[0]) && f.topics[0].includes(INITIALIZE_TOPIC) && f.topics.length === 2

const launchOf = (name: "chimera-wired-launch" | "chimera-gm-launch") => {
  const f = loadChimeraFixture(name)
  const campaign = decodeChimeraCampaign(f.logs.find((l) => decodeChimeraCampaign(l))!)!
  return { f, campaign }
}

/** A chain with a recorded campaign, its token's supply set and its names readable. */
function withCampaign(
  name: "chimera-wired-launch" | "chimera-gm-launch",
  head: bigint,
  only?: (l: ChainLog) => boolean,
) {
  const b = build(head)
  const { f, campaign } = launchOf(name)
  addTx(b.chain, f, only)
  const s = f.supplies[0]!
  b.chain.chimeraSupplies.set(s.token, s.totalSupply + s.permanentSupply * s.unit)
  b.chain.erc20Names.set(s.token, {
    symbol: name === "chimera-wired-launch" ? "WIRED" : "GM+",
    name: name === "chimera-wired-launch" ? "WIRED" : "GM+",
  })
  return { ...b, f, campaign }
}

const rowsOf = async () => ({
  events:
    await sql`select type, sub, entity, block, log_index, tx_hash, payload from indexer.events order by block, log_index, sub`,
  tokens: await sql`select * from indexer.tokens order by address`,
  pools: await sql`select * from indexer.pools order by pool_id`,
  launches: await sql`select * from indexer.nft_launches order by block`,
})

const WIRED_LAUNCH_EVENT = {
  v: 2,
  chainId: 57073,
  type: "launchpad.launch",
  launchpad: "chimera",
  token: WIRED,
  launchId: "0x000000000000000000000000c7d264d906b488ef6660005af5450c979f58006c",
  txHash: "0xff4b03071a938444cfbffdc4271ac00393990272fd6f1eabc349ae0ac13b36e9",
  logIndex: 27,
  blockNumber: "58346281",
  blockTimestamp: 1791844692,
  hook: CHIMERA_HOOK,
  creator: "0xa9b425e86652fef1300bf6767f8291cd3b11d39b",
  name: "WIRED",
  ticker: "WIRED",
  description: null,
  imageUrl: null,
  links: { telegram: null, twitter: null, website: null },
  quoteAsset: WETH,
  targetRaise: null,
  totalSupply: "999000000000000000000",
  startsInPool: true,
  poolId: WIRED_POOL,
  poolManager: UNISWAP_V4_POOL_MANAGER,
  customHook: false,
  hookModules: null,
}

describe("the nft source writes Chimera tokens", () => {
  it("WIRED's campaign writes its token, registers its pool with the launch range and emits launchpad.launch under sub token", async () => {
    const t = withCampaign("chimera-wired-launch", LAUNCH_BLOCK + 5n)
    await t.idx.init()
    await t.idx.backfill(LAUNCH_BLOCK, LAUNCH_BLOCK)
    const rows = await rowsOf()
    const launch = rows.events.find((e) => e.type === "launchpad.launch")!
    expect(launch.sub).toBe("token")
    expect(launch.payload).toEqual(WIRED_LAUNCH_EVENT)
    // The campaign's own log still holds nft.launch under the empty sub.
    expect(rows.events.filter((e) => e.type === "nft.launch").map((e) => e.sub)).toEqual([""])
    expect(rows.tokens).toHaveLength(1)
    expect(rows.tokens[0]).toMatchObject({
      address: WIRED,
      launchpad: "chimera",
      hook: CHIMERA_HOOK,
      launch_id: chimeraLaunchId(WIRED),
      name: "WIRED",
      ticker: "WIRED",
      creator: "0xa9b425e86652fef1300bf6767f8291cd3b11d39b",
      created_block: LAUNCH_BLOCK,
      quote_asset: WETH,
      total_supply: String(WIRED_SUPPLY),
      total_supply_block: LAUNCH_BLOCK,
      target_raise: null,
      sale_supply: null,
      gain_bps: null,
      phase: "pool",
      bonded_block: null,
    })
    expect(rows.tokens[0]!.created_at).toEqual(new Date(1791844692 * 1000))
    expect(rows.pools).toHaveLength(1)
    expect(rows.pools[0]).toMatchObject({
      pool_id: WIRED_POOL,
      pool_manager: UNISWAP_V4_POOL_MANAGER,
      token: WIRED,
      launchpad: "chimera",
      quote_asset: WETH,
      token_is_currency0: false,
      created_block: LAUNCH_BLOCK,
      hook: CHIMERA_HOOK,
      tick_lower: -887220,
      tick_upper: 62160,
    })
    expect(t.pools.byId(WIRED_POOL)).toMatchObject({ tickLower: -887220, tickUpper: 62160 })
    expect(t.warnings).toEqual([])
    expect(t.reports).toEqual([])
  })

  it("GM+'s pool is registered with the token as currency0 and WETH as quote", async () => {
    const { f } = launchOf("chimera-gm-launch")
    const t = withCampaign("chimera-gm-launch", f.blockNumber + 5n)
    await t.idx.init()
    await t.idx.backfill(f.blockNumber, f.blockNumber)
    const [pool] = (await rowsOf()).pools
    expect(pool).toMatchObject({
      pool_id: GM_POOL,
      token: GM,
      quote_asset: WETH,
      token_is_currency0: true,
      tick_lower: -203520,
      tick_upper: 887220,
    })
    const [token] = (await rowsOf()).tokens
    expect(token!.total_supply).toBe(String(GM_SUPPLY))
  })

  it("the supply is read once per span, at the block the v4 source reads dead balances at", async () => {
    const t = withCampaign("chimera-wired-launch", LAUNCH_BLOCK + 5n)
    await t.idx.init()
    await t.idx.backfill(LAUNCH_BLOCK, LAUNCH_BLOCK)
    expect(t.chain.chimeraSupplyCalls).toHaveLength(1)
    expect(t.chain.chimeraSupplyCalls[0]!.tokens).toEqual([WIRED])
    expect(t.chain.balanceReads.length).toBeGreaterThan(0)
    expect(t.chain.chimeraSupplyCalls[0]!.block).toBe(t.chain.balanceReads[0])
  })
})

describe("a campaign the token side cannot place", () => {
  const poolLogs = (l: ChainLog) =>
    l.address === UNISWAP_V4_POOL_MANAGER &&
    (l.topics[0] === INITIALIZE_TOPIC || l.topics[0] === MODIFY_LIQUIDITY_TOPIC)

  async function expectSkipped(t: ReturnType<typeof withCampaign>, reason: string) {
    await t.idx.init()
    await t.idx.backfill(LAUNCH_BLOCK, LAUNCH_BLOCK)
    const rows = await rowsOf()
    expect(rows.tokens).toEqual([])
    expect(rows.pools).toEqual([])
    expect(rows.events.map((e) => e.type)).toEqual(["nft.launch"])
    expect(rows.launches).toHaveLength(1)
    const fields = { token: WIRED, poolId: WIRED_POOL, tx: t.f.txHash, reason }
    expect(t.warnings).toEqual([{ msg: "skipping the token of a Chimera campaign", fields }])
    expect(t.reports).toEqual([
      { message: "skipping the token of a Chimera campaign", context: fields },
    ])
  }

  const isInit = (l: ChainLog) =>
    l.address === UNISWAP_V4_POOL_MANAGER && l.topics[0] === INITIALIZE_TOPIC

  it("a pool id initialized in both PoolManagers is skipped with one report (synthetic)", async () => {
    const t = withCampaign("chimera-wired-launch", LAUNCH_BLOCK + 5n)
    const init = t.chain.logs.find(isInit)!
    t.chain.add({ ...init, address: CALAMARI_POOL_MANAGER, logIndex: 999 })
    await expectSkipped(t, "two-managers")
  })

  it("a campaign with no liquidity is skipped with one report (synthetic)", async () => {
    const t = withCampaign(
      "chimera-wired-launch",
      LAUNCH_BLOCK + 5n,
      (l) => l.topics[0] !== MODIFY_LIQUIDITY_TOPIC,
    )
    await expectSkipped(t, "no-liquidity")
  })

  it("a campaign whose pool does not hold its token is skipped with one report (synthetic)", async () => {
    const t = withCampaign("chimera-wired-launch", LAUNCH_BLOCK + 5n)
    t.chain.logs = t.chain.logs.map((l) =>
      isInit(l) ? { ...l, topics: [l.topics[0]!, l.topics[1]!, l.topics[2]!, l.topics[2]!] } : l,
    )
    await expectSkipped(t, "currencies")
  })

  it("the same pool id initialized in the other PoolManager by another transaction changes nothing (synthetic)", async () => {
    const t = withCampaign("chimera-wired-launch", LAUNCH_BLOCK + 5n)
    const init = t.chain.logs.find(isInit)!
    t.chain.add({
      ...init,
      address: CALAMARI_POOL_MANAGER,
      transactionHash: `0x${"22".repeat(32)}` as Hash,
      logIndex: 999,
    })
    await t.idx.init()
    await t.idx.backfill(LAUNCH_BLOCK, LAUNCH_BLOCK)
    const rows = await rowsOf()
    expect(rows.pools).toHaveLength(1)
    expect(rows.pools[0]).toMatchObject({ pool_manager: UNISWAP_V4_POOL_MANAGER })
    expect(rows.events.find((e) => e.type === "launchpad.launch")!.payload).toEqual(
      WIRED_LAUNCH_EVENT,
    )
    expect(t.reports).toEqual([])
  })

  it("a factory CampaignCreated that does not decode is reported once (synthetic)", async () => {
    const t = withCampaign("chimera-wired-launch", LAUNCH_BLOCK + 5n)
    t.chain.logs = t.chain.logs.map((l) =>
      l.address === CHIMERA_FACTORY && decodeChimeraCampaign(l) ? { ...l, data: "0x12" as Hex } : l,
    )
    await t.idx.init()
    await t.idx.backfill(LAUNCH_BLOCK, LAUNCH_BLOCK)
    expect(t.reports).toEqual([
      {
        message: "a trusted contract emitted a log that does not decode",
        context: expect.objectContaining({
          source: "nft",
          emitter: CHIMERA_FACTORY,
          tx: t.f.txHash,
        }),
      },
    ])
  })

  it("a campaign whose supply read reverts is skipped with one warning", async () => {
    const t = withCampaign("chimera-wired-launch", LAUNCH_BLOCK + 5n)
    t.chain.chimeraSupplies.set(WIRED, null)
    await expectSkipped(t, "supply")
  })

  it("a campaign with no Initialize at its block is skipped with one warning (synthetic)", async () => {
    const t = withCampaign("chimera-wired-launch", LAUNCH_BLOCK + 5n, (l) => !poolLogs(l))
    await expectSkipped(t, "no-initialize")
  })

  it("a transport error on the pool read fails the span and writes nothing", async () => {
    const t = withCampaign("chimera-wired-launch", LAUNCH_BLOCK + 5n)
    const getLogs = t.chain.getLogs.bind(t.chain)
    t.chain.getLogs = async (from, to, filter) => {
      if (isPoolRead(filter)) throw new Error("socket hang up")
      return getLogs(from, to, filter)
    }
    await t.idx.init()
    await expect(t.idx.backfill(LAUNCH_BLOCK, LAUNCH_BLOCK)).rejects.toThrow("socket hang up")
    const rows = await rowsOf()
    expect(rows.events).toEqual([])
    expect(rows.tokens).toEqual([])
    expect(rows.pools).toEqual([])
    expect(rows.launches).toEqual([])
  })

  it("a pool read an endpoint has not served yet is retried, not taken as a campaign without a pool", async () => {
    const t = withCampaign("chimera-wired-launch", LAUNCH_BLOCK + 5n)
    const getLogs = t.chain.getLogs.bind(t.chain)
    let unserved = 1
    t.chain.getLogs = async (from, to, filter) => {
      if (isPoolRead(filter) && unserved-- > 0) return { logs: [], toBlock: from - 1n }
      return getLogs(from, to, filter)
    }
    await t.idx.init()
    await t.idx.backfill(LAUNCH_BLOCK, LAUNCH_BLOCK)
    expect(unserved).toBe(-1)
    const rows = await rowsOf()
    expect(rows.tokens).toHaveLength(1)
    expect(rows.pools).toHaveLength(1)
    expect(rows.events.filter((e) => e.type === "launchpad.launch")).toHaveLength(1)
  })
})

describe("replays", () => {
  it("replaying the span over an existing nft.launch row keeps that row and adds launchpad.launch once", async () => {
    // Rows written by earlier versions: the campaign's log alone, so no pool logs at its block.
    const before = withCampaign(
      "chimera-wired-launch",
      LAUNCH_BLOCK + 5n,
      (l) => l.address !== UNISWAP_V4_POOL_MANAGER,
    )
    await before.idx.init()
    await before.idx.backfill(LAUNCH_BLOCK, LAUNCH_BLOCK)
    const [old] = await sql`select id, payload from indexer.events where type = 'nft.launch'`
    expect(await sql`select 1 from indexer.events where type = 'launchpad.launch'`).toHaveLength(0)

    const now = withCampaign("chimera-wired-launch", LAUNCH_BLOCK + 5n)
    await now.idx.init()
    await now.idx.backfill(LAUNCH_BLOCK, LAUNCH_BLOCK)
    await now.idx.backfill(LAUNCH_BLOCK, LAUNCH_BLOCK)
    const nftLaunches = await sql`select id, payload from indexer.events where type = 'nft.launch'`
    expect(nftLaunches).toEqual([old])
    expect(await sql`select 1 from indexer.events where type = 'launchpad.launch'`).toHaveLength(1)
    expect(await sql`select 1 from indexer.tokens`).toHaveLength(1)
    expect(await sql`select 1 from indexer.pools`).toHaveLength(1)
  })

  it("rollback below the campaign removes the token, the pool, launchpad.launch and nft_launches, and a replay writes them again", async () => {
    const t = withCampaign("chimera-wired-launch", LAUNCH_BLOCK + 5n)
    await t.idx.init()
    await store.writeBatch([], [], {
      cursor: { block: LAUNCH_BLOCK - 1n, hash: t.chain.hashOf(LAUNCH_BLOCK - 1n) },
      head: t.chain.head,
    })
    await t.idx.trigger()
    const first = await rowsOf()
    expect(first.tokens).toHaveLength(1)
    expect(t.pools.byId(WIRED_POOL)).toBeDefined()

    t.chain.reorg(LAUNCH_BLOCK)
    await t.idx.trigger()
    const gone = await rowsOf()
    expect(gone).toEqual({ events: [], tokens: [], pools: [], launches: [] })
    expect(t.pools.byId(WIRED_POOL)).toBeUndefined()

    // The chain serves the campaign again; the cursor goes back to where the first run started.
    addTx(t.chain, launchOf("chimera-wired-launch").f)
    await store.writeBatch([], [], {
      cursor: { block: LAUNCH_BLOCK - 1n, hash: t.chain.hashOf(LAUNCH_BLOCK - 1n) },
      head: t.chain.head,
    })
    await t.idx.trigger()
    expect(await rowsOf()).toEqual(first)
    expect(t.pools.byId(WIRED_POOL)).toBeDefined()
  })

  it("rollback to a fork between the campaign block and the supply read keeps the supply at 999", async () => {
    const t = withCampaign("chimera-wired-launch", LAUNCH_BLOCK + 9n)
    await t.idx.init()
    await store.writeBatch([], [], {
      cursor: { block: LAUNCH_BLOCK - 1n, hash: t.chain.hashOf(LAUNCH_BLOCK - 1n) },
      head: t.chain.head,
    })
    await t.idx.trigger()
    // The token's plain totalSupply() has fallen to 164 since the launch.
    t.chain.supplies.set(WIRED, 164n * 10n ** 18n)
    t.chain.reorg(LAUNCH_BLOCK + 3n)
    await t.idx.trigger()
    const [token] = await sql`select total_supply::text, total_supply_block from indexer.tokens`
    expect(token).toEqual({ total_supply: String(WIRED_SUPPLY), total_supply_block: LAUNCH_BLOCK })
    expect(t.chain.supplyReads.flatMap((r) => r.tokens)).not.toContain(WIRED)
  })
})

describe("Chimera swaps", () => {
  const buy = loadChimeraFixture("chimera-wired-buy")
  const activation = loadChimeraFixture("chimera-wired-activation")
  const wiredBuyOnly = (l: ChainLog) => l.address === UNISWAP_V4_POOL_MANAGER || l.topics.length > 0

  /** The WIRED launch, backfilled, then a chain that also holds the recorded buy. */
  async function withBuy(extra: ChimeraFixtureName[] = []) {
    const t = withCampaign("chimera-wired-launch", BUY_BLOCK + 100n)
    for (const name of extra) addTx(t.chain, loadChimeraFixture(name))
    addTx(t.chain, buy, wiredBuyOnly)
    await t.idx.init()
    await t.idx.backfill(LAUNCH_BLOCK, LAUNCH_BLOCK)
    return t
  }

  const swapsOf = async () =>
    (
      await sql`select payload from indexer.events where type = 'launchpad.swap' order by block, log_index`
    ).map((r) => r.payload as SwapEvent)

  it("WIRED's buy is a 3.533588 WIRED buy for 2.8998 WETH valued on 999 tokens", async () => {
    const t = await withBuy()
    await t.idx.backfill(63_334_500n, 63_334_600n)
    const swaps = await swapsOf()
    const wired = swaps.filter((s) => s.token === WIRED)
    expect(wired).toHaveLength(1)
    const s = wired[0]!
    expect(s).toMatchObject({
      launchpad: "chimera",
      token: WIRED,
      launchId: chimeraLaunchId(WIRED),
      poolId: WIRED_POOL,
      poolManager: UNISWAP_V4_POOL_MANAGER,
      side: "buy",
      trader: "0xf70da97812cb96acdf810712aa562db8dfa3dbef",
      router: "0xa32b99005c135546033944e407c53b290b5e3582",
      tokenAmount: "3533588403376143687",
      quoteAmount: "2899802167724549050",
      quoteAsset: WETH,
      price: "881615967923395121",
      marketCap: "880734351955471726223",
      athMarketCap: "880734351955471726223",
      quoteLiquidity: "39930353644719133271",
      tokenLiquidity: "47556074589214063432",
      supply: "999000000000000000000",
      blockNumber: "63334561",
      blockTimestamp: 1796832972,
      logIndex: 6,
    })
    // price × 999, to rounding.
    const byPrice = BigInt(s.price) * 999n
    const gap =
      byPrice > BigInt(s.marketCap) ? byPrice - BigInt(s.marketCap) : BigInt(s.marketCap) - byPrice
    expect(Number(gap) / Number(byPrice)).toBeLessThan(1e-15)
    expect(await sql`select venue from indexer.trades where block = ${BUY_BLOCK}`).toEqual([
      { venue: "pool" },
    ])
    expect(poolMarketCap(84380065848083779174691190464n, false, WIRED_SUPPLY)).toBe(
      880734351955471726223n,
    )
  })

  it("the buy's quote side matches StateView's in-range read, not the full-range one", async () => {
    const t = await withBuy()
    await t.idx.backfill(63_334_500n, 63_334_600n)
    const s = (await swapsOf()).find((x) => x.token === WIRED)!
    const sv = loadChimeraPoolState().pools[0]!
    const inRange = reservesInRange(sv.sqrtPriceX96, sv.liquidity, -887220, 62160).amount0
    const fullRange = reservesInRange(sv.sqrtPriceX96, sv.liquidity, null, null).amount0
    const q = BigInt(s.quoteLiquidity!)
    expect(Number(q > inRange ? q - inRange : inRange - q) / Number(inRange)).toBeLessThan(1e-4)
    expect(Number(fullRange - q) / Number(fullRange)).toBeGreaterThan(0.04)
    const raw = decodeSwap(buy.logs.find((l) => l.topics[0] === SWAP_TOPIC)!)!
    expect(sv.liquidity).toBe(raw.liquidity)
  })

  it("an activation to the zero address before the buy leaves the supply at 999", async () => {
    const t = await withBuy(["chimera-wired-activation"])
    // WIRED's plain totalSupply() reads the head value, so a re-read would show.
    t.chain.supplies.set(WIRED, 164n * 10n ** 18n)
    await t.idx.backfill(activation.blockNumber, BUY_BLOCK)
    const s = (await swapsOf()).find((x) => x.token === WIRED)!
    expect(s.supply).toBe(String(WIRED_SUPPLY))
    const [token] =
      await sql`select total_supply::text from indexer.tokens where address = ${WIRED}`
    expect(token!.total_supply).toBe(String(WIRED_SUPPLY))
  })

  it("the launch and a swap in the same span are both indexed (synthetic swap)", async () => {
    const t = withCampaign("chimera-wired-launch", LAUNCH_BLOCK + 10n)
    const block = LAUNCH_BLOCK + 5n
    const tx = `0x${"ab".repeat(32)}` as Hash
    t.chain.add(
      swapLog(
        {
          poolId: WIRED_POOL,
          sender: "0xa32b99005c135546033944e407c53b290b5e3582",
          amount0: -(10n ** 18n),
          amount1: 10n ** 18n,
          sqrtPriceX96: 1772553485761298407317083057277n,
          liquidity: 44652494261833910468n,
          tick: 62159,
        },
        { blockNumber: block, transactionHash: tx, logIndex: 0 },
      ),
    )
    sender(t.chain, block, tx, "0xf70da97812cb96acdf810712aa562db8dfa3dbef")
    await t.idx.init()
    await t.idx.backfill(LAUNCH_BLOCK, block)
    const types = (await rowsOf()).events.map((e) => e.type)
    expect(types).toContain("launchpad.launch")
    expect(types).toContain("launchpad.swap")
    expect(await sql`select venue from indexer.trades`).toEqual([{ venue: "pool" }])
    expect(await sql`select address from indexer.tokens`).toEqual([{ address: WIRED }])
    const launch = (await rowsOf()).events.find((e) => e.type === "launchpad.launch")!
    expect((launch.payload as LaunchEvent).launchpad).toBe("chimera")
  })
})

describe("a campaign on another hook, quoted in native ETH", () => {
  const HOOK = "0x680af79c5efc04bbe170add64242a70f36ebaddc"
  const TOKEN = "0xe324752010288f9eb2d4e16fc5cc7e5c197799ba"
  const POOL = "0x8bba248f829df381a1999f41b0e51fd68fc98d822458e8aa9d113bf2e385ce49" as Hash
  const f = loadChimeraFixture("chimera-eth-launch")

  async function launched() {
    const t = build(f.blockNumber + 5n)
    addTx(t.chain, f)
    const s = f.supplies[0]!
    t.chain.chimeraSupplies.set(s.token, s.totalSupply + s.permanentSupply * s.unit)
    t.chain.erc20Names.set(s.token, { symbol: "TEST", name: "Test" })
    await t.idx.init()
    await store.writeBatch([], [], {
      cursor: { block: f.blockNumber - 1n, hash: t.chain.hashOf(f.blockNumber - 1n) },
      head: t.chain.head,
    })
    await t.idx.trigger()
    return t
  }

  it("writes its token, its pool in Calamari's PoolManager, one launch and its buy and sell", async () => {
    const t = await launched()
    const rows = await rowsOf()
    const launches = rows.events.filter((e) => e.type === "launchpad.launch")
    expect(launches).toHaveLength(1)
    expect(launches[0]!.payload).toMatchObject({
      token: TOKEN,
      hook: HOOK,
      quoteAsset: ZERO_ADDRESS,
      poolId: POOL,
      poolManager: CALAMARI_POOL_MANAGER,
      totalSupply: "1000000000000000000000",
    })
    expect(rows.tokens).toHaveLength(1)
    expect(rows.tokens[0]).toMatchObject({ address: TOKEN, hook: HOOK, quote_asset: ZERO_ADDRESS })
    expect(rows.pools).toHaveLength(1)
    expect(rows.pools[0]).toMatchObject({
      pool_id: POOL,
      pool_manager: CALAMARI_POOL_MANAGER,
      hook: HOOK,
      quote_asset: ZERO_ADDRESS,
      token_is_currency0: false,
    })
    expect(t.pools.byId(POOL)).toMatchObject({ poolManager: CALAMARI_POOL_MANAGER, hook: HOOK })
    const swaps = rows.events.filter((e) => e.type === "launchpad.swap")
    expect(swaps.map((e) => (e.payload as SwapEvent).side)).toEqual(["buy", "sell"])
    expect(swaps.map((e) => (e.payload as SwapEvent).quoteAsset)).toEqual([
      ZERO_ADDRESS,
      ZERO_ADDRESS,
    ])
    expect(
      await sql`select quote_asset, quote_decimals from indexer.hooks where address = ${HOOK}`,
    ).toEqual([{ quote_asset: ZERO_ADDRESS, quote_decimals: 18 }])
    expect(t.reports).toEqual([])
  })

  it("rollback removes the token, the pool and the events, and a replay writes them again", async () => {
    const t = await launched()
    const first = await rowsOf()
    t.chain.reorg(f.blockNumber)
    await t.idx.trigger()
    expect(await rowsOf()).toEqual({ events: [], tokens: [], pools: [], launches: [] })
    expect(t.pools.byId(POOL)).toBeUndefined()

    // The block is on a new fork, so its senders are recorded again under the new hash.
    t.chain.senders.delete(f.blockNumber)
    addTx(t.chain, f)
    await store.writeBatch([], [], {
      cursor: { block: f.blockNumber - 1n, hash: t.chain.hashOf(f.blockNumber - 1n) },
      head: t.chain.head,
    })
    await t.idx.trigger()
    expect(await rowsOf()).toEqual(first)
  })
})
