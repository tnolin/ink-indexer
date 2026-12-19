import type { Address } from "viem"
import { describe, expect, it } from "vitest"
import { fetchHookitFactories, fetchHookitLaunch } from "../src/sources/hookit/api"

const TOKEN = `0x${"ab".repeat(20)}` as Address

function answering(response: () => Response) {
  const calls: { url: string; init?: RequestInit }[] = []
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    calls.push({ url, init })
    return response()
  }) as unknown as typeof fetch
  return { calls, fetch: fetchImpl }
}

describe("Hookit API requests", () => {
  it("ask the fixed host, follow no redirect, time out and name the client", async () => {
    const t = answering(() => Response.json({ pools: [] }))
    await fetchHookitFactories(t.fetch)
    expect(t.calls[0]!.url).toBe("https://www.hookit.fun/api/launches")
    expect(t.calls[0]!.init?.redirect).toBe("manual")
    expect(t.calls[0]!.init?.signal).toBeInstanceOf(AbortSignal)
    expect(t.calls[0]!.init?.headers).toEqual({ "user-agent": "ink-indexer" })
  })

  it.each([
    [
      "a redirect",
      () => new Response(null, { status: 302, headers: { location: "https://e.example" } }),
    ],
    ["an HTML body", () => new Response("<!doctype html>")],
    ["a body over the limit", () => new Response(`"${"a".repeat(4 * 1024 * 1024)}"`)],
    [
      "a timeout",
      () => {
        throw new DOMException("timed out", "TimeoutError")
      },
    ],
  ])("give null on %s", async (_, response) => {
    const t = answering(response)
    expect(await fetchHookitFactories(t.fetch)).toBeNull()
    expect(await fetchHookitLaunch(TOKEN, t.fetch)).toBeNull()
  })

  it("limits a launch page to 256 KB and the list to more", async () => {
    const big = { contractAddress: TOKEN, pad: "a".repeat(300 * 1024) }
    expect(
      await fetchHookitLaunch(TOKEN, answering(() => Response.json({ pool: big })).fetch),
    ).toBeNull()
    const list = answering(() => Response.json({ pools: [{ factory: TOKEN, pad: big.pad }] }))
    expect(await fetchHookitFactories(list.fetch)).toEqual([TOKEN])
  })
})
