import { readFileSync } from "node:fs"
import {
  ContractFunctionExecutionError,
  HttpRequestError,
  RpcRequestError,
  SocketClosedError,
  TimeoutError,
  WebSocketRequestError,
} from "viem"
import { describe, expect, it } from "vitest"
import {
  connectRpc,
  DEFAULT_WS_URLS,
  type GetLogsParams,
  isConnectionError,
  isSocketError,
  type LogFilter,
  LogRouter,
  type LogTransport,
  RANGE_DOUBLE_MS,
  RANGE_SEEDS,
  seedFor,
} from "../src/rpc"

function fakeClock() {
  const c = {
    t: 0,
    now: () => c.t,
    sleep: async (ms: number) => {
      c.t += ms
    },
  }
  return c
}

function transport(
  name: string,
  seed: number,
  fail: (from: bigint, to: bigint, call: number) => boolean = () => false,
  head = 10n ** 18n,
) {
  const calls: [bigint, bigint][] = []
  const t: LogTransport & { calls: [bigint, bigint][]; head: bigint; headCalls: number } = {
    name,
    seed,
    calls,
    head,
    headCalls: 0,
    getBlockNumber: async () => {
      t.headCalls++
      return t.head
    },
    getLogs: async ({ fromBlock, toBlock }) => {
      calls.push([fromBlock, toBlock])
      if (fail(fromBlock, toBlock, calls.length))
        throw new Error("Temporary internal error. Please retry")
      return []
    },
  }
  return t
}

const quiet = () => {}
const FAR = 10n ** 9n
const NO_FILTER: LogFilter = { topics: [] }

describe("seedFor", () => {
  it("uses the measured caps by hostname", () => {
    expect(seedFor("wss://ink.drpc.org")).toBe(100)
    expect(RANGE_SEEDS["rpc-ten.inkonchain.com"]).toBe(1_000)
    expect(seedFor("wss://ws-gel.inkonchain.com")).toBe(1_000)
    expect(seedFor("wss://example.com/rpc")).toBe(1_000)
  })
})

describe("default endpoints", () => {
  // New heads are subscribed to on the first WebSocket endpoint, so it must serve eth_subscribe.
  it("connects to these when none is configured", () => {
    expect(DEFAULT_WS_URLS).toEqual([
      "wss://rpc-ten.inkonchain.com",
      "wss://ink.drpc.org",
      "wss://ws-gel.inkonchain.com",
    ])
  })
})

describe("a response that is too large", () => {
  // Recorded from rpc-ten.inkonchain.com for a span with more than 20,000 swaps.
  const refusal = JSON.parse(
    readFileSync(new URL("./fixtures/rpc-ten-too-many-results.json", import.meta.url), "utf8"),
  )

  it("halves the range and keeps the filter's lists whole", async () => {
    const asked: { blocks: number; addresses: number }[] = []
    const fetchFn = (async (_: unknown, init: { body: string }) => {
      const { id, method, params } = JSON.parse(init.body)
      const answer = (body: object) => Response.json({ jsonrpc: "2.0", id, ...body })
      if (method === "eth_chainId") return answer({ result: "0xdef1" })
      if (method === "eth_blockNumber") return answer({ result: "0x100000" })
      const blocks = Number(params[0].toBlock) - Number(params[0].fromBlock) + 1
      asked.push({ blocks, addresses: params[0].address.length })
      return answer(blocks > 500 ? { error: refusal.error } : { result: [] })
    }) as unknown as typeof fetch
    const { router } = await connectRpc(["https://rpc-ten.inkonchain.com"], quiet, {
      fetchFn,
      rank: false,
    })
    const filter: LogFilter = {
      address: [`0x${"a".repeat(40)}`, `0x${"b".repeat(40)}`],
      topics: [[`0x${"1".repeat(64)}`]],
    }
    const { toBlock } = await router.getLogs(1n, 10_000n, filter)
    expect(toBlock).toBe(500n)
    expect(asked).toEqual([
      { blocks: 1_000, addresses: 2 },
      { blocks: 500, addresses: 2 },
    ])
    expect(router.ranges()[0]).toMatchObject({ range: 500, healthy: true })
  })
})

