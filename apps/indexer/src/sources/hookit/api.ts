import type { Address } from "viem"
import { readBounded } from "../../ipfs"

// Hookit's public launch API: the factories it lists, and one launch's logo, links and description.
const URL_BASE = "https://www.hookit.fun/api/launches"
const TIMEOUT_MS = 3_000
const MAX_LAUNCH_BYTES = 256 * 1024
// The list holds every launch, about 2 KB each.
// shortcut: room for about 2,000 launches; page through the list if Hookit adds paging.
const MAX_LIST_BYTES = 4 * 1024 * 1024

/** The answer's JSON, or null for any failure. One try; redirects are refused. */
async function get(url: string, maxBytes: number, doFetch: typeof fetch): Promise<unknown> {
  try {
    const res = await doFetch(url, {
      headers: { "user-agent": "ink-indexer" },
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    if (res.status !== 200) {
      await res.body?.cancel()
      return null
    }
    const body = await readBounded(res, maxBytes)
    return body === null ? null : JSON.parse(body)
  } catch {
    return null
  }
}

/** The factory of every launch the API lists, lowercased; null when the list can't be read. */
export async function fetchHookitFactories(doFetch: typeof fetch): Promise<Address[] | null> {
  const json = (await get(URL_BASE, MAX_LIST_BYTES, doFetch)) as { pools?: unknown } | null
  if (!Array.isArray(json?.pools)) return null
  return json.pools.flatMap((p: { factory?: unknown } | null) => {
    const factory = typeof p?.factory === "string" ? p.factory.toLowerCase() : ""
    return /^0x[0-9a-f]{40}$/.test(factory) ? [factory as Address] : []
  })
}

/** What the API records for one launch; null when it can't be read or names another token. */
export async function fetchHookitLaunch(token: Address, doFetch: typeof fetch): Promise<unknown> {
  const json = (await get(`${URL_BASE}/${token}`, MAX_LAUNCH_BYTES, doFetch)) as {
    pool?: { contractAddress?: unknown }
  } | null
  const address = json?.pool?.contractAddress
  return typeof address === "string" && address.toLowerCase() === token ? json!.pool : null
}
