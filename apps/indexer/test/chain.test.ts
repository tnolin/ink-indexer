import { NFTX_LISTINGS, NFTX_LISTINGS_2, NFTX_LOCKER, NFTX_LOCKER_2 } from "@ink-indexer/sdk"
import {
  BlockNotFoundError,
  ContractFunctionExecutionError,
  decodeFunctionData,
  encodeFunctionResult,
  parseAbi,
  SocketClosedError,
  TimeoutError,
  toFunctionSelector,
  WebSocketRequestError,
} from "viem"
import { describe, expect, it } from "vitest"
import { type BlockReader, viemChain } from "../src/chain"
import type { LogRouter } from "../src/rpc"

const socketError = () =>
  new WebSocketRequestError({
    url: "wss://ws-gel.inkonchain.com/",
    cause: new SocketClosedError({ url: "wss://ws-gel.inkonchain.com/" }),
  })

function setup(getBlockNumber: () => Promise<bigint>) {
  const sleeps: number[] = []
  const logged: [string, string][] = []
  const client = {
    getBlockNumber,
    getBlock: async () => {
      throw new Error("not used")
    },
  } as unknown as Parameters<typeof viemChain>[0] & BlockReader
  const chain = viemChain(client, {} as LogRouter, {
    logger: (l, m) => logged.push([l, m]),
    sleep: async (ms) => {
      sleeps.push(ms)
    },
  })
  return { chain, sleeps, logged }
}

describe("viemChain socket errors", () => {
  it("logs and retries a read that fails on the socket instead of throwing", async () => {
    let calls = 0
    const { chain, sleeps, logged } = setup(async () => {
      if (++calls <= 3) throw socketError()
      return 42n
    })
    expect(await chain.getBlockNumber()).toBe(42n)
    expect(calls).toBe(4)
    expect(sleeps).toEqual([1_000, 2_000, 4_000])
    expect(logged.map(([l, m]) => `${l} ${m}`)).toEqual(
      Array(3).fill("warn RPC read failed; retrying"),
    )
  })

  it("caps the retry backoff at 30 s", async () => {
    let calls = 0
    const { chain, sleeps } = setup(async () => {
      if (++calls <= 8) throw socketError()
      return 1n
    })
    await chain.getBlockNumber()
    expect(Math.max(...sleeps)).toBe(30_000)
  })

  it("still fails fast on any other error", async () => {
    const boom = new Error("execution reverted")
    const { chain, sleeps } = setup(async () => {
      throw boom
    })
    await expect(chain.getBlockNumber()).rejects.toBe(boom)
    expect(sleeps).toEqual([])
  })

  it("keeps returning null for a missing block", async () => {
    const client = {
      getBlockNumber: async () => 1n,
      getBlock: async () => {
        throw new BlockNotFoundError({ blockNumber: 5n })
      },
    } as unknown as Parameters<typeof viemChain>[0] & BlockReader
    expect(await viemChain(client, {} as LogRouter).getBlock(5n)).toBeNull()
  })
})

const timeoutError = () => new TimeoutError({ body: {}, url: "wss://ws-gel.inkonchain.com/" })
const KEY = { hook: "0x0000000000000000000000000000000000000001", launchId: "1" } as never
const TOKEN = "0x0000000000000000000000000000000000000002" as const

function fullChain(
  multicall: (args: { blockNumber?: bigint }) => Promise<unknown>,
  getBlock: () => Promise<unknown>,
  opts: { isStopping?: () => boolean } = {},
) {
  const sleeps: number[] = []
  const logged: string[] = []
  const client = { getBlockNumber: async () => 1n, getBlock, multicall } as unknown as Parameters<
    typeof viemChain
  >[0] &
    BlockReader
  const chain = viemChain(client, {} as LogRouter, {
    logger: (l, m) => logged.push(`${l} ${m}`),
    sleep: async (ms) => {
      sleeps.push(ms)
    },
    ...opts,
  })
  return { chain, sleeps, logged }
}

