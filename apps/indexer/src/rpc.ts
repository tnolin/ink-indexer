import { type ChainLog, INK_CHAIN_ID } from "@ink-indexer/sdk"
import {
  type Address,
  createPublicClient,
  fallback,
  type Hash,
  type Hex,
  HttpRequestError,
  http,
  type PublicClient,
  type RpcLog,
  SocketClosedError,
  TimeoutError,
  toHex,
  type WatchBlockNumberParameters,
  WebSocketRequestError,
  webSocket,
} from "viem"
import { ink } from "viem/chains"
import { type Logger, log } from "./log"
import { RpcStats } from "./rpc-stats"

/**
 * An eth_getLogs filter. `topics` is positional: each entry is one topic position, where null matches
 * anything and an array matches any of its topics. The InkyPump filter is `{ topics: [LOG_TOPICS] }`.
 */
export type LogFilter = { address?: Address | Address[]; topics: (Hex | Hex[] | null)[] }
export type GetLogsParams = { fromBlock: bigint; toBlock: bigint } & LogFilter
export type LogTransport = {
  name: string
  seed: number
  /** The transport's own eth_blockNumber. Its getLogs can only see up to here. */
  getBlockNumber(): Promise<bigint>
  getLogs(p: GetLogsParams): Promise<ChainLog[]>
}
export type Clock = { now(): number; sleep(ms: number): Promise<void> }

/** Measured eth_getLogs caps (blocks per call). The starting range is also each transport's ceiling. */
export const RANGE_SEEDS: Record<string, number> = {
  "ink.drpc.org": 100,
  // Takes 10,000 blocks but refuses more than 20,000 results, which the indexer's busiest filters pass in far fewer.
  "rpc-ten.inkonchain.com": 1_000,
  "ws-gel.inkonchain.com": 1_000,
  "rpc-gel.inkonchain.com": 1_000,
}
// New heads are subscribed to on the first WebSocket endpoint; ink.drpc.org does not serve eth_subscribe.
export const DEFAULT_WS_URLS = [
  "wss://rpc-ten.inkonchain.com",
  "wss://ink.drpc.org",
  "wss://ws-gel.inkonchain.com",
]

export function seedFor(url: string): number {
  return RANGE_SEEDS[new URL(url).hostname] ?? 1_000
}

/**
 * True for a failure of the WebSocket itself: viem's WebSocketRequestError (also what its keepalive
 * ping raises on a dead socket), SocketClosedError, or the raw socket ErrorEvent. These say nothing
 * about the data. Request timeouts and JSON-RPC errors are not included.
 */
export function isSocketError(err: unknown): boolean {
  for (let e = err, depth = 0; e && typeof e === "object" && depth < 8; depth++) {
    if (e instanceof WebSocketRequestError || e instanceof SocketClosedError) return true
    if ((e as { type?: unknown }).type === "error" && "defaultPrevented" in e) return true
    e = (e as { cause?: unknown }).cause
  }
  return false
}

/**
 * A failure to reach the endpoint at all: a socket error, or an HTTP request that failed before any
 * response (network down, DNS, reset, aborted). An HTTP response with a status (429, 5xx) is not
 * one: that endpoint answered, so it keeps the range-halving path.
 */
export function isConnectionError(err: unknown): boolean {
  if (isSocketError(err)) return true
  for (let e = err, depth = 0; e && typeof e === "object" && depth < 8; depth++) {
    if (e instanceof HttpRequestError && e.status === undefined) return true
    e = (e as { cause?: unknown }).cause
  }
  return false
}

/** True when viem's TimeoutError is the error or anywhere in its cause chain. */
export function isTimeoutError(err: unknown): boolean {
  for (let e = err, depth = 0; e && typeof e === "object" && depth < 8; depth++) {
    if (e instanceof TimeoutError) return true
    e = (e as { cause?: unknown }).cause
  }
  return false
}