describe("LogRouter", () => {
  it("passes the filter through unchanged", async () => {
    const seen: GetLogsParams[] = []
    const t = transport("t", 1_000)
    t.getLogs = async (p) => {
      seen.push(p)
      return []
    }
    const filter: LogFilter = {
      address: [
        "0x00005ea00ac477b1030ce78506496e8c2de24bf5",
        "0x0000000000000000000000000000000000000001",
      ],
      topics: [["0xaa", "0xbb"], null, `0x${"0".repeat(64)}`],
    }
    await new LogRouter([t], fakeClock(), quiet).getLogs(5n, 10n, filter)
    expect(seen).toEqual([{ fromBlock: 5n, toBlock: 10n, ...filter }])
    expect(seen[0]!.topics).toBe(filter.topics)
  })

  it("routes to the healthy transport with the largest range", async () => {
    const drpc = transport("drpc", 100)
    const qn = transport("qn", 10_000)
    const router = new LogRouter([drpc, qn], fakeClock(), quiet)
    expect(await router.getLogs(1n, 50_000n, NO_FILTER)).toEqual({ logs: [], toBlock: 10_000n })
    expect(qn.calls).toEqual([[1n, 10_000n]])
    expect(drpc.calls).toEqual([])
  })

  it("halves on any error, whatever the message, and retries from the same block", async () => {
    const drpc = transport("drpc", 100)
    const qn = transport("qn", 10_000, (from, to) => to - from + 1n > 2_500n)
    const router = new LogRouter([drpc, qn], fakeClock(), quiet)
    expect((await router.getLogs(1n, FAR, NO_FILTER)).toBlock).toBe(2_500n)
    expect(qn.calls).toEqual([
      [1n, 10_000n],
      [1n, 5_000n],
      [1n, 2_500n],
    ])
    expect(router.ranges()).toEqual([
      { name: "drpc", range: 100, healthy: true },
      { name: "qn", range: 2_500, healthy: true },
    ])
  })

  describe("a failure at the transport's own tip", () => {
    const BEYOND = () =>
      new RpcRequestError({
        body: {},
        url: "x",
        error: { code: -32602, message: "block range extends beyond current head block" },
      })
    const record = () => {
      const lines: [string, string][] = []
      return { lines, logger: (level: string, msg: string) => lines.push([level, msg]) }
    }

    it("neither halves nor warns, and the next call fetches the blocks", async () => {
      const { lines, logger } = record()
      let tipServed = false
      const gel = transport("gel", 1_000, () => false, 59_626_729n)
      gel.getLogs = async ({ fromBlock, toBlock }) => {
        gel.calls.push([fromBlock, toBlock])
        if (!tipServed) throw BEYOND()
        return []
      }
      const clock = fakeClock()
      const sleep = clock.sleep
      clock.sleep = async (ms) => {
        await sleep(ms)
        tipServed = true
      }
      const router = new LogRouter([gel], clock, logger)
      const r = await router.getLogs(59_626_727n, FAR, NO_FILTER)
      expect(r.toBlock).toBe(59_626_729n)
      expect(gel.calls).toEqual([
        [59_626_727n, 59_626_729n],
        [59_626_727n, 59_626_729n],
      ])
      expect(router.ranges()[0]!.range).toBe(1_000)
      expect(lines.filter(([l]) => l === "warn" || l === "error")).toEqual([])
    })

    it("still halves and warns when the failing span is well below the head", async () => {
      const { lines, logger } = record()
      const gel = transport("gel", 1_000, (_f, _t, call) => call === 1, 10_000n)
      gel.getLogs = async ({ fromBlock, toBlock }) => {
        gel.calls.push([fromBlock, toBlock])
        if (gel.calls.length === 1) throw BEYOND()
        return []
      }
      const router = new LogRouter([gel], fakeClock(), logger)
      await router.getLogs(100n, FAR, NO_FILTER)
      expect(router.ranges()[0]!.range).toBe(500)
      expect(lines).toContainEqual(["warn", "getLogs failed"])
    })

    it("treats a refusal as at the tip when the span starts exactly 5 blocks below the head", async () => {
      const { lines, logger } = record()
      const gel = transport("gel", 1_000, () => false, 59_626_729n)
      gel.getLogs = async ({ fromBlock, toBlock }) => {
        gel.calls.push([fromBlock, toBlock])
        throw BEYOND()
      }
      const ok = transport("ok", 1_000, () => false, 59_626_729n)
      const router = new LogRouter([gel, ok], fakeClock(), logger)
      await router.getLogs(59_626_724n, FAR, NO_FILTER)
      expect(router.ranges()[0]!.range).toBe(1_000)
      expect(lines.filter(([l]) => l === "warn" || l === "error")).toEqual([])
    })

    it("treats a refusal as at the tip for a 20-block span that ends at the head", async () => {
      const { lines, logger } = record()
      const gel = transport("gel", 1_000, () => false, 59_626_729n)
      gel.getLogs = async ({ fromBlock, toBlock }) => {
        gel.calls.push([fromBlock, toBlock])
        throw BEYOND()
      }
      const ok = transport("ok", 1_000, () => false, 59_626_729n)
      const router = new LogRouter([gel, ok], fakeClock(), logger)
      await router.getLogs(59_626_710n, FAR, NO_FILTER)
      expect(gel.calls).toEqual([[59_626_710n, 59_626_729n]])
      expect(router.ranges()[0]!.range).toBe(1_000)
      expect(lines.filter(([l]) => l === "warn" || l === "error")).toEqual([])
    })

    it("still halves a refusal on a span that starts 40 blocks below the head", async () => {
      const { lines, logger } = record()
      const gel = transport("gel", 1_000, () => false, 59_626_729n)
      gel.getLogs = async ({ fromBlock, toBlock }) => {
        gel.calls.push([fromBlock, toBlock])
        if (gel.calls.length === 1) throw BEYOND()
        return []
      }
      const router = new LogRouter([gel], fakeClock(), logger)
      await router.getLogs(59_626_689n, FAR, NO_FILTER)
      expect(router.ranges()[0]!.range).toBe(500)
      expect(lines).toContainEqual(["warn", "getLogs failed"])
    })

    it("still halves a large span that ends at the head", async () => {
      const gel = transport("gel", 1_000, (_f, _t, call) => call === 1, 5_000n)
      const router = new LogRouter([gel], fakeClock(), quiet)
      await router.getLogs(1n, FAR, NO_FILTER)
      expect(router.ranges()[0]!.range).toBe(500)
    })

    it("treats an HTTP 500 at the tip as not there yet, and never as a repeated failure", async () => {
      const { lines, logger } = record()
      const drpc = transport("drpc", 100, () => false, 59_300_000n)
      drpc.getLogs = async ({ fromBlock, toBlock }) => {
        drpc.calls.push([fromBlock, toBlock])
        throw new HttpRequestError({ url: "x", status: 500 })
      }
      const ok = transport("ok", 50, () => false, 59_300_000n)
      const router = new LogRouter([drpc, ok], fakeClock(), logger)
      for (let i = 0; i < 8; i++) await router.getLogs(59_299_998n, FAR, NO_FILTER)
      expect(drpc.calls.length).toBe(8)
      expect(router.ranges()[0]).toEqual({ name: "drpc", range: 100, healthy: true })
      expect(lines.filter(([l]) => l === "warn" || l === "error")).toEqual([])
    })

    it("still halves and warns on an HTTP 500 below the tip", async () => {
      const { lines, logger } = record()
      const drpc = transport("drpc", 100, () => false, 59_300_000n)
      drpc.getLogs = async ({ fromBlock, toBlock }) => {
        drpc.calls.push([fromBlock, toBlock])
        if (drpc.calls.length === 1) throw new HttpRequestError({ url: "x", status: 500 })
        return []
      }
      const router = new LogRouter([drpc], fakeClock(), logger)
      await router.getLogs(59_000_000n, FAR, NO_FILTER)
      expect(router.ranges()[0]!.range).toBe(50)
      expect(lines).toContainEqual(["warn", "getLogs failed"])
    })

    it("still treats a 429 at the tip as a rate limit", async () => {
      const { lines, logger } = record()
      const drpc = transport("drpc", 1_000, () => false, 100n)
      drpc.getLogs = async () => {
        throw new HttpRequestError({ url: "x", status: 429 })
      }
      const router = new LogRouter(
        [drpc, transport("ok", 1_000, () => false, 100n)],
        fakeClock(),
        logger,
      )
      await router.getLogs(99n, FAR, NO_FILTER)
      expect(router.ranges()[0]!.range).toBe(500)
      expect(lines).toContainEqual(["warn", "getLogs failed"])
    })

    it("does not stall when another transport can serve the range", async () => {
      const { lines, logger } = record()
      const clock = fakeClock()
      const gel = transport("gel", 1_000, () => false, 200n)
      gel.getLogs = async () => {
        throw BEYOND()
      }
      const qn = transport("qn", 100, () => false, 200n)
      const router = new LogRouter([gel, qn], clock, logger)
      for (let i = 0; i < 30; i++)
        expect((await router.getLogs(198n, FAR, NO_FILTER)).toBlock).toBe(200n)
      expect(clock.t).toBe(0)
      expect(router.ranges()[0]).toEqual({ name: "gel", range: 1_000, healthy: true })
      expect(lines.filter(([l]) => l === "warn" || l === "error")).toEqual([])
    })
  })

  it("doubles a cut range after 20 consecutive successes, never past its starting range", async () => {
    const gel = transport("gel", 1_000, (_f, _t, call) => call === 1)
    const router = new LogRouter([gel], fakeClock(), quiet)
    await router.getLogs(1n, FAR, NO_FILTER)
    expect(router.ranges()[0]!.range).toBe(500)
    for (let i = 0; i < 19; i++) await router.getLogs(1n, FAR, NO_FILTER)
    expect(router.ranges()[0]!.range).toBe(1_000)
    for (let i = 0; i < 20; i++) await router.getLogs(1n, FAR, NO_FILTER)
    expect(router.ranges()[0]!.range).toBe(1_000)
  })

  it("a transport halved below another is picked again once RANGE_DOUBLE_MS has passed, and is doubled back to its starting range over successive intervals", async () => {
    const clock = fakeClock()
    let limit = 62n
    const a = transport("a", 1_000, (f, t) => t - f + 1n > limit)
    const b = transport("b", 100)
    const router = new LogRouter([a, b], clock, quiet)
    expect((await router.getLogs(1n, FAR, NO_FILTER)).toBlock).toBe(100n)
    expect(router.ranges()[0]!.range).toBe(62)
    limit = FAR
    const sizes: bigint[] = []
    const ranges: number[] = []
    for (let i = 0; i < 5; i++) {
      clock.t += RANGE_DOUBLE_MS
      const before = a.calls.length
      await router.getLogs(1n, FAR, NO_FILTER)
      const call = a.calls[before]
      sizes.push(call ? call[1] - call[0] + 1n : 0n)
      ranges.push(router.ranges()[0]!.range)
    }
    expect(sizes).toEqual([124n, 248n, 496n, 992n, 1_000n])
    expect(ranges).toEqual([124, 248, 496, 992, 1_000])
  })

  it("a transport that keeps failing keeps being cut: the next doubling never takes it above its starting range and does not lift its suspension", async () => {
    const clock = fakeClock()
    const a = transport("a", 1_000, () => true)
    const b = transport("b", 10)
    const router = new LogRouter([a, b], clock, quiet)
    await router.getLogs(1n, FAR, NO_FILTER)
    expect(router.ranges()[0]).toEqual({ name: "a", range: 31, healthy: false })
    clock.t = 59_999
    await router.getLogs(1n, FAR, NO_FILTER)
    expect(a.calls.length).toBe(5)
    clock.t = 60_000
    await router.getLogs(1n, FAR, NO_FILTER)
    expect(a.calls.length).toBe(7)
    expect(router.ranges()[0]!.range).toBe(7)
    // Each interval doubles the cut range and the next failure cuts it again.
    for (let i = 1; i <= 3; i++) {
      clock.t += RANGE_DOUBLE_MS
      const cut = router.ranges()[0]!.range
      const before = a.calls.length
      await router.getLogs(1n, FAR, NO_FILTER)
      const sizes = a.calls.slice(before).map(([f, t]) => Number(t - f + 1n))
      expect(Math.max(...sizes)).toBeLessThanOrEqual(1_000)
      expect(sizes[0]).toBe(cut * 2)
      expect(router.ranges()[0]!.range).toBeLessThanOrEqual(1_000)
    }
  })

  it("a suspended transport has its range doubled but stays suspended until its suspension ends", async () => {
    const clock = fakeClock()
    let down = false
    const a = transport("a", 1_000, (f, t) => {
      if (down) throw new SocketClosedError({ url: "wss://x" })
      return t - f + 1n > 500n
    })
    const b = transport("b", 10)
    const router = new LogRouter([a, b], clock, quiet)
    await router.getLogs(1n, FAR, NO_FILTER) // a is cut to 500
    expect(router.ranges()[0]!.range).toBe(500)
    down = true
    clock.t = RANGE_DOUBLE_MS - 1
    await router.getLogs(1n, FAR, NO_FILTER) // a drops its connection and is suspended for 60 s
    expect(router.ranges()[0]).toEqual({ name: "a", range: 500, healthy: false })
    const calls = a.calls.length
    clock.t = RANGE_DOUBLE_MS + 1_000
    await router.getLogs(1n, FAR, NO_FILTER)
    expect(a.calls.length).toBe(calls)
    expect(router.ranges()[0]).toEqual({ name: "a", range: 1_000, healthy: false })
  })

  it("logs a connection error as a suspension with its duration", async () => {
    const logs: [string, string, Record<string, unknown> | undefined][] = []
    const a = transport("a", 1_000, () => {
      throw new SocketClosedError({ url: "wss://x" })
    })
    const router = new LogRouter([a, transport("b", 10)], fakeClock(), (level, msg, fields) =>
      logs.push([level, msg, fields]),
    )
    await router.getLogs(1n, FAR, NO_FILTER)
    expect(logs).toContainEqual([
      "warn",
      "RPC connection error; transport suspended",
      expect.objectContaining({ transport: "a", suspendedMs: 60_000 }),
    ])
  })

  it("less than RANGE_DOUBLE_MS after a cut the range stays where it is", async () => {
    const clock = fakeClock()
    const a = transport("a", 1_000, (_f, _t, call) => call === 1)
    const b = transport("b", 100)
    const router = new LogRouter([a, b], clock, quiet)
    await router.getLogs(1n, FAR, NO_FILTER)
    expect(router.ranges()[0]!.range).toBe(500)
    clock.t += RANGE_DOUBLE_MS - 1
    for (let i = 0; i < 3; i++) await router.getLogs(1n, FAR, NO_FILTER)
    expect(router.ranges()[0]!.range).toBe(500)
    clock.t += 1
    await router.getLogs(1n, FAR, NO_FILTER)
    expect(router.ranges()[0]!.range).toBe(1_000)
  })

  it("suspends a transport for 60 s after it fails at range 1", async () => {
    const clock = fakeClock()
    const a = transport("a", 1, (_f, _t, call) => call === 1)
    const b = transport("b", 1)
    const router = new LogRouter([a, b], clock, quiet)
    await router.getLogs(1n, 5n, NO_FILTER)
    expect([a.calls.length, b.calls.length]).toEqual([1, 1])
    await router.getLogs(1n, 5n, NO_FILTER)
    expect([a.calls.length, b.calls.length]).toEqual([1, 2])
    clock.t += 60_000
    await router.getLogs(1n, 5n, NO_FILTER)
    expect(a.calls.length).toBe(2)
  })

  it("suspends a transport after 5 consecutive failures", async () => {
    const a = transport("a", 10_000, () => true)
    const b = transport("b", 100)
    const router = new LogRouter([a, b], fakeClock(), quiet)
    expect((await router.getLogs(1n, FAR, NO_FILTER)).toBlock).toBe(100n)
    expect(a.calls.map(([f, t]) => t - f + 1n)).toEqual([10_000n, 5_000n, 2_500n, 1_250n, 625n])
    expect(router.ranges()[0]).toMatchObject({ healthy: false })
  })

  it("backs off when every transport is suspended, then retries the same span", async () => {
    const clock = fakeClock()
    const a = transport("a", 1, (_f, _t, call) => call === 1)
    const router = new LogRouter([a], clock, quiet)
    expect((await router.getLogs(7n, 9n, NO_FILTER)).toBlock).toBe(7n)
    expect(clock.t).toBe(61_000) // 1 + 2 + 4 + 8 + 16 + 30 seconds of backoff
    expect(a.calls).toEqual([
      [7n, 7n],
      [7n, 7n],
    ])
  })

  it("clamps the span to the transport's own head and returns the clamped toBlock", async () => {
    const qn = transport("qn", 10_000, () => false, 5_000n)
    const router = new LogRouter([qn], fakeClock(), quiet)
    expect(await router.getLogs(1n, FAR, NO_FILTER)).toEqual({ logs: [], toBlock: 5_000n })
    expect(qn.calls).toEqual([[1n, 5_000n]])
  })

  it("skips a transport whose head is below the start block", async () => {
    const behind = transport("behind", 10_000, () => false, 10n)
    const ok = transport("ok", 100)
    const router = new LogRouter([behind, ok], fakeClock(), quiet)
    expect(await router.getLogs(50n, 1_000n, NO_FILTER)).toEqual({ logs: [], toBlock: 149n })
    expect(behind.calls).toEqual([])
    expect(ok.calls).toEqual([[50n, 149n]])
  })

  it("waits for a lagging transport to catch up instead of returning without progress", async () => {
    const clock = fakeClock()
    const gel = transport("gel", 1_000, () => false, 10n)
    const sleep = clock.sleep
    clock.sleep = async (ms) => {
      await sleep(ms)
      gel.head = 20n
    }
    const router = new LogRouter([gel], clock, quiet)
    expect(await router.getLogs(11n, FAR, NO_FILTER)).toEqual({ logs: [], toBlock: 20n })
    expect(clock.t).toBe(1_000)
  })

  it("caches a transport's head for one second", async () => {
    const clock = fakeClock()
    const qn = transport("qn", 10_000)
    const router = new LogRouter([qn], clock, quiet)
    await router.getLogs(1n, 10n, NO_FILTER)
    await router.getLogs(11n, 20n, NO_FILTER)
    expect(qn.headCalls).toBe(1)
    clock.t += 1_000
    await router.getLogs(21n, 30n, NO_FILTER)
    expect(qn.headCalls).toBe(2)
  })
})