describe("viemChain timeouts, stopping and every read", () => {
  it("retries a timed-out read with one warn per retry", async () => {
    let calls = 0
    const { chain, sleeps, logged } = setup(async () => {
      if (++calls <= 2) throw timeoutError()
      return 7n
    })
    expect(await chain.getBlockNumber()).toBe(7n)
    expect(sleeps).toEqual([1_000, 2_000])
    expect(logged).toHaveLength(2)
  })

  it("retries a ContractFunctionExecutionError caused by a socket error or timeout", async () => {
    for (const cause of [socketError(), timeoutError()]) {
      let calls = 0
      const { chain } = fullChain(
        async () => {
          if (++calls === 1)
            throw new ContractFunctionExecutionError(cause as never, { abi: [], functionName: "f" })
          return [1n]
        },
        async () => ({}),
      )
      expect(await chain.readTotalSupplies([TOKEN], 1n)).toEqual([1n])
      expect(calls).toBe(2)
    }
  })

  it("readChimeraSupplies reads at the given block and retries a transport error", async () => {
    const blocks: (bigint | undefined)[] = []
    let calls = 0
    const { chain, sleeps } = fullChain(
      async (args: { blockNumber?: bigint }) => {
        blocks.push(args.blockNumber)
        if (++calls === 1) throw socketError()
        return [
          { status: "success", result: 164n },
          { status: "success", result: 1n },
          { status: "success", result: 835n },
        ]
      },
      async () => ({}),
    )
    expect(await chain.readChimeraSupplies([{ token: TOKEN, collection: TOKEN }], 77n)).toEqual([
      999n,
    ])
    expect(blocks).toEqual([77n, 77n])
    expect(sleeps).toEqual([1_000])
  })

  it("rethrows the last error without retrying once shutdown has begun", async () => {
    let calls = 0
    const err = socketError()
    const { chain, sleeps, logged } = fullChain(
      async () => {
        calls++
        throw err
      },
      async () => ({}),
      { isStopping: () => true },
    )
    await expect(chain.readErc20Meta(TOKEN)).rejects.toBe(err)
    expect(calls).toBe(1)
    expect(sleeps).toEqual([])
    expect(logged).toEqual([])
  })

  it("stops retrying when shutdown begins between attempts", async () => {
    let stopping = false
    let calls = 0
    const err = timeoutError()
    const { chain } = fullChain(
      async () => {
        calls++
        stopping = true
        throw err
      },
      async () => ({}),
      { isStopping: () => stopping },
    )
    await expect(chain.readLaunchStates([KEY], 1n)).rejects.toBe(err)
    expect(calls).toBe(1)
  })

  it("retries getBlock and each state read on socket errors and timeouts", async () => {
    for (const mk of [socketError, timeoutError]) {
      let n = 0
      const flaky =
        <T>(v: T) =>
        async () => {
          if (++n % 2 === 1) throw mk()
          return v
        }
      const hash = `0x${"AB".repeat(32)}`
      const { chain } = fullChain(
        flaky([{ token: TOKEN, sold: 1n }]),
        flaky({ hash, timestamp: 5n }),
      )
      expect(await chain.getBlock(1n)).toEqual({ hash: hash.toLowerCase(), timestamp: 5n })
      const supplyChain = fullChain(flaky([3n]), async () => ({}))
      expect(await supplyChain.chain.readTotalSupplies([TOKEN], 1n)).toEqual([3n])
      const metaChain = fullChain(flaky([18, "T"]), async () => ({}))
      expect(await metaChain.chain.readErc20Meta(TOKEN)).toEqual({ decimals: 18, symbol: "T" })
      const namesChain = fullChain(
        flaky([
          { status: "success", result: "T" },
          { status: "failure", error: new Error("reverted") },
        ]),
        async () => ({}),
      )
      expect(await namesChain.chain.readErc20Names([TOKEN], 5n)).toEqual([
        { symbol: "T", name: null },
      ])
      const launchChain = fullChain(
        flaky([
          {
            token: TOKEN,
            sold: 1n,
            raised: 1n,
            netContributions: 1n,
            targetRaise: 1n,
            saleSupply: 1n,
            gainBps: 1n,
            finalized: false,
          },
        ]),
        async () => ({}),
      )
      expect(await launchChain.chain.readLaunchStates([KEY], 1n)).toHaveLength(1)
    }
  })

  it("retries a mint stats read on socket errors and returns null for a revert", async () => {
    const words = (...n: bigint[]) =>
      `0x${n.map((x) => x.toString(16).padStart(64, "0")).join("")}` as const
    let calls = 0
    const client = {
      getBlockNumber: async () => 1n,
      getBlock: async () => ({}),
      call: async () => {
        if (++calls === 1) throw socketError()
        return { data: words(0n, 7n, 10n) }
      },
    } as unknown as Parameters<typeof viemChain>[0] & BlockReader
    const chain = viemChain(client, {} as LogRouter, { logger: () => {}, sleep: async () => {} })
    expect(await chain.readMintStats(TOKEN, TOKEN, 1n)).toEqual({ totalSupply: 7n, maxSupply: 10n })
    expect(calls).toBe(2)

    const reverting = viemChain(
      {
        ...client,
        call: async () => {
          throw Object.assign(new Error("reverted"), { code: 3 })
        },
      } as never,
      {} as LogRouter,
    )
    expect(await reverting.readMintStats(TOKEN, TOKEN, 1n)).toBeNull()
  })

  it("reads an NFT total supply and contract code at a block, retrying socket errors", async () => {
    const words = (n: bigint) => `0x${n.toString(16).padStart(64, "0")}` as const
    let calls = 0
    const asked: unknown[] = []
    const client = {
      getBlockNumber: async () => 1n,
      getBlock: async () => ({}),
      call: async () => {
        if (++calls === 1) throw socketError()
        return { data: words(100n) }
      },
      getCode: async (p: unknown) => {
        asked.push(p)
        return "0x6080"
      },
    } as unknown as Parameters<typeof viemChain>[0] & BlockReader
    const chain = viemChain(client, {} as LogRouter, { logger: () => {}, sleep: async () => {} })
    expect(await chain.readTotalSupplyAt(TOKEN, 9n)).toBe(100n)
    expect(calls).toBe(2)
    expect(await chain.hasCodeAt(TOKEN, 9n)).toBe(true)
    expect(asked).toEqual([{ address: TOKEN, blockNumber: 9n }])
  })

  it("still fails fast from every read on a non-socket error", async () => {
    const boom = new ContractFunctionExecutionError(new Error("execution reverted") as never, {
      abi: [],
      functionName: "f",
    })
    const reject = async () => {
      throw boom
    }
    const { chain, sleeps } = fullChain(reject, reject)
    await expect(chain.getBlock(1n)).rejects.toBe(boom)
    await expect(chain.readLaunchStates([KEY], 1n)).rejects.toBe(boom)
    await expect(chain.readTotalSupplies([TOKEN], 1n)).rejects.toBe(boom)
    await expect(chain.readErc20Meta(TOKEN)).rejects.toBe(boom)
    expect(sleeps).toEqual([])
  })
})

