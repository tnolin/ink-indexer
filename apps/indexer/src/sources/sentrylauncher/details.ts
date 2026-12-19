import type { Sql } from "@ink-indexer/db"
import type { LaunchEvent } from "@ink-indexer/events"
import { type LaunchMetadataFields, sentrylauncherDetailsEvent } from "@ink-indexer/sdk"
import type { Address } from "viem"
import type { Logger } from "../../log"
import type { Store } from "../../store"
import { fetchSentrylauncherTokens } from "./api"

// Sentry's API can take minutes to list a new token, longer than the launch waits for it.
const EVERY_MS = 15_000
/** How long after its launch a token is asked for. */
const WINDOW_MS = 10 * 60_000

type Pending = { launch: LaunchEvent; listed: LaunchMetadataFields | null }

/**
 * Follows the Sentry launches stored without a logo: one request for all of them per tick. A token
 * gets one `launchpad.details` event when its logo appears, or at 10 minutes when the API has links
 * its launch lacks. The list is read from the database, so a restart rebuilds it.
 */
export function createSentryDetails(deps: {
  sql: Sql
  store: Pick<Store, "writeOffchain">
  log: Logger
  report: (err: unknown) => void
  fetch?: typeof fetch
  now?: () => number
}) {
  const { sql, store, log, report } = deps
  const now = deps.now ?? Date.now
  const pending = new Map<Address, Pending>()
  let running = false

  async function run(): Promise<void> {
    const at = now()
    const rows = await sql<{ payload: LaunchEvent }[]>`
      select e.payload from indexer.tokens t
      join indexer.events e on e.entity = t.address and e.type = 'launchpad.launch'
      where t.launchpad = 'sentrylauncher' and t.created_at > ${new Date(at - WINDOW_MS)}
        and e.payload->>'imageUrl' is null
        and not exists (select 1 from indexer.events d
          where d.type = 'launchpad.details' and d.entity = t.address)`
    for (const { payload } of rows)
      if (!pending.has(payload.token)) pending.set(payload.token, { launch: payload, listed: null })
    if (pending.size === 0) return

    const answers = await fetchSentrylauncherTokens([...pending.keys()], {
      fetch: deps.fetch,
      log,
      live: true,
      // The next tick asks again.
      attempts: 1,
    })
    for (const [token, entry] of pending) {
      // Kept, so a failed last request does not lose links listed earlier.
      entry.listed = answers.get(token) ?? entry.listed
      const { launch, listed } = entry
      const last = at - launch.blockTimestamp * 1_000 >= WINDOW_MS
      const links = {
        telegram: listed?.links.telegram ?? launch.links.telegram,
        twitter: listed?.links.twitter ?? launch.links.twitter,
        website: listed?.links.website ?? launch.links.website,
      }
      const imageUrl = listed?.imageUrl ?? null
      const newLinks = Object.entries(links).some(
        ([k, v]) => v !== null && launch.links[k as keyof typeof links] === null,
      )
      if (imageUrl !== null || (last && newLinks))
        await store.writeOffchain([
          {
            event: sentrylauncherDetailsEvent(token, { imageUrl, links }, Math.floor(at / 1_000)),
          },
        ])
      else if (!last) continue
      pending.delete(token)
    }
  }

  /** One pass. Never throws, and does nothing while the last one still runs. */
  async function tick(): Promise<void> {
    if (running) return
    running = true
    try {
      await run()
    } catch (err) {
      log("error", "Sentry details lookup failed", { error: String(err) })
      report(err)
    } finally {
      running = false
    }
  }

  return { tick }
}

/** Runs `tick` now and then every 15 seconds; returns what stops it. */
export function startSentryDetails(details: ReturnType<typeof createSentryDetails>): () => void {
  void details.tick()
  const timer = setInterval(() => void details.tick(), EVERY_MS)
  timer.unref()
  return () => clearInterval(timer)
}