const realClock: Clock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
}
/** Most topics (or addresses) one position of an eth_getLogs filter carries before the router splits it. */
export const LIST_SEED = 50
/** What a provider says when it refuses the number of topics or addresses, or the size, of a filter. */
const SIZE_REFUSAL =
  /(too many|exceeds?|maximum|limit)\b.*\b(topics?|addresses|address list|filter)|\b(topics?|addresses|filter)\b.*\b(too many|exceeds?|maximum|limit)|payload too large|request entity too large|body size/i
const GROW_AFTER = 20
/** A cut range is doubled, up to its starting size, once this long has passed since its last cut, so a transport that was halved while the endpoint was struggling is not held down by a long run of successes alone. */
export const RANGE_DOUBLE_MS = 120_000
const SUSPEND_AFTER = 5
const SUSPEND_MS = 60_000
const MAX_WAIT_MS = 30_000
const HEAD_TTL_MS = 1_000
/**
 * A request whose first block is fewer than this many blocks below the transport's own head lies
 * entirely at its tip. An endpoint's eth_blockNumber and eth_getLogs can be answered by nodes several
 * blocks apart, so a request at the tip can be refused as beyond the head although the head it reported
 * covers it. A span this short is far below any endpoint's range limit, so a size refusal cannot hide here.
 */
const TIP_BLOCKS = 32n
/** Refusals of one span at the tip that are read as lag; past this the span is treated as failing, so a refusal that never clears (a filter the provider will not take) is not waited on for ever. */
const MAX_TIP_REFUSALS = 5

type TransportState = {
  t: LogTransport
  range: number
  successes: number
  failures: number
  /** Failures in a row, not reset by suspension; drives the error-level log. */
  consecutive: number
  suspendedUntil: number
  /** When the range was last halved or doubled; the next doubling is `RANGE_DOUBLE_MS` after it. */
  cutAt: number
  head: bigint
  headAt: number
}

/** A rate-limit answer: an RPC error code or an HTTP 429. Waiting before the next request resolves it; shorter lists do not. */
function isRateLimit(err: unknown): boolean {
  for (let e = err, depth = 0; e && typeof e === "object" && depth < 8; depth++) {
    if (RATE_LIMIT_CODES.has((e as { code?: unknown }).code as number)) return true
    if (e instanceof HttpRequestError && e.status === 429) return true
    e = (e as { cause?: unknown }).cause
  }
  return false
}

/** Raised inside the router when the list limit has shrunk, so the caller splits the filter again. */
class ListTooLong extends Error {}

const listOf = (v: unknown): unknown[] | null => (Array.isArray(v) ? v : null)

/** The length of the longest address or topic list of the filter. */
function longestList(f: LogFilter): number {
  return Math.max(0, listOf(f.address)?.length ?? 0, ...f.topics.map((t) => listOf(t)?.length ?? 0))
}

/** The filter as requests whose lists hold at most `max` entries each; the filter itself when none is longer. */
export function splitFilter(f: LogFilter, max: number): LogFilter[] {
  return longestList(f) <= max ? [f] : splitDistinct(dedupe(f), max)
}

/** Repeated entries of a list match the same logs; a request that held them once returns each log once, and so must the chunks. */
function dedupe(f: LogFilter): LogFilter {
  const unique = <T>(v: T) => (Array.isArray(v) ? ([...new Set(v)] as T) : v)
  return { ...f, address: unique(f.address), topics: f.topics.map(unique) }
}

function splitDistinct(f: LogFilter, max: number): LogFilter[] {
  const address = listOf(f.address)
  if (address && address.length > max) {
    return chunks(address as Address[], max).flatMap((a) =>
      splitDistinct({ ...f, address: a }, max),
    )
  }
  for (let i = 0; i < f.topics.length; i++) {
    const t = listOf(f.topics[i])
    if (t && t.length > max) {
      return chunks(t as Hex[], max).flatMap((c) =>
        splitDistinct({ ...f, topics: f.topics.map((x, j) => (j === i ? c : x)) }, max),
      )
    }
  }
  return [f]
}