describe("viemChain repeated failures", () => {
  it("warns for the first four consecutive failures and logs errors from the fifth, naming call and endpoint", async () => {
    const logged: [string, string, Record<string, unknown> | undefined][] = []
    let calls = 0
    const client = {
      getBlockNumber: async () => {
        if (++calls <= 6) throw timeoutError()
        return 1n
      },
      getBlock: async () => ({}),
    } as unknown as Parameters<typeof viemChain>[0] & BlockReader
    const chain = viemChain(client, {} as LogRouter, {
      logger: (l, m, f) => logged.push([l, m, f]),
      sleep: async () => {},
    })
    await chain.getBlockNumber()
    expect(logged.map(([l]) => l)).toEqual(["warn", "warn", "warn", "warn", "error", "error"])
    expect(logged[4]![2]).toMatchObject({
      call: "getBlockNumber",
      failures: 5,
      url: "wss://ws-gel.inkonchain.com/",
    })
    expect(logged[0]![2]).toMatchObject({ call: "getBlockNumber", failures: 1 })
  })

  it("counts consecutive failures per call, starting again after a success", async () => {
    const levels: string[] = []
    let calls = 0
    const client = {
      getBlockNumber: async () => {
        // fail 3, succeed, fail 3, succeed
        if (calls++ % 4 !== 3) throw timeoutError()
        return 1n
      },
      getBlock: async () => ({}),
    } as unknown as Parameters<typeof viemChain>[0] & BlockReader
    const chain = viemChain(client, {} as LogRouter, {
      logger: (l) => levels.push(l),
      sleep: async () => {},
    })
    await chain.getBlockNumber()
    await chain.getBlockNumber()
    expect(levels).toEqual(Array(6).fill("warn"))
  })
})

