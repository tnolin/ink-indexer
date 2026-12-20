import type {
  AuctionCheckpoint,
  ChainLog,
  ClassicLaunch,
  InkfunLaunchState,
  LaunchKey,
  LaunchState,
  MasterLaunchConfig,
  NftxListingRead,
  TsunamiCurveState,
} from "@ink-indexer/sdk"
import { readErc20Names, readSentrylauncherTokens } from "@ink-indexer/sdk"
import { type Address, type Hash, pad, toHex } from "viem"
import type { Chain } from "../src/chain"
import type { LogFilter } from "../src/rpc"

/** eth_getLogs matching: the address, then each topic position (null matches anything, an array matches any of its topics). */
export function matchesFilter(l: ChainLog, f: LogFilter): boolean {
  if (f.address !== undefined) {
    const wanted = [f.address].flat().map((a) => a.toLowerCase())
    if (!wanted.includes(l.address.toLowerCase())) return false
  }
  if (f.topics.length > l.topics.length) return false
  return f.topics.every((want, i) => {
    if (want === null) return true
    return [want].flat().some((t) => t.toLowerCase() === l.topics[i]?.toLowerCase())
  })
}

/** In-memory Ink. Block n has timestamp n; reorg() moves every block from a height onto a new fork. */
export class FakeChain implements Chain {
  head: bigint
  maxSpan = 1_000n
  logs: ChainLog[] = []
  states = new Map<string, LaunchState>()
  /** Per token, its `totalSupply()`; a function gives it per block. A token with no entry reads 10^27. */
  supplies = new Map<string, bigint | ((block: bigint) => bigint)>()
  /** Per contract, its mint stats at a block. A contract with no entry has no `getMintStats`. */
  mintStats = new Map<
    string,
    (block: bigint) => { totalSupply: bigint; maxSupply: bigint } | null
  >()
  /** Per contract, what `maxSupply()` answers. A contract with no entry has none (null). */
  maxSupplies = new Map<string, bigint>()
  maxSupplyReads: { contract: Address; block: bigint }[] = []
  /** Per contract, its `totalSupply()` at a block; null is a revert. A contract with no entry reverts. */
  totalSupplyAt = new Map<string, (block: bigint) => bigint | null>()
  /** Per address, the block its code was deployed at. An address with no entry has no code. */
  deployedAt = new Map<string, bigint>()
  priorReads: { method: "totalSupply" | "code"; address: Address; block: bigint }[] = []
  erc20 = new Map<string, { decimals: number; symbol: string }>()
  /** Per token, what `symbol()` and `name()` answer; null is a revert. A token with no entry reverts on both. */
  erc20Names = new Map<string, { symbol: string | null; name: string | null }>()
  nameReads: { tokens: Address[]; block: bigint }[] = []
  /** Per Sentry V5 token, what `schedule(token)` answers; a token with no entry makes the read fail. */
  feeSchedules = new Map<string, unknown>()
  /** Every readSentrylauncherTokens call. */
  sentryReads: { tokens: { token: Address; v5: boolean }[]; block: bigint }[] = []
  /** Per block, its hash, each transaction's sender and, when given, its timestamp (else the block number). A block with no entry is not served (null). */
  senders = new Map<
    bigint,
    {
      hash: Hash
      senders: Map<Hash, Address>
      /** Each transaction's target; a transaction with no entry has none (a creation). */
      targets?: Map<Hash, Address | null>
      timestamp?: number
    }
  >()
  /** Per `token:holder`, the balance; a function gives it per block. A pair with no entry reads 0. */
  balances = new Map<string, bigint | ((block: bigint) => bigint)>()
  getBlockSendersCalls = 0
  /** When set, a getBlockSenders call waits this many ms before answering. */
  sendersDelayMs: ((n: bigint) => number) | undefined
  /** Per block, an error getBlockSenders throws instead of answering. */
  sendersErrors = new Map<bigint, Error>()
  /** The block of every getBlockSenders call, in call order. */
  sendersOrder: bigint[] = []
  sendersInFlight = 0
  maxSendersInFlight = 0
  /** When set, a readTotalSupplies call at a block waits this many ms before answering. */
  supplyDelayMs: ((block: bigint) => number) | undefined
  supplyInFlight = 0
  maxSupplyInFlight = 0
  readBalancesCalls = 0
  /** The block of every readBalances call. */
  balanceReads: bigint[] = []
  stateReads: bigint[] = []
  /** Per ink.fun curve address, what `readInkfunLaunches` answers. A curve with no entry throws. */
  inkfunLaunches = new Map<string, InkfunLaunchState>()
  inkfunLaunchReads: { curves: Address[]; block: bigint }[] = []
  /** Per ink.fun curve address, its `tokensSold()`; a function gives it per block. A curve with no entry throws. */
  curveSold = new Map<string, bigint | ((block: bigint) => bigint)>()
  curveSoldReads: { curves: Address[]; block: bigint }[] = []
  /** Per Tsunami curve address, what `readTsunamiCurves` answers; a function gives it per block. A curve with no entry throws. */
  tsunamiCurves = new Map<string, TsunamiCurveState | ((block: bigint) => TsunamiCurveState)>()
  tsunamiCurveReads: { curves: Address[]; block: bigint }[] = []
  /** Per Hookit Classic launch id, what `readClassicLaunches` answers; a function gives it per block. An id with no entry throws. */
  classicLaunches = new Map<bigint, ClassicLaunch | ((block: bigint) => ClassicLaunch)>()
  classicLaunchReads: { ids: bigint[]; block: bigint }[] = []
  /** Per `factory:launchId`, what `readMasterLaunchConfigs` answers: null when the factory has no such launch, an Error to make the read fail. */
  masterConfigs = new Map<string, MasterLaunchConfig | null | Error>()
  masterConfigReads: { launches: { factory: Address; launchId: bigint }[]; block: bigint }[] = []
  /** Per token, what `metadataURI()` answers; a token with no entry (or null) reverts. */
  metadataUris = new Map<string, string | null>()
  metadataUriReads: { tokens: Address[]; block: bigint }[] = []
  /** Per `collection:tokenId`, what `readNftxListings` answers (null is a revert); a function gives it per block. An item with no entry reverts. */
  nftxListings = new Map<
    string,
    NftxListingRead | null | ((block: bigint) => NftxListingRead | null)
  >()
  nftxListingReads: { items: { collection: Address; tokenId: bigint }[]; block: bigint }[] = []
  /** Per collection, its NFTX pool size; a function gives it per block, null is a revert. A collection with no entry reverts. */
  nftxPoolCounts = new Map<string, number | null | ((block: bigint) => number | null)>()
  poolCountReads: { collections: Address[]; block: bigint }[] = []
  /** An error `readNftxPoolCounts` throws instead of answering. */
  poolCountError: Error | undefined
  /** Per contract, what `owner()` answers; a contract with no entry reverts (null). */
  owners = new Map<string, Address | null>()
  ownerReads: { contracts: Address[]; block: bigint }[] = []
  /** Per auction, what `readAuctionCheckpoint` answers (null is a revert); a function gives it per block. An auction with no entry reverts. */
  auctionCheckpoints = new Map<
    string,
    AuctionCheckpoint | null | ((block: bigint) => AuctionCheckpoint | null)
  >()
  auctionCheckpointReads: { auction: Address; block: bigint }[] = []
  /** Every readTotalSupplies call. */
  supplyReads: { tokens: Address[]; block: bigint }[] = []
  /** Per Chimera token, its constant supply; null makes the read revert. A token with no entry reads as null. */
  chimeraSupplies = new Map<Address, bigint | null>()
  /** Every readChimeraSupplies call. */
  chimeraSupplyCalls: { tokens: Address[]; block: bigint }[] = []
  /** Every getBlock call. */
  getBlockCalls: bigint[] = []
  /** What getBlock answers as a block's time; a block with no entry reads as its own number. */
  blockTimes = new Map<bigint, bigint>()
  getLogsCalls: [bigint, bigint][] = []
  getBlockNumberCalls = 0
  /** When set, getBlockNumber answers this instead of `head`: a provider stuck on an old block. */
  staleHead: bigint | undefined
  /** What each transport's own eth_blockNumber answers. Empty when none answers. */
  transportHeads: { name: string; head: bigint }[] = []
  /** The `from` of every getTransportHeads call. */
  transportHeadReads: bigint[] = []
  /** The log transport is this many blocks behind head. */
  logLag = 0n
  /** Blocks for which getBlock answers null once (a lagging node that has not seen them yet). */
  nullOnce = new Set<bigint>()
  private forks: { from: bigint; id: number }[] = []

