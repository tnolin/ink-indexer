import { type LaunchMetadataFields, parseSentrylauncherToken } from "@ink-indexer/sdk"
import type { Address } from "viem"
import { readBounded } from "../../ipfs"
import type { Logger } from "../../log"

// Sentry's public token API, the only source of its tokens' logos and links.
const URL_BASE = "https://sentry-pwa-backend-production.up.railway.app/api/v1/tokens?chain=ink"
const PER_REQUEST = 100
const ATTEMPTS = 3
const RETRY_DELAY_MS = 1_000
const TIMEOUT_MS = 3_000
const MAX_BODY_BYTES = 256 * 1024
const RATE_LIMIT_WAITS = 3
const RATE_LIMIT_WAIT_MS = 60_000
const MAX_RATE_LIMIT_WAIT_MS = 120_000

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

type Deps = {
  fetch?: typeof fetch
  sleep?: (ms: number) => Promise<void>
  log: Logger
  /** The live tick does not wait out a rate limit. */
  live: boolean
  /** Requests per batch of tokens before giving up; 3 when unset. */
  attempts?: number
}

/** The wait a 429 asks for, in milliseconds; a header that is not a number of seconds gives 60s. */
function retryAfterMs(header: string | null): number {
  const seconds = Number(header ?? Number.NaN)
  return seconds > 0 ? Math.min(seconds * 1_000, MAX_RATE_LIMIT_WAIT_MS) : RATE_LIMIT_WAIT_MS
}

/** The answer's token objects, or null when the body is not the API's shape. */
function tokensOf(body: string): unknown[] | null {
  try {
    const tokens = (JSON.parse(body) as { data?: { tokens?: unknown } } | null)?.data?.tokens
    return Array.isArray(tokens) ? tokens : null
  } catch {
    return null
  }
}

/**
 * The logo and links of each token, asked for 100 addresses at a time. A token the API does not know
 * yet, or knows without a logo, is asked again. Tokens it never knows, and tokens of failed
 * requests, are missing from the map.
 */
export async function fetchSentrylauncherTokens(
  tokens: Address[],
  deps: Deps,
): Promise<Map<Address, LaunchMetadataFields>> {
  const doFetch = deps.fetch ?? fetch
  const sleep = deps.sleep ?? wait
  const found = new Map<Address, LaunchMetadataFields>()
  let failed = 0

  async function ask(batch: Address[]) {
    const pending = new Set(batch)
    let error = false
    let waits = 0
    for (let attempt = 1; ; ) {
      try {
        const res = await doFetch(`${URL_BASE}&addresses=${[...pending].join(",")}`, {
          headers: { "user-agent": "ink-indexer" },
          redirect: "manual",
          signal: AbortSignal.timeout(TIMEOUT_MS),
        })
        if (res.status === 429 && !deps.live && waits < RATE_LIMIT_WAITS) {
          waits++
          await res.body?.cancel()
          await sleep(retryAfterMs(res.headers.get("retry-after")))
          continue
        }
        const body = res.status === 200 ? await readBounded(res, MAX_BODY_BYTES) : null
        if (res.status !== 200) await res.body?.cancel()
        const answered = body === null ? null : tokensOf(body)
        if (answered === null) error = true
        for (const json of answered ?? []) {
          const token = parseSentrylauncherToken(json)
          if (!token || !pending.has(token.address)) continue
          found.set(token.address, token.fields)
          if (token.fields.imageUrl !== null) pending.delete(token.address)
        }
      } catch {
        // timeout or network error: try again
        error = true
      }
      if (pending.size === 0 || attempt === (deps.attempts ?? ATTEMPTS)) break
      attempt++
      await sleep(RETRY_DELAY_MS)
    }
    if (error) failed += batch.filter((t) => !found.has(t)).length
  }

  for (let i = 0; i < tokens.length; i += PER_REQUEST) await ask(tokens.slice(i, i + PER_REQUEST))
  if (failed > 0) deps.log("warn", "Sentry token details not fetched", { tokens: failed })
  return found
}