describe("viemChain block senders and balances", () => {
  const A = "0xAbCdEf0000000000000000000000000000000001"
  const B = "0xAbCdEf0000000000000000000000000000000002"
  const TX = `0x${"CD".repeat(32)}`
  const HASH = `0x${"AB".repeat(32)}`

  it("getBlockSenders maps hashes to lowercase senders and returns the block hash and timestamp", async () => {
    const args: unknown[] = []
    const { chain } = fullChain(
      async () => [],
      async (...a: unknown[]) => {
        args.push(a[0])
        return {
          hash: HASH,
          timestamp: 7n,
          transactions: [{ hash: TX, from: A }, `0x${"11".repeat(32)}`],
        }
      },
    )
    const r = await chain.getBlockSenders(9n)
    expect(args).toEqual([{ blockNumber: 9n, includeTransactions: true }])
    expect(r?.hash).toBe(HASH.toLowerCase())
    expect(r?.timestamp).toBe(7)
    expect([...(r?.senders ?? [])]).toEqual([[TX.toLowerCase(), A.toLowerCase()]])
  })

  it("getBlockSenders returns null for a missing block", async () => {
    const missing = fullChain(
      async () => [],
      async () => {
        throw new BlockNotFoundError({ blockNumber: 5n })
      },
    )
    expect(await missing.chain.getBlockSenders(5n)).toBeNull()
    const noHash = fullChain(
      async () => [],
      async () => ({ hash: null, timestamp: 1n }),
    )
    expect(await noHash.chain.getBlockSenders(5n)).toBeNull()
  })

  it("getBlockSenders retries a transport error", async () => {
    for (const mk of [socketError, timeoutError]) {
      let n = 0
      const { chain, sleeps } = fullChain(
        async () => [],
        async () => {
          if (++n === 1) throw mk()
          return { hash: HASH, timestamp: 1n, transactions: [] }
        },
      )
      expect((await chain.getBlockSenders(1n))?.senders.size).toBe(0)
      expect(n).toBe(2)
      expect(sleeps).toEqual([1_000])
    }
  })

  it("readBalances reads at the given block and retries a transport error", async () => {
    let n = 0
    const seen: unknown[] = []
    const { chain, sleeps } = fullChain(
      async (...a: unknown[]) => {
        if (++n === 1) throw socketError()
        seen.push((a[0] as { blockNumber: bigint }).blockNumber)
        return [5n, 6n]
      },
      async () => ({}),
    )
    expect(
      await chain.readBalances(
        [
          { token: TOKEN, holder: A as never },
          { token: TOKEN, holder: B as never },
        ],
        12n,
      ),
    ).toEqual([5n, 6n])
    expect(seen).toEqual([12n])
    expect(sleeps).toEqual([1_000])
  })
})