  constructor(head: bigint) {
    this.head = head
  }

  hashOf(n: bigint): Hash {
    let id = 0
    for (const f of this.forks) if (n >= f.from) id = f.id
    return pad(toHex(n * 1000n + BigInt(id)), { size: 32 }) as Hash
  }

  add(log: ChainLog) {
    this.logs.push(log)
  }

  logsIn(from: bigint, to: bigint, filter?: LogFilter): ChainLog[] {
    return this.logs
      .filter((l) => l.blockNumber >= from && l.blockNumber <= to)
      .filter((l) => !filter || matchesFilter(l, filter))
      .map((l) => ({ ...l, blockHash: this.hashOf(l.blockNumber) }))
  }

  reorg(from: bigint) {
    this.forks.push({ from, id: this.forks.length + 1 })
    this.logs = this.logs.filter((l) => l.blockNumber < from)
  }

  async getBlockNumber() {
    this.getBlockNumberCalls++
    return this.staleHead ?? this.head
  }

  async getTransportHeads(from: bigint) {
    this.transportHeadReads.push(from)
    return this.transportHeads
  }

  async getBlock(n: bigint) {
    this.getBlockCalls.push(n)
    if (this.nullOnce.delete(n)) return null
    return n > this.head ? null : { hash: this.hashOf(n), timestamp: this.blockTimes.get(n) ?? n }
  }