describe("socket errors", () => {
  const pingError = () =>
    new WebSocketRequestError({
      url: "wss://ws-gel.inkonchain.com/",
      cause: new SocketClosedError({ url: "wss://ws-gel.inkonchain.com/" }),
    })

  it("classifies socket-level errors only", () => {
    expect(isSocketError(pingError())).toBe(true)
    expect(isSocketError(new SocketClosedError({ url: "wss://x" }))).toBe(true)
    expect(isSocketError({ type: "error", defaultPrevented: false })).toBe(true)
    expect(isSocketError(new Error("Temporary internal error. Please retry"))).toBe(false)
    expect(isSocketError(new Error("WebSocket request failed"))).toBe(false)
  })

  it("does not treat other viem errors as socket errors, but follows causes", () => {
    const rpc = new RpcRequestError({
      body: {},
      error: { code: -32000, message: "execution reverted" },
      url: "wss://x",
    })
    const timeout = new TimeoutError({ body: {}, url: "wss://x" })
    const exec = (cause: Error) =>
      new ContractFunctionExecutionError(cause as never, { abi: [], functionName: "f" })
    expect(isSocketError(rpc)).toBe(false)
    expect(isSocketError(timeout)).toBe(false)
    expect(isSocketError(exec(rpc))).toBe(false)
    expect(isSocketError(exec(pingError()))).toBe(true)
    expect(isSocketError(exec(new SocketClosedError({ url: "wss://x" })))).toBe(true)
  })

  it("logs a socket error, suspends that transport at once and leaves the others alone", async () => {
    const logged: [string, string, Record<string, unknown> | undefined][] = []
    const gel = transport("ws-gel.inkonchain.com", 10_000)
    gel.getLogs = async () => {
      throw pingError()
    }
    const qn = transport("qn", 1_000)
    const router = new LogRouter([gel, qn], fakeClock(), (l, m, f) => logged.push([l, m, f]))
    expect(await router.getLogs(1n, FAR, NO_FILTER)).toEqual({ logs: [], toBlock: 1_000n })
    expect(router.ranges()).toEqual([
      { name: "ws-gel.inkonchain.com", range: 10_000, healthy: false },
      { name: "qn", range: 1_000, healthy: true },
    ])
    expect(logged).toHaveLength(1)
    expect(logged[0]![0]).toBe("warn")
    expect(logged[0]![2]).toMatchObject({ transport: "ws-gel.inkonchain.com" })
    expect(String(logged[0]![2]!.error)).toMatch(/WebSocketRequestError/)
  })

  it("suspends a transport whose block-number read fails on the socket", async () => {
    const gel = transport("gel", 10_000)
    gel.getBlockNumber = async () => {
      throw pingError()
    }
    const qn = transport("qn", 1_000)
    const router = new LogRouter([gel, qn], fakeClock(), quiet)
    await router.getLogs(1n, 10n, NO_FILTER)
    expect(router.ranges()[0]!.healthy).toBe(false)
    expect(router.ranges()[1]!.healthy).toBe(true)
  })

  it("keeps waiting, without throwing, while every transport is suspended", async () => {
    const clock = fakeClock()
    const gel = transport("gel", 1_000)
    let broken = true
    const getLogs = gel.getLogs
    gel.getLogs = async (p) => {
      if (broken) throw pingError()
      return getLogs(p)
    }
    const sleep = clock.sleep
    clock.sleep = async (ms) => {
      await sleep(ms)
      if (clock.t >= 60_000) broken = false
    }
    const router = new LogRouter([gel], clock, quiet)
    expect(await router.getLogs(1n, 10n, NO_FILTER)).toEqual({ logs: [], toBlock: 10n })
  })

  it("still halves the range on other errors", async () => {
    const t = transport("t", 1_000, (_f, _t, call) => call === 1)
    const router = new LogRouter([t], fakeClock(), quiet)
    await router.getLogs(1n, 10_000n, NO_FILTER)
    expect(t.calls[1]).toEqual([1n, 500n])
    expect(router.ranges()[0]!.healthy).toBe(true)
  })
})