describe("viemChain ink.fun reads", () => {
  it("readInkfunLaunches and readCurveSold retry a transport error", async () => {
    const curve = "0x00000000000000000000000000000000000000c1"
    const token = "0x00000000000000000000000000000000000000d1"
    let calls = 0
    const ok = (result: unknown) => ({ status: "success", result })
    const client = {
      getBlockNumber: async () => 1n,
      getBlock: async () => {
        throw new Error("not used")
      },
      multicall: async (args: { contracts: { functionName: string }[] }) => {
        if (++calls % 2 === 1) throw socketError()
        return args.contracts[0]?.functionName === "tokensSold"
          ? [7n]
          : [ok(1n), ok(2n), ok(3n), ok(4n), ok(5n), ok(6n), ok("ipfs://x")]
      },
    } as unknown as Parameters<typeof viemChain>[0] & BlockReader
    const sleeps: number[] = []
    const chain = viemChain(client, {} as LogRouter, {
      logger: () => {},
      sleep: async (ms) => {
        sleeps.push(ms)
      },
    })
    const [launch] = await chain.readInkfunLaunches([{ token, curve }], 10n)
    expect(launch?.metadataURI).toBe("ipfs://x")
    expect(await chain.readCurveSold([curve], 10n)).toEqual([7n])
    expect(sleeps).toEqual([1_000, 1_000])
  })
})

describe("viemChain Tsunami reads", () => {
  it("readTsunamiCurves retries a transport error and reads curve() at the block", async () => {
    const curve = "0x00000000000000000000000000000000000000c1"
    let calls = 0
    const seen: unknown[] = []
    const client = {
      getBlockNumber: async () => 1n,
      getBlock: async () => {
        throw new Error("not used")
      },
      multicall: async (args: { blockNumber: bigint; contracts: { functionName: string }[] }) => {
        if (++calls % 2 === 1) throw socketError()
        seen.push([args.blockNumber, args.contracts.map((c) => c.functionName)])
        return [[1n, 2n, 3n, 4n]]
      },
    } as unknown as Parameters<typeof viemChain>[0] & BlockReader
    const sleeps: number[] = []
    const chain = viemChain(client, {} as LogRouter, {
      logger: () => {},
      sleep: async (ms) => {
        sleeps.push(ms)
      },
    })
    expect(await chain.readTsunamiCurves([curve], 10n)).toEqual([
      { realBase: 1n, realQuote: 2n, virtualBase: 3n, virtualQuote: 4n },
    ])
    expect(seen).toEqual([[10n, ["curve"]]])
    expect(sleeps).toEqual([1_000])
  })
})

