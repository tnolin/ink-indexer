import type { Address } from "viem"
import { describe, expect, it } from "vitest"
import type { Logger } from "../src/log"
import { fetchSentrylauncherTokens } from "../src/sources/sentrylauncher/api"

const API = "https://sentry-pwa-backend-production.up.railway.app/api/v1/tokens"
const address = (i: number) => `0x${i.toString(16).padStart(40, "0")}` as Address
const A = address(1)
const B = address(2)
const LOGO = "https://img.example/a.png"

const token = (a: Address, logoUrl: string | null = LOGO) => ({
  address: a,
  logoUrl,
  socials: { website: "a.example", twitter: null, telegram: null, discord: null },
})
const answer = (tokens: unknown[], missingAddresses: Address[] = []) =>
  Response.json({ success: true, data: { chain: "ink", tokens, missingAddresses } })

type Call = { url: string; init?: RequestInit }
/** Answers in turn, repeating the last answer. */
function setup(...answers: (() => Response | Promise<Response>)[]) {
  const calls: Call[] = []
  const slept: number[] = []
  const warnings: { msg: string; fields?: Record<string, unknown> }[] = []
  const log: Logger = (level, msg, fields) => {
    if (level === "warn") warnings.push({ msg, fields })
  }
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    calls.push({ url, init })
    return (answers[calls.length - 1] ?? answers.at(-1)!)()
  }) as unknown as typeof fetch
  const sleep = async (ms: number) => void slept.push(ms)
  const run = (tokens: Address[], live = true) =>
    fetchSentrylauncherTokens(tokens, { fetch: fetchImpl, sleep, log, live })
  return { run, calls, slept, warnings }
}

describe("fetchSentrylauncherTokens", () => {
  it("asks the fixed host with only the addresses, follows no redirect and names the client", async () => {
    const t = setup(() => answer([token(A), token(B)]))
    const got = await t.run([A, B])
    expect(t.calls.map((c) => c.url)).toEqual([`${API}?chain=ink&addresses=${A},${B}`])
    expect(t.calls[0]!.init?.redirect).toBe("manual")
    expect(t.calls[0]!.init?.signal).toBeInstanceOf(AbortSignal)
    expect(t.calls[0]!.init?.headers).toEqual({ "user-agent": "ink-indexer" })
    expect(got.get(A)).toMatchObject({
      imageUrl: LOGO,
      links: { website: "https://a.example" },
    })
    expect(got.size).toBe(2)
    expect(t.warnings).toEqual([])
  })

  it("asks a token the API does not know yet again, one second apart", async () => {
    const t = setup(
      () => answer([token(A)], [B]),
      () => answer([token(B)]),
    )
    const got = await t.run([A, B])
    expect(t.calls[1]!.url).toBe(`${API}?chain=ink&addresses=${B}`)
    expect(t.slept).toEqual([1_000])
    expect([...got.keys()]).toEqual([A, B])
  })

  it("asks a token without a logo again, and keeps its links when none appears", async () => {
    const t = setup(() => answer([token(A, null)]))
    const got = await t.run([A])
    expect(t.calls).toHaveLength(3)
    expect(t.slept).toEqual([1_000, 1_000])
    expect(got.get(A)).toMatchObject({
      imageUrl: null,
      links: { website: "https://a.example" },
    })
    expect(t.warnings).toEqual([])
  })

  it("leaves a token the API never knows out of the map", async () => {
    const t = setup(() => answer([], [A]))
    expect((await t.run([A])).size).toBe(0)
    expect(t.calls).toHaveLength(3)
  })

  it("ignores tokens that were not asked for", async () => {
    const t = setup(() => answer([token(B)]))
    expect((await t.run([A])).size).toBe(0)
  })

  it.each([
    [
      "a timeout",
      () => Promise.reject(new DOMException("The operation timed out.", "TimeoutError")),
    ],
    ["a 404", () => new Response("no", { status: 404 })],
    ["a 500", () => new Response("no", { status: 500 })],
    [
      "a redirect",
      () => new Response(null, { status: 302, headers: { location: "https://evil.example" } }),
    ],
    ["a body over 256 KB", () => new Response(`"${"a".repeat(256 * 1024)}"`)],
    ["an HTML body", () => new Response("<!doctype html>")],
    ["a body of another shape", () => Response.json({ data: "no" })],
  ])("gives an empty map and one warning without a URL on %s", async (_, response) => {
    const t = setup(response as () => Response)
    expect((await t.run([A, B])).size).toBe(0)
    expect(t.calls.length).toBeLessThanOrEqual(3)
    expect(t.calls.every((c) => c.url.startsWith(API))).toBe(true)
    expect(t.warnings).toHaveLength(1)
    expect(JSON.stringify(t.warnings)).not.toContain("http")
  })

  const limited = (retryAfter?: string) => () =>
    new Response("slow down", {
      status: 429,
      headers: retryAfter === undefined ? {} : { "retry-after": retryAfter },
    })

  it("gives up after its attempts on 429 while live", async () => {
    const t = setup(limited("30"))
    expect((await t.run([A])).size).toBe(0)
    expect(t.calls).toHaveLength(3)
    expect(t.slept).toEqual([1_000, 1_000])
  })

  it("waits for Retry-After, or 60 seconds, in a backfill", async () => {
    const t = setup(limited("7"), limited(), () => answer([token(A)]))
    expect((await t.run([A], false)).size).toBe(1)
    expect(t.slept).toEqual([7_000, 60_000])
  })

  it("stops waiting after three 429 waits, and bounds a long Retry-After", async () => {
    const t = setup(limited("86400"))
    expect((await t.run([A], false)).size).toBe(0)
    expect(t.calls).toHaveLength(6)
    expect(t.slept).toEqual([120_000, 120_000, 120_000, 1_000, 1_000])
  })

  it("asks at most 100 addresses a request", async () => {
    const tokens = Array.from({ length: 250 }, (_, i) => address(i + 1))
    const t = setup()
    const calls: string[] = []
    const fetchImpl = (async (url: string) => {
      calls.push(url)
      const asked = new URL(url).searchParams.get("addresses")!.split(",") as Address[]
      return answer(asked.map((a) => token(a)))
    }) as unknown as typeof fetch
    const got = await fetchSentrylauncherTokens(tokens, {
      fetch: fetchImpl,
      log: () => {},
      live: false,
    })
    expect(calls).toHaveLength(3)
    expect(got.size).toBe(250)
    expect(t.calls).toEqual([])
  })
})