function chunks<T>(list: T[], size: number): T[][] {
  const out: T[][] = []
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size))
  return out
}

/**
 * Sends each eth_getLogs to the healthy transport with the largest range.
 * Any error halves that transport's range; the message is not relied on (providers' are unreliable).
 * The one use of it is a filter list that is refused for its size: that fails at every range, so
 * the router shortens the lists it sends instead (see `getLogs`).
 * The one exception is position: a refusal (see isTipRefusal) on a span that lies within TIP_BLOCKS of
 * that transport's own head means the blocks are not there yet. Such a refusal does not count toward
 * the repeated-failure error either.
 * It changes no state and logs only at debug; the next transport is tried, and when none serves the
 * span, the router waits and asks again from the same block.
 * The span's end is also clamped to that transport's own eth_blockNumber: a transport behind the
 * chain head can answer a query above its head with a successful but incomplete result.
 */
export class LogRouter {
  private readonly states: TransportState[]
  /** The longest topic or address list sent in one request. Shrinks when a provider refuses a size. */
  private listLimit = LIST_SEED
  private listSuccesses = 0
  /** Whether the limit may grow back: only when a message named the size, since a guess could make it fight the block range. */
  private doubleListLimit = false

  constructor(
    transports: LogTransport[],
    private readonly clock: Clock = realClock,
    private readonly logger: Logger = log,
  ) {
    this.states = transports.map((t) => ({
      t,
      range: t.seed,
      successes: 0,
      failures: 0,
      consecutive: 0,
      suspendedUntil: 0,
      cutAt: Number.NEGATIVE_INFINITY,
      head: 0n,
      headAt: Number.NEGATIVE_INFINITY,
    }))
  }

  ranges() {
    const now = this.clock.now()
    return this.states.map((s) => ({
      name: s.t.name,
      range: s.range,
      healthy: s.suspendedUntil <= now,
    }))
  }

  /**
   * Fetches logs from `from` up to at most `to`. Returns the logs and the last block covered, which is
   * clamped to the chosen transport's head. A topic or address list longer than the router's limit is
   * sent as several requests over the same blocks and the logs are merged in chain order. A provider
   * that refuses a list's size makes the limit smaller; it grows back after a run of successes.
   */
  async getLogs(
    from: bigint,
    to: bigint,
    filter: LogFilter,
  ): Promise<{ logs: ChainLog[]; toBlock: bigint }> {
    for (;;) {
      const parts = splitFilter(filter, this.listLimit)
      try {
        let end = to
        let logs: ChainLog[] = []
        for (const part of parts) {
          const r = await this.getLogsOnce(from, end, part)
          // A later part may be served less far than the earlier ones; the span is what all covered.
          if (r.toBlock < end) {
            end = r.toBlock
            logs = logs.filter((l) => l.blockNumber <= end)
          }
          logs.push(...r.logs)
        }
        if (parts.length > 1) {
          logs.sort((a, b) =>
            a.blockNumber === b.blockNumber
              ? a.logIndex - b.logIndex
              : a.blockNumber < b.blockNumber
                ? -1
                : 1,
          )
        }
        if (
          this.doubleListLimit &&
          this.listLimit < LIST_SEED &&
          ++this.listSuccesses >= GROW_AFTER
        ) {
          this.listSuccesses = 0
          this.listLimit = Math.min(LIST_SEED, this.listLimit * 2)
        }
        return { logs, toBlock: end }
      } catch (err) {
        if (err instanceof ListTooLong) continue
        throw err
      }
    }
  }