describe("repeated failures", () => {
  it("logs an error when a transport has failed 5 times in a row, and not before", async () => {
    const logged: [string, string, Record<string, unknown> | undefined][] = []
    const t = transport("qn", 10_000, (_f, _t, call) => call <= 5)
    const router = new LogRouter([t], fakeClock(), (l, m, f) => logged.push([l, m, f]))
    await router.getLogs(1n, 10n, NO_FILTER)
    expect(logged.filter(([l]) => l === "warn")).toHaveLength(5)
    const errors = logged.filter(([l]) => l === "error")
    expect(errors).toHaveLength(1)
    expect(errors[0]![2]).toMatchObject({ transport: "qn", failures: 5 })
    expect(logged.indexOf(errors[0]!)).toBeGreaterThanOrEqual(5)
  })
})

describe("http failures", () => {
  const fetchFailure = () =>
    new HttpRequestError({
      url: "https://rpc-ten.inkonchain.com/",
      cause: new TypeError("fetch failed"),
    })
  const status = (n: number) =>
    new HttpRequestError({ url: "https://rpc-ten.inkonchain.com/", status: n })

  it("classifies fetch-level failures, also through causes, apart from HTTP status errors", () => {
    expect(isConnectionError(fetchFailure())).toBe(true)
    expect(isConnectionError(new Error("wrapped", { cause: fetchFailure() }))).toBe(true)
    expect(isConnectionError(status(503))).toBe(false)
    expect(isConnectionError(status(429))).toBe(false)
    expect(isConnectionError(new Error("boom"))).toBe(false)
  })

  it("suspends at once without halving the range on a fetch-level failure", async () => {
    const qn = transport("qn", 10_000)
    qn.getLogs = async () => {
      throw fetchFailure()
    }
    const ok = transport("ok", 1_000)
    const router = new LogRouter([qn, ok], fakeClock(), quiet)
    await router.getLogs(1n, FAR, NO_FILTER)
    expect(router.ranges()[0]).toEqual({ name: "qn", range: 10_000, healthy: false })
    expect(router.ranges()[1]!.healthy).toBe(true)
  })

  it("halves the range on an HTTP status error and suspends only after the usual count", async () => {
    const qn = transport("qn", 10_000)
    qn.getLogs = async () => {
      throw status(503)
    }
    const ok = transport("ok", 1_000)
    const router = new LogRouter([qn, ok], fakeClock(), quiet)
    await router.getLogs(1n, FAR, NO_FILTER)
    expect(router.ranges()[0]).toEqual({ name: "qn", range: 625, healthy: true })
  })

  it("keeps logging the repeated-failure error at range 1, where every failure suspends", async () => {
    const logged: [string, string, Record<string, unknown> | undefined][] = []
    const t = transport("qn", 1, (_f, _t, call) => call <= 6)
    const router = new LogRouter([t], fakeClock(), (l, m, f) => logged.push([l, m, f]))
    await router.getLogs(1n, 10n, NO_FILTER)
    const errors = logged.filter(([l]) => l === "error")
    expect(errors.map(([, , f]) => f!.failures)).toEqual([5, 6])
  })
})