describe("viemChain Hookit reads", () => {
  it("readMasterLaunchConfigs reads a launch from its factory in one multicall and retries a transport error", async () => {
    const factory = "0x145c3f3560c23fda93ea79f2efeb7f33d8a9ff3e"
    const seen: unknown[] = []
    let calls = 0
    const client = {
      getBlockNumber: async () => 1n,
      getBlock: async () => {
        throw new Error("not used")
      },
      multicall: async (args: {
        blockNumber: bigint
        allowFailure: boolean
        contracts: { address: string; functionName: string; args: unknown[] }[]
      }) => {
        if (++calls === 1) throw socketError()
        seen.push([
          args.blockNumber,
          args.allowFailure,
          args.contracts.map((c) => [c.address, c.functionName, c.args]),
        ])
        return [
          { status: "success", result: ["0xB0Ff8207EbB8Cc285fC53e4E3020592742636fa8"] },
          { status: "success", result: 5n },
          { status: "success", result: "0x0000000000000000000000000000000000000000" },
          { status: "success", result: 60 },
          { status: "success", result: 3000 },
        ]
      },
    } as unknown as Parameters<typeof viemChain>[0] & BlockReader
    const sleeps: number[] = []
    const chain = viemChain(client, {} as LogRouter, {
      logger: () => {},
      sleep: async (ms) => {
        sleeps.push(ms)
      },
    })
    expect(await chain.readMasterLaunchConfigs([{ factory, launchId: 21n }], 58_774_376n)).toEqual([
      {
        token: "0xb0ff8207ebb8cc285fc53e4e3020592742636fa8",
        bitmask: 5n,
        quote: "0x0000000000000000000000000000000000000000",
        tickSpacing: 60,
        fee: 3000,
      },
    ])
    expect(seen).toEqual([
      [
        58_774_376n,
        true,
        ["launches", "launchBitmasks", "launchQuote", "launchTickSpacing", "launchFeeFlag"].map(
          (fn) => [factory, fn, [21n]],
        ),
      ],
    ])
    expect(sleeps).toEqual([1_000])
  })

  it("readMetadataUris and readClassicLaunches read in one multicall and retry a transport error", async () => {
    const token = "0x00000000000000000000000000000000000000c1"
    const seen: unknown[] = []
    let calls = 0
    const classic = [
      "0xC332CDD032ACB24225EE273E3E27CFB297CD24A8",
      "0x8224c388250DA458f4A9710de40D1da6A0e980D6",
      "0x0000000000000000000000000000000000000000",
      0,
      0,
      10n,
      8n,
      3n,
      2n,
      5n,
      7n,
      9n,
      `0x${"AB".repeat(32)}`,
    ]
    const client = {
      getBlockNumber: async () => 1n,
      getBlock: async () => {
        throw new Error("not used")
      },
      multicall: async (args: {
        blockNumber: bigint
        allowFailure: boolean
        contracts: { functionName: string }[]
      }) => {
        if (++calls % 2 === 1) throw socketError()
        seen.push([args.blockNumber, args.contracts.map((c) => c.functionName)])
        return args.contracts[0]!.functionName === "launches"
          ? [classic]
          : [{ status: "success", result: "ipfs://x" }, { status: "failure" }]
      },
    } as unknown as Parameters<typeof viemChain>[0] & BlockReader
    const sleeps: number[] = []
    const chain = viemChain(client, {} as LogRouter, {
      logger: () => {},
      sleep: async (ms) => {
        sleeps.push(ms)
      },
    })
    expect(await chain.readMetadataUris([token, token], 10n)).toEqual(["ipfs://x", null])
    const [launch] = await chain.readClassicLaunches([1n], 11n)
    expect(launch).toMatchObject({
      token: "0xc332cdd032acb24225ee273e3e27cfb297cd24a8",
      totalSupply: 10n,
      tokensSold: 3n,
      graduationQuote: 9n,
      poolId: `0x${"ab".repeat(32)}`,
    })
    expect(seen).toEqual([
      [10n, ["metadataURI", "metadataURI"]],
      [11n, ["launches"]],
    ])
    expect(sleeps).toEqual([1_000, 1_000])
  })
})