  private async getLogsOnce(
    from: bigint,
    to: bigint,
    filter: LogFilter,
  ): Promise<{ logs: ChainLog[]; toBlock: bigint }> {
    let wait = 1_000
    let tipRefusals = 0
    // The last transport whose consecutive failures reached SUSPEND_AFTER. Whether that is an error
    // depends on the span: another transport may still answer it.
    let repeated: Record<string, unknown> | undefined
    const flush = (level: "warn" | "error") => {
      if (repeated) this.logger(level, "getLogs failed repeatedly", repeated)
      repeated = undefined
    }
    for (;;) {
      const now = this.clock.now()
      this.doubleRanges(now)
      let failed = false
      for (const s of this.healthyByRange(now)) {
        try {
          const head = await this.headOf(s, from, now)
          if (head < from) continue // this transport has not reached `from` yet
          const reach = from + BigInt(s.range) - 1n
          const end = [reach, to, head].reduce((a, b) => (a < b ? a : b))
          const logs = await s.t.getLogs({ ...filter, fromBlock: from, toBlock: end })
          s.failures = 0
          s.consecutive = 0
          if (++s.successes >= GROW_AFTER) {
            s.successes = 0
            s.range = Math.min(s.t.seed, s.range * 2)
          }
          flush("warn")
          return { logs, toBlock: end }
        } catch (err) {
          // A refusal that names the size of the lists is not about the tip, wherever the span lies.
          const listLength = longestList(filter)
          const named = listLength > 1 && !isRateLimit(err) && SIZE_REFUSAL.test(String(err))
          if (
            !named &&
            isTipRefusal(err) &&
            s.head - from < TIP_BLOCKS &&
            ++tipRefusals <= MAX_TIP_REFUSALS
          ) {
            this.logger("debug", "getLogs at the tip not served yet", {
              transport: s.t.name,
              from,
              head: s.head,
              error: String(err),
            })
            continue
          }
          const consecutive = ++s.consecutive
          if (isConnectionError(err)) {
            // The connection to the endpoint is down: skip it for a while. The range says nothing about this.
            s.successes = 0
            s.failures = 0
            s.suspendedUntil = now + SUSPEND_MS
            this.logger("warn", "RPC connection error; transport suspended", {
              transport: s.t.name,
              suspendedMs: SUSPEND_MS,
              error: String(err),
            })
          } else {
            // A list the provider will not take fails at every range, so halving the range cannot help:
            // that is either a message that says so, or a failure at the smallest range.
            // shortcut: a failure at the smallest range with no recognisable message also shortens
            // the lists, and the limit then stays down until restart; an outage that lasts past the
            // range's collapse can leave it small. Per-transport limits would avoid that.
            if (listLength > 1 && !isRateLimit(err) && (named || s.range === 1)) {
              this.listLimit = Math.max(1, Math.floor(listLength / 2))
              this.listSuccesses = 0
              this.doubleListLimit = named
              this.logger("warn", "getLogs refused a long filter list; sending shorter ones", {
                transport: s.t.name,
                listLimit: this.listLimit,
                error: String(err),
              })
              flush("warn")
              throw new ListTooLong()
            }
            const wasMin = s.range === 1
            s.successes = 0
            s.range = Math.max(1, Math.floor(s.range / 2))
            s.cutAt = now
            if (wasMin || ++s.failures >= SUSPEND_AFTER) {
              s.suspendedUntil = now + SUSPEND_MS
              s.failures = 0
            }
            this.logger("warn", "getLogs failed", {
              transport: s.t.name,
              from,
              nextRange: s.range,
              error: String(err),
            })
          }
          if (consecutive >= SUSPEND_AFTER)
            repeated = { transport: s.t.name, failures: consecutive, error: String(err) }
          failed = true
          break
        }
      }
      if (failed) continue
      // Every transport is suspended or behind `from`: back off, then try the same span again.
      flush("error")
      await this.clock.sleep(wait)
      wait = Math.min(wait * 2, MAX_WAIT_MS)
    }
  }