describe("LogRouter.heads", () => {
  it("reads every transport's own head", async () => {
    const a = transport("a", 1_000, undefined, 40n)
    const b = transport("b", 1_000, undefined, 90n)
    const router = new LogRouter([a, b], fakeClock(), quiet)
    expect(await router.heads(0n)).toEqual([
      { name: "a", head: 40n },
      { name: "b", head: 90n },
    ])
  })

  it("skips a transport whose read fails", async () => {
    const a = transport("a", 1_000, undefined, 40n)
    const b = transport("b", 1_000, undefined, 90n)
    a.getBlockNumber = async () => {
      throw new Error("boom")
    }
    const router = new LogRouter([a, b], fakeClock(), quiet)
    expect(await router.heads(0n)).toEqual([{ name: "b", head: 90n }])
  })

  it("skips a suspended transport without reading it", async () => {
    const a = transport("a", 10_000, undefined, 40n)
    const b = transport("b", 1_000, undefined, 90n)
    a.getLogs = async () => {
      throw new HttpRequestError({ url: "https://a.example" })
    }
    const clock = fakeClock()
    const router = new LogRouter([a, b], clock, quiet)
    await router.getLogs(1n, 10n, NO_FILTER)
    const reads = a.headCalls

    expect(await router.heads(0n)).toEqual([{ name: "b", head: 90n }])
    expect(a.headCalls).toBe(reads)
  })

  it("is empty when no transport answers", async () => {
    const a = transport("a", 1_000)
    a.getBlockNumber = async () => {
      throw new Error("boom")
    }
    const router = new LogRouter([a], fakeClock(), quiet)
    expect(await router.heads(0n)).toEqual([])
  })

  it("shares the one-second head cache with getLogs", async () => {
    const a = transport("a", 1_000, undefined, 40n)
    const clock = fakeClock()
    const router = new LogRouter([a], clock, quiet)
    await router.getLogs(1n, 10n, NO_FILTER)
    await router.heads(0n)
    expect(a.headCalls).toBe(1)

    clock.t += 1_000
    await router.heads(0n)
    expect(a.headCalls).toBe(2)
  })

  it("refreshes a cached head that is below `from`", async () => {
    const a = transport("a", 1_000, undefined, 40n)
    const router = new LogRouter([a], fakeClock(), quiet)
    await router.heads(0n)
    a.head = 60n
    expect(await router.heads(50n)).toEqual([{ name: "a", head: 60n }])
  })
})