  async getBlockSenders(n: bigint) {
    this.getBlockSendersCalls++
    this.sendersOrder.push(n)
    this.sendersInFlight++
    this.maxSendersInFlight = Math.max(this.maxSendersInFlight, this.sendersInFlight)
    try {
      const wait = this.sendersDelayMs?.(n)
      if (wait !== undefined) await new Promise((r) => setTimeout(r, wait))
    } finally {
      this.sendersInFlight--
    }
    const failure = this.sendersErrors.get(n)
    if (failure) throw failure
    const s = this.senders.get(n)
    return s
      ? {
          hash: s.hash,
          timestamp: s.timestamp ?? Number(n),
          senders: s.senders,
          targets: s.targets ?? new Map<Hash, Address | null>(),
        }
      : null
  }

  async readBalances(pairs: { token: Address; holder: Address }[], block: bigint) {
    this.readBalancesCalls++
    this.balanceReads.push(block)
    return pairs.map((p) => {
      const v = this.balances.get(`${p.token}:${p.holder}`) ?? 0n
      return typeof v === "function" ? v(block) : v
    })
  }

  async getLogs(from: bigint, to: bigint, filter: LogFilter) {
    // The real LogRouter clamps to the transport's own head and waits when it is behind `from`; here the transport catches up.
    if (this.head - this.logLag < from) this.logLag = 0n
    const end = [from + this.maxSpan - 1n, to, this.head - this.logLag].reduce((a, b) =>
      a < b ? a : b,
    )
    this.getLogsCalls.push([from, end])
    return { logs: this.logsIn(from, end, filter), toBlock: end }
  }

  async readLaunchStates(keys: LaunchKey[], block: bigint) {
    this.stateReads.push(block)
    return keys.map((k) => {
      const s = this.states.get(`${k.hook}:${k.launchId}`)
      if (!s) throw new Error(`no fake state for ${k.hook}:${k.launchId}`)
      return s
    })
  }

  async readInkfunLaunches(launches: { token: Address; curve: Address }[], block: bigint) {
    this.inkfunLaunchReads.push({ curves: launches.map((l) => l.curve), block })
    return launches.map((l) => {
      const s = this.inkfunLaunches.get(l.curve)
      if (!s) throw new Error(`no fake ink.fun launch for ${l.curve}`)
      return s
    })
  }

  async readCurveSold(curves: Address[], block: bigint) {
    this.curveSoldReads.push({ curves, block })
    return curves.map((c) => {
      const v = this.curveSold.get(c)
      if (v === undefined) throw new Error(`no fake tokensSold for ${c}`)
      return typeof v === "function" ? v(block) : v
    })
  }

  async readClassicLaunches(ids: bigint[], block: bigint) {
    this.classicLaunchReads.push({ ids, block })
    return ids.map((id) => {
      const v = this.classicLaunches.get(id)
      if (v === undefined) throw new Error(`no fake Classic launch ${id}`)
      return typeof v === "function" ? v(block) : v
    })
  }

  async readMasterLaunchConfigs(launches: { factory: Address; launchId: bigint }[], block: bigint) {
    this.masterConfigReads.push({ launches, block })
    return launches.map((l) => {
      const v = this.masterConfigs.get(`${l.factory}:${l.launchId}`) ?? null
      if (v instanceof Error) throw v
      return v
    })
  }

  async readMetadataUris(tokens: Address[], block: bigint) {
    this.metadataUriReads.push({ tokens, block })
    return tokens.map((t) => this.metadataUris.get(t) ?? null)
  }

  async readTsunamiCurves(curves: Address[], block: bigint) {
    this.tsunamiCurveReads.push({ curves, block })
    return curves.map((c) => {
      const v = this.tsunamiCurves.get(c)
      if (v === undefined) throw new Error(`no fake Tsunami curve for ${c}`)
      return typeof v === "function" ? v(block) : v
    })
  }