  /**
   * Each healthy transport's own eth_blockNumber, from the same cache `getLogs` uses (a cached head
   * below `from` is read again). A transport that is suspended or fails to answer is left out.
   */
  async heads(from: bigint): Promise<{ name: string; head: bigint }[]> {
    const now = this.clock.now()
    const read = await Promise.all(
      this.states
        .filter((s) => s.suspendedUntil <= now)
        .map((s) =>
          this.headOf(s, from, now).then(
            (head) => ({ name: s.t.name, head }),
            () => null,
          ),
        ),
    )
    return read.filter((h) => h !== null)
  }

  /**
   * Doubles the range of every transport that was cut and has not been cut or doubled for `RANGE_DOUBLE_MS`,
   * up to its starting size. A suspended transport is doubled too; its suspension is not touched. A
   * transport that fails again at the larger range is cut again.
   */
  private doubleRanges(now: number): void {
    for (const s of this.states) {
      if (s.range < s.t.seed && now - s.cutAt >= RANGE_DOUBLE_MS) {
        s.range = Math.min(s.t.seed, s.range * 2)
        s.cutAt = now
      }
    }
  }

  /** Healthy transports, largest range first; ties keep priority order. */
  private healthyByRange(now: number): TransportState[] {
    return this.states.filter((s) => s.suspendedUntil <= now).sort((a, b) => b.range - a.range)
  }

  /** The transport's head, cached for a second. A cached head below `from` is refreshed. */
  private async headOf(s: TransportState, from: bigint, now: number): Promise<bigint> {
    if (s.headAt + HEAD_TTL_MS > now && s.head >= from) return s.head
    s.head = await s.t.getBlockNumber()
    s.headAt = now
    return s.head
  }
}

export function toChainLog(l: RpcLog): ChainLog {
  if (
    l.blockNumber === null ||
    l.blockHash === null ||
    l.transactionHash === null ||
    l.logIndex === null
  ) {
    throw new Error("eth_getLogs returned a pending log")
  }
  return {
    address: l.address.toLowerCase() as Address,
    topics: [...l.topics] as Hex[],
    data: l.data,
    blockNumber: BigInt(l.blockNumber),
    blockHash: l.blockHash.toLowerCase() as Hash,
    transactionHash: l.transactionHash.toLowerCase() as Hash,
    logIndex: Number(l.logIndex),
  }
}

/** Hard limit for every RPC request. */
export const RPC_TIMEOUT_MS = 15_000
/** A WebSocket-only endpoint serves its HTTP RPC on another host. */
const HTTP_HOSTS: Record<string, string> = { "ws-gel.inkonchain.com": "rpc-gel.inkonchain.com" }

/**
 * The HTTP RPC URL for a configured endpoint: `wss` becomes `https` and `ws` becomes `http`, with
 * host, port, path and query kept. An `https://` or `http://` entry is used as given.
 */
export function httpUrlFor(url: string): string {
  const u = new URL(url)
  const protocol = { "wss:": "https:", "ws:": "http:", "https:": "https:", "http:": "http:" }[
    u.protocol
  ]
  if (!protocol) throw new Error(`unsupported RPC URL scheme: ${url}`)
  u.protocol = protocol
  u.hostname = HTTP_HOSTS[u.hostname] ?? u.hostname
  return u.toString()
}

/** JSON-RPC codes that mean "slow down" rather than "your request is wrong": -32005 (limit exceeded), 429 and a provider-specific code, -32007. */
const RATE_LIMIT_CODES = new Set([-32005, 429, -32007])

/**
 * A failure of the endpoint rather than of the request's data: a connection failure, a timeout, an
 * HTTP error status, or a rate-limit RPC error. Retrying later can succeed. Reverts and other RPC
 * error responses are data errors and are not included.
 */
export function isTransportError(err: unknown): boolean {
  if (isSocketError(err) || isTimeoutError(err)) return true
  for (let e = err, depth = 0; e && typeof e === "object" && depth < 8; depth++) {
    if (e instanceof HttpRequestError) return true
    if (RATE_LIMIT_CODES.has((e as { code?: unknown }).code as number)) return true
    e = (e as { cause?: unknown }).cause
  }
  return false
}