describe("LogRouter with long topic lists", () => {
  const SWAP = `0x${"5a".repeat(32)}` as const
  const ids = (n: number) =>
    Array.from({ length: n }, (_, i) => `0x${i.toString(16).padStart(64, "0")}` as const)

  /** A transport that refuses a request with more than `max` topics at one position, and answers one log per topic. */
  function limited(max: number, message: string, seed = 1_000) {
    const sizes: number[] = []
    const t = transport("t", seed)
    t.getLogs = async ({ fromBlock, topics }) => {
      const list = (topics[1] ?? []) as string[]
      sizes.push(list.length)
      if (list.length > max) throw new Error(message)
      return list.map((id, i) => ({
        address: "0x0000000000000000000000000000000000000001",
        topics: [SWAP, id],
        data: "0x",
        blockNumber: fromBlock,
        blockHash: `0x${"11".repeat(32)}`,
        transactionHash: `0x${"22".repeat(32)}`,
        logIndex: i,
      })) as never
    }
    return { t, sizes }
  }

  it("splits a list of 1,000 topics so no request carries more than 100, and returns every log", async () => {
    const { t, sizes } = limited(100, "exceed max topics")
    const router = new LogRouter([t], fakeClock(), quiet)
    const { logs } = await router.getLogs(5n, 5n, { topics: [SWAP, ids(1_000)] })
    expect(logs).toHaveLength(1_000)
    expect(new Set(logs.map((l) => l.topics[1])).size).toBe(1_000)
    expect(Math.max(...sizes)).toBeLessThanOrEqual(100)
  })

  it("falls back to smaller chunks when the provider refuses a size, recognised by its message", async () => {
    const { t, sizes } = limited(10, "query exceeds max topics")
    const router = new LogRouter([t], fakeClock(), quiet)
    const { logs } = await router.getLogs(5n, 5n, { topics: [SWAP, ids(300)] })
    expect(logs).toHaveLength(300)
    expect(sizes.at(-1)).toBeLessThanOrEqual(10)
    // A size refusal says nothing about the block range, so the range is left alone.
    expect(router.ranges()[0]!.range).toBe(1_000)
  })

  it("when a later chunk is served less far, earlier chunks are cut to the same last block", async () => {
    const t = transport("t", 100)
    t.getLogs = async ({ fromBlock, toBlock, topics }) => {
      const list = topics[1] as string[]
      const second = list.includes(ids(60)[55]!)
      if (second && toBlock - fromBlock + 1n > 50n)
        throw new Error("Temporary internal error. Please retry")
      const blocks = second ? [1n] : [1n, 80n]
      return blocks.map((b, i) => ({
        address: "0x0000000000000000000000000000000000000001",
        topics: [SWAP, list[0]],
        data: "0x",
        blockNumber: b,
        blockHash: `0x${"11".repeat(32)}`,
        transactionHash: `0x${"22".repeat(32)}`,
        logIndex: i,
      })) as never
    }
    const router = new LogRouter([t], fakeClock(), quiet)
    const r = await router.getLogs(1n, 100n, { topics: [SWAP, ids(60)] })
    expect(r.toBlock).toBe(50n)
    expect(r.logs.map((l) => l.blockNumber)).toEqual([1n, 1n])
  })

  it("falls back when the refusal says nothing about size, once the range cannot shrink further", async () => {
    const { t } = limited(10, "Temporary internal error. Please retry", 4)
    const router = new LogRouter([t], fakeClock(), quiet)
    const { logs } = await router.getLogs(5n, 5n, { topics: [SWAP, ids(300)] })
    expect(logs).toHaveLength(300)
  })

  it("splits an address list the same way", async () => {
    const seen: number[] = []
    const t = transport("t", 1_000)
    t.getLogs = async ({ address }) => {
      seen.push(Array.isArray(address) ? address.length : 1)
      return []
    }
    const addresses = ids(250).map((i) => `0x${i.slice(26)}` as `0x${string}`)
    await new LogRouter([t], fakeClock(), quiet).getLogs(1n, 2n, { address: addresses, topics: [] })
    expect(Math.max(...seen)).toBeLessThanOrEqual(100)
    expect(seen.reduce((a, b) => a + b, 0)).toBe(250)
  })

  it("a rate-limit answer slows down but does not shorten the lists", async () => {
    const t = transport("t", 1_000, (_f, _t, call) => call === 1)
    t.getLogs = async ({ fromBlock, toBlock }) => {
      t.calls.push([fromBlock, toBlock])
      if (t.calls.length === 1)
        throw new RpcRequestError({
          body: {},
          error: { code: -32005, message: "filter limit exceeded" },
          url: "http://x",
        })
      return []
    }
    const warnings: string[] = []
    const router = new LogRouter(
      [t],
      fakeClock(),
      (level, msg) => void (level === "warn" && warnings.push(msg)),
    )
    await router.getLogs(5n, 5n, { topics: [SWAP, ids(40)] })
    expect(warnings).not.toContain("getLogs refused a long filter list; sending shorter ones")
  })

  it("sends a repeated entry once, so a log is returned once", async () => {
    const { t } = limited(100, "exceed max topics")
    const router = new LogRouter([t], fakeClock(), quiet)
    const list = [...ids(60), ...ids(60)]
    const { logs } = await router.getLogs(5n, 5n, { topics: [SWAP, list] })
    expect(logs).toHaveLength(60)
  })

  it("a size refusal at the tip is not mistaken for a node that has not reached the block", async () => {
    const { t } = limited(10, "exceed max topics")
    t.head = 8n
    const router = new LogRouter([t], fakeClock(), quiet)
    const { logs } = await router.getLogs(5n, 8n, { topics: [SWAP, ids(100)] })
    expect(logs).toHaveLength(100)
  })

  it("a refusal at the tip that never clears and names nothing is eventually treated as a failure", async () => {
    const { t } = limited(10, "Temporary internal error. Please retry", 4)
    t.head = 8n
    const router = new LogRouter([t], fakeClock(), quiet)
    const { logs } = await router.getLogs(5n, 8n, { topics: [SWAP, ids(100)] })
    expect(logs).toHaveLength(100)
  })

  it("a limit found by guessing at the smallest range stays down", async () => {
    const { t, sizes } = limited(10, "Temporary internal error. Please retry", 4)
    const router = new LogRouter([t], fakeClock(), quiet)
    await router.getLogs(5n, 5n, { topics: [SWAP, ids(100)] })
    sizes.length = 0
    await router.getLogs(5n, 5n, { topics: [SWAP, ids(100)] })
    const settled = Math.max(...sizes)
    sizes.length = 0
    for (let i = 0; i < 60; i++) await router.getLogs(5n, 5n, { topics: [SWAP, ids(100)] })
    expect(Math.max(...sizes)).toBeLessThanOrEqual(settled)
  })
})