describe("viemChain NFTX reads", () => {
  const COLLECTION = "0x00000000000000000000000000000000000000c1" as const
  const OWNER = "0x00000000000000000000000000000000000000A1"
  const ok = (result: unknown) => ({ status: "success", result })
  const failed = { status: "failure", error: new Error("execution reverted") }

  /** A chain over a client whose `multicall` and `call` are the given functions. */
  function nftxChain(client: { multicall?: unknown; call?: unknown }) {
    const sleeps: number[] = []
    const base = {
      getBlockNumber: async () => 1n,
      getBlock: async () => {
        throw new Error("not used")
      },
      ...client,
    } as unknown as Parameters<typeof viemChain>[0] & BlockReader
    const chain = viemChain(base, {} as LogRouter, {
      logger: () => {},
      sleep: async (ms) => {
        sleeps.push(ms)
      },
    })
    return { chain, sleeps }
  }

  it("getBlockSenders maps each transaction to its target, null for a creation", async () => {
    const TO = "0xAbCdEf0000000000000000000000000000000009"
    const { chain } = fullChain(
      async () => [],
      async () => ({
        hash: `0x${"AB".repeat(32)}`,
        timestamp: 7n,
        transactions: [
          { hash: `0x${"CD".repeat(32)}`, from: OWNER, to: TO },
          { hash: `0x${"EF".repeat(32)}`, from: OWNER, to: null },
        ],
      }),
    )
    const r = await chain.getBlockSenders(9n)
    expect([...(r?.targets ?? [])]).toEqual([
      [`0x${"cd".repeat(32)}`, TO.toLowerCase()],
      [`0x${"ef".repeat(32)}`, null],
    ])
  })

  it("readNftxListings makes two multicalls, listing and price then type, and a revert gives null", async () => {
    const seen: string[][] = []
    const { chain } = nftxChain({
      multicall: async (a: { contracts: { functionName: string }[] }) => {
        seen.push(a.contracts.map((c) => c.functionName))
        if (a.contracts[0]?.functionName === "listings")
          return [
            ok({ owner: OWNER, created: 100, duration: 3600, floorMultiple: 150 }),
            ok([true, 7n]),
            failed,
            failed,
          ]
        return [ok(1)]
      },
    })
    const out = await chain.readNftxListings(
      [
        { collection: COLLECTION, tokenId: 1n },
        { collection: COLLECTION, tokenId: 2n },
      ],
      10n,
    )
    expect(seen).toEqual([
      ["listings", "getListingPrice", "listings", "getListingPrice"],
      ["getListingType"],
    ])
    expect(out).toEqual([
      {
        owner: OWNER.toLowerCase(),
        created: 100,
        duration: 3600,
        floorMultiple: 150,
        priceTokens: 7n,
        type: "liquid",
      },
      null,
    ])
  })

  it("readNftxPoolCounts and readOwners make one multicall each", async () => {
    let calls = 0
    const { chain } = nftxChain({
      multicall: async (a: { contracts: { functionName: string }[] }) => {
        calls++
        return a.contracts[0]?.functionName === "owner" ? [ok(OWNER)] : [ok(10n), ok(3n)]
      },
    })
    expect(
      await chain.readNftxPoolCounts([{ collection: COLLECTION, createdBlock: 1n }], 10n),
    ).toEqual([7])
    expect(await chain.readOwners([COLLECTION], 10n)).toEqual([OWNER.toLowerCase()])
    expect(calls).toBe(2)
  })

  it("reads a collection's pool size from the Locker and Listings contract of its generation", async () => {
    const asked: { address: string; args?: readonly unknown[] }[] = []
    const { chain } = nftxChain({
      multicall: async (a: { contracts: { address: string; args?: readonly unknown[] }[] }) => {
        asked.push(...a.contracts)
        return [ok(10n), ok(3n)]
      },
    })
    await chain.readNftxPoolCounts([{ collection: COLLECTION, createdBlock: 61_721_832n }], 10n)
    await chain.readNftxPoolCounts([{ collection: COLLECTION, createdBlock: 60_000_000n }], 10n)
    expect(asked.map((c) => c.address)).toEqual([
      COLLECTION,
      NFTX_LISTINGS_2,
      COLLECTION,
      NFTX_LISTINGS,
    ])
    expect(asked[0]?.args).toEqual([NFTX_LOCKER_2])
    expect(asked[2]?.args).toEqual([NFTX_LOCKER])
  })

  it("reads a listing from the Listings contract that logged it", async () => {
    const asked: string[] = []
    const { chain } = nftxChain({
      multicall: async (a: { contracts: { address: string }[] }) => {
        asked.push(...a.contracts.map((c) => c.address))
        return [failed, failed]
      },
    })
    await chain.readNftxListings(
      [
        { collection: COLLECTION, tokenId: 1n, listings: NFTX_LISTINGS_2 },
        { collection: COLLECTION, tokenId: 2n },
      ],
      10n,
    )
    expect(asked).toEqual([NFTX_LISTINGS_2, NFTX_LISTINGS_2, NFTX_LISTINGS, NFTX_LISTINGS])
  })

  it("readNftxListings, readNftxPoolCounts and readOwners each retry a transport error", async () => {
    for (const read of [
      (c: ReturnType<typeof nftxChain>["chain"]) =>
        c.readNftxListings([{ collection: COLLECTION, tokenId: 1n }], 10n),
      (c: ReturnType<typeof nftxChain>["chain"]) =>
        c.readNftxPoolCounts([{ collection: COLLECTION, createdBlock: 1n }], 10n),
      (c: ReturnType<typeof nftxChain>["chain"]) => c.readOwners([COLLECTION], 10n),
    ]) {
      let calls = 0
      const { chain, sleeps } = nftxChain({
        multicall: async () => {
          if (++calls === 1) throw socketError()
          return [failed, failed]
        },
      })
      await read(chain)
      expect(calls).toBe(2)
      expect(sleeps).toEqual([1_000])
    }
  })

  describe("readAuctionCheckpoint", () => {
    const AUCTION = "0x00000000000000000000000000000000000000d1" as const
    const aggregate = parseAbi([
      "struct Result { bool success; bytes returnData; }",
      "function aggregate3(Result[] calls) payable returns (Result[] returnData)",
    ])
    const word = (n: bigint) => `0x${n.toString(16).padStart(64, "0")}` as const
    const answer = (graduated: boolean) =>
      encodeFunctionResult({
        abi: aggregate,
        functionName: "aggregate3",
        result: [
          { success: true, returnData: "0x" },
          { success: true, returnData: word(500n) },
          { success: true, returnData: word(40n) },
          { success: true, returnData: word(graduated ? 1n : 0n) },
          { success: true, returnData: word(3n << 96n) },
        ],
      })

    it("returns the checkpoint, reads at the given block and retries a transport error", async () => {
      let calls = 0
      const blocks: unknown[] = []
      const { chain, sleeps } = nftxChain({
        call: async (a: { blockNumber: bigint }) => {
          if (++calls === 1) throw socketError()
          blocks.push(a.blockNumber)
          return { data: answer(true) }
        },
      })
      expect(await chain.readAuctionCheckpoint(AUCTION, 12n)).toEqual({
        clearingPriceQ96: 3n << 96n,
        currencyRaised: 500n,
        totalCleared: 40n,
        graduated: true,
      })
      expect(blocks).toEqual([12n])
      expect(sleeps).toEqual([1_000])
    })

    it("returns null when the call is empty", async () => {
      const { chain } = nftxChain({ call: async () => ({ data: undefined }) })
      expect(await chain.readAuctionCheckpoint(AUCTION, 12n)).toBeNull()
    })

    it("runs checkpoint() before the four reads in one aggregate3 call", async () => {
      const sent: `0x${string}`[] = []
      const { chain } = nftxChain({
        call: async (a: { data: `0x${string}` }) => {
          sent.push(a.data)
          return { data: answer(true) }
        },
      })
      await chain.readAuctionCheckpoint(AUCTION, 12n)
      expect(sent).toHaveLength(1)
      const { args } = decodeFunctionData({
        abi: parseAbi([
          "struct Call3 { address target; bool allowFailure; bytes callData; }",
          "function aggregate3(Call3[] calls) payable returns ((bool success, bytes returnData)[])",
        ]),
        data: sent[0]!,
      })
      const calls = args[0]
      expect(calls.map((c) => c.target.toLowerCase())).toEqual(Array(5).fill(AUCTION))
      expect(calls.map((c) => c.callData)).toEqual(
        [
          "checkpoint()",
          "currencyRaised()",
          "totalCleared()",
          "isGraduated()",
          "clearingPrice()",
        ].map((sig) => toFunctionSelector(sig)),
      )
    })
  })
})