/**
 * An error an endpoint can give for a span at its tip that its head already covers: an RPC error
 * response that is not a transport failure, or an HTTP 5xx response (some providers answer 500 with no
 * message). Connection failures, timeouts and rate limits (including HTTP 429) are not included.
 */
export function isTipRefusal(err: unknown): boolean {
  if (!isTransportError(err)) return true
  if (isSocketError(err) || isTimeoutError(err)) return false
  for (let e = err, depth = 0; e && typeof e === "object" && depth < 8; depth++) {
    if (e instanceof HttpRequestError) return e.status !== undefined && e.status >= 500
    e = (e as { cause?: unknown }).cause
  }
  return false
}

/**
 * Reads and getLogs go over HTTP: every request has a hard timeout and viem's fallback moves to the
 * next endpoint, demoting one that stops answering. The WebSocket clients are used only for the
 * newHeads subscription, whose failures are logged by watchHeads and are not fatal.
 * viem's WebSocket transport awaits a (re)connect with no timeout, so a half-open socket can hang a
 * request forever; HTTP has no such state.
 */
export async function connectRpc(
  urls: string[],
  logger: Logger = log,
  opts: { fetchFn?: typeof fetch; timeoutMs?: number; rank?: boolean } = {},
) {
  const { timeoutMs = RPC_TIMEOUT_MS, rank = true } = opts
  const baseFetch = opts.fetchFn ?? fetch
  // viem's own timer stops once the response headers arrive; this bounds the body read too.
  const fetchFn: typeof fetch = async (input, init) => {
    const res = await baseFetch(input, {
      ...init,
      signal: init?.signal
        ? AbortSignal.any([init.signal, AbortSignal.timeout(timeoutMs)])
        : AbortSignal.timeout(timeoutMs),
    })
    if (res.status !== 429 && res.status < 500) return res
    // viem returns a JSON-RPC error body from a non-2xx response as data and drops the status. Hand
    // it a body that is not JSON-RPC so it raises an HttpRequestError that keeps the 429 or 5xx status.
    return new Response(`HTTP ${res.status}: ${await res.text()}`, {
      status: res.status,
      statusText: res.statusText,
      headers: { "content-type": "text/plain" },
    })
  }
  // Counts every request of every client built on these transports, under the transport's hostname.
  const stats = new RpcStats(
    urls.map((u) => new URL(u).hostname),
    logger,
  )
  const httpTransports = urls.map((u) =>
    stats.wrap(
      new URL(u).hostname,
      http(httpUrlFor(u), { timeout: timeoutMs, retryCount: 0, fetchFn }),
    ),
  )
  const perUrl = httpTransports.map((t) => createPublicClient({ chain: ink, transport: t }))
  for (const [i, c] of perUrl.entries()) {
    const id = await c.getChainId().catch((err) => {
      logger("warn", "RPC endpoint unreachable at startup", { url: urls[i], error: String(err) })
      return null
    })
    if (id !== null && id !== INK_CHAIN_ID)
      throw new Error(`${urls[i]} serves chain ${id}, expected ${INK_CHAIN_ID}`)
  }
  const client = createPublicClient({
    chain: ink,
    transport: fallback(httpTransports, {
      retryCount: 0,
      rank: rank && {
        interval: 10_000,
        sampleCount: 5,
        timeout: timeoutMs,
        ping: ({ transport }) => transport.request({ method: "eth_blockNumber" }),
      },
    }),
  })
  // New-head notifications need a WebSocket. With only http(s) entries, poll the HTTP client instead.
  const wsUrls = urls.filter((u) => /^wss?:/i.test(u))
  const pollHeads = wsUrls.length === 0
  if (pollHeads)
    logger("warn", "no ws:// or wss:// URL configured; polling for new heads every 1 s")
  const heads = pollHeads
    ? client
    : createPublicClient({
        chain: ink,
        transport: fallback(
          wsUrls.map((u) => webSocket(u, { reconnect: true, keepAlive: true, retryCount: 3 })),
        ),
      })
  const router = new LogRouter(
    perUrl.map((c, i) => ({
      name: new URL(urls[i]!).hostname,
      seed: seedFor(urls[i]!),
      getBlockNumber: () => c.getBlockNumber({ cacheTime: 0 }),
      getLogs: async (p: GetLogsParams) => {
        const raw = await c.request({
          method: "eth_getLogs",
          params: [
            {
              fromBlock: toHex(p.fromBlock),
              toBlock: toHex(p.toBlock),
              ...(p.address !== undefined && { address: p.address }),
              topics: p.topics,
            },
          ],
        })
        return raw.map(toChainLog)
      },
    })),
    undefined,
    logger,
  )
  return { client, heads, pollHeads, router, stats }
}