describe("repeated failures on one transport", () => {
  const record = () => {
    const lines: [string, string][] = []
    return { lines, logger: (level: string, msg: string) => lines.push([level, msg]) }
  }
  const REPEATED = "getLogs failed repeatedly"

  it("are logged as a warning when another transport answers the span, and never as an error", async () => {
    const { lines, logger } = record()
    const a = transport("a", 1_000, () => true)
    const b = transport("b", 10)
    const router = new LogRouter([a, b], fakeClock(), logger)
    for (let i = 0; i < 6; i++) await router.getLogs(100n, FAR, NO_FILTER)
    expect(lines.filter(([, msg]) => msg === REPEATED)).toEqual([["warn", REPEATED]])
    expect(lines.filter(([level]) => level === "error")).toEqual([])
  })

  it("are logged once as an error when no transport answers and the read backs off", async () => {
    const { lines, logger } = record()
    const a = transport("a", 1_000, (_f, _t, call) => call <= 5)
    const router = new LogRouter([a], fakeClock(), logger)
    await router.getLogs(100n, FAR, NO_FILTER)
    expect(lines.filter(([, msg]) => msg === REPEATED)).toEqual([["error", REPEATED]])
  })

  it("are logged before the router sends shorter filter lists", async () => {
    const { lines, logger } = record()
    const a = transport("a", 1_000, () => true)
    const b = transport("b", 10)
    const answer = b.getLogs
    b.getLogs = async (params) => {
      if (((params.topics[1] ?? []) as string[]).length > 1) throw new Error("too many topics")
      return answer(params)
    }
    const router = new LogRouter([a, b], fakeClock(), logger)
    for (let i = 0; i < 4; i++) await router.getLogs(100n, FAR, NO_FILTER)
    const list = ["0x01", "0x02", "0x03"] as const
    await router.getLogs(100n, FAR, { topics: [`0x${"5a".repeat(32)}`, [...list]] })
    expect(lines.filter(([, msg]) => msg === REPEATED)).toEqual([["warn", REPEATED]])
  })
})