  async readNftxListings(
    items: { collection: Address; tokenId: bigint; listings?: Address }[],
    block: bigint,
  ) {
    this.nftxListingReads.push({ items, block })
    return items.map((i) => {
      const v = this.nftxListings.get(`${i.collection}:${i.tokenId}`) ?? null
      return typeof v === "function" ? v(block) : v
    })
  }

  async readNftxPoolCounts(reads: { collection: Address; createdBlock: bigint }[], block: bigint) {
    const collections = reads.map((r) => r.collection)
    this.poolCountReads.push({ collections, block })
    if (this.poolCountError) throw this.poolCountError
    return collections.map((c) => {
      const v = this.nftxPoolCounts.get(c) ?? null
      return typeof v === "function" ? v(block) : v
    })
  }

  async readOwners(contracts: Address[], block: bigint) {
    this.ownerReads.push({ contracts, block })
    return contracts.map((c) => this.owners.get(c) ?? null)
  }

  async readAuctionCheckpoint(auction: Address, block: bigint) {
    this.auctionCheckpointReads.push({ auction, block })
    const v = this.auctionCheckpoints.get(auction) ?? null
    return typeof v === "function" ? v(block) : v
  }

  async readTotalSupplies(tokens: Address[], block?: bigint) {
    if (block !== undefined) this.supplyReads.push({ tokens, block })
    const wait = block === undefined ? undefined : this.supplyDelayMs?.(block)
    if (wait !== undefined) {
      this.supplyInFlight++
      this.maxSupplyInFlight = Math.max(this.maxSupplyInFlight, this.supplyInFlight)
      try {
        await new Promise((r) => setTimeout(r, wait))
      } finally {
        this.supplyInFlight--
      }
    }
    return tokens.map((t) => {
      const v = this.supplies.get(t) ?? 10n ** 27n
      return typeof v === "function" ? v(block ?? this.head) : v
    })
  }

  async readChimeraSupplies(items: { token: Address; collection: Address }[], block: bigint) {
    this.chimeraSupplyCalls.push({ tokens: items.map((i) => i.token), block })
    return items.map((i) => this.chimeraSupplies.get(i.token) ?? null)
  }

  async readErc20Meta(token: Address) {
    const m = this.erc20.get(token)
    if (!m) throw new Error(`no fake erc20 for ${token}`)
    return m
  }

  async readErc20Names(tokens: Address[], block: bigint) {
    this.nameReads.push({ tokens, block })
    // Through the SDK read, so what a token answers is cleaned as it is in production.
    const answer = (t: string, fn: "symbol" | "name") => {
      const m = this.erc20Names.get(t as Address)
      return m
        ? { status: "success", result: fn === "symbol" ? m.symbol : m.name }
        : { status: "failure" }
    }
    const client = {
      multicall: async ({
        contracts,
      }: {
        contracts: { address: string; functionName: "symbol" | "name" }[]
      }) => contracts.map((c) => answer(c.address, c.functionName)),
    } as unknown as Parameters<typeof readErc20Names>[0]
    return readErc20Names(client, tokens, block)
  }

  async readSentrylauncherTokens(tokens: { token: Address; v5: boolean }[], block: bigint) {
    this.sentryReads.push({ tokens, block })
    const client = {
      multicall: async ({
        contracts,
      }: {
        contracts: { address: Address; functionName: string; args?: [Address] }[]
      }) =>
        contracts.map((c) => {
          if (c.functionName === "schedule") {
            const result = this.feeSchedules.get(c.args![0])
            return result === undefined ? { status: "failure" } : { status: "success", result }
          }
          const m = this.erc20Names.get(c.address)
          return m
            ? { status: "success", result: c.functionName === "symbol" ? m.symbol : m.name }
            : { status: "failure" }
        }),
    } as unknown as Parameters<typeof readSentrylauncherTokens>[0]
    return readSentrylauncherTokens(client, tokens, block)
  }

  async readMintStats(contract: Address, _minter: Address, block: bigint) {
    return this.mintStats.get(contract)?.(block) ?? null
  }

  async readMaxSupply(contract: Address, block: bigint) {
    this.maxSupplyReads.push({ contract, block })
    return this.maxSupplies.get(contract) ?? null
  }

  async readTotalSupplyAt(contract: Address, block: bigint) {
    this.priorReads.push({ method: "totalSupply", address: contract, block })
    return this.totalSupplyAt.get(contract)?.(block) ?? null
  }

  async hasCodeAt(address: Address, block: bigint) {
    this.priorReads.push({ method: "code", address, block })
    const deployed = this.deployedAt.get(address)
    return deployed !== undefined && block >= deployed
  }
}