/** First and longest wait before subscribing to new heads again after an error or a silent stall. */
const RESUBSCRIBE_MIN_MS = 5_000
const RESUBSCRIBE_MAX_MS = 5 * 60_000

/**
 * Calls onHead for every new head, and on its own every `stallMs / 3` while no head has arrived for
 * `stallMs`. viem's WebSocket transport reconnects the socket and restores its subscriptions, but forgets
 * them when its reconnect attempts run out. So the subscription is created again only after `stallMs`
 * without a head, backing off to RESUBSCRIBE_MAX_MS while the outage lasts.
 * Each outage logs one warning when it starts (a subscription error or a stall) and one info line when a
 * new head arrives again.
 */
export function watchHeads(
  client: Pick<PublicClient, "watchBlockNumber">,
  onHead: () => void,
  logger: Logger = log,
  stallMs = 30_000,
  poll = false,
): () => void {
  let last = Date.now()
  let down = false
  let stopped = false
  let wait = RESUBSCRIBE_MIN_MS
  let retry: ReturnType<typeof setTimeout> | undefined
  let unwatch = () => {}
  const subscribe = (first: boolean) => {
    unwatch()
    // `poll: false` (WebSocket subscription) is only typed on a client with a known WebSocket transport; the fallback transport is not one.
    unwatch = client.watchBlockNumber({
      poll,
      // Only the first subscription reports the current head; a resubscription's first head must be a new one.
      emitOnBegin: first,
      onBlockNumber: () => {
        if (down) logger("info", "head subscription recovered", { downMs: Date.now() - last })
        down = false
        last = Date.now()
        wait = RESUBSCRIBE_MIN_MS
        onHead()
      },
      onError: (error: unknown) => {
        // An error starts an outage just as a stall does, so a socket that keeps failing logs once.
        if (!down)
          logger("warn", "head subscription error", {
            error: error instanceof Error ? String(error) : JSON.stringify(error),
          })
        down = true
        // No resubscribe here: viem reconnects and restores its subscriptions itself. Subscribing again on
        // every error leaves the old subscription behind (its unsubscribe holds a stale id), so each drop
        // added one more and every later drop reported an error for all of them.
      },
    } as unknown as WatchBlockNumberParameters)
  }
  const resubscribeLater = () => {
    if (stopped || retry) return
    retry = setTimeout(() => {
      retry = undefined
      if (!stopped) subscribe(false)
    }, wait)
    wait = Math.min(wait * 2, RESUBSCRIBE_MAX_MS)
  }
  subscribe(true)
  const timer = setInterval(() => {
    if (Date.now() - last < stallMs) return
    if (!down) {
      down = true
      logger("warn", "no new head for 30 s; ticking without the subscription until it recovers", {
        sinceMs: Date.now() - last,
      })
    }
    resubscribeLater()
    onHead()
  }, stallMs / 3)
  return () => {
    stopped = true
    unwatch()
    clearInterval(timer)
    clearTimeout(retry)
  }
}
