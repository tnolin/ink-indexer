import type { PostgresError } from "@ink-indexer/db"
import { INKYPUMP_START_BLOCK } from "@ink-indexer/sdk"
import type { Hash } from "viem"
import type { Chain } from "./chain"
import { BlockNotServedError, DependencyError, UnconfirmedAboveHeadError } from "./errors"
import type { Level, Logger } from "./log"
import { readLogs } from "./log-plan"
import {
  backfillSkipToEnd,
  badDataError,
  cutMessage,
  isSourceName,
  type QuarantineRow,
  replaySources,
  replaySteps,
  subtractPaused,
} from "./quarantine"
import type { Reporter } from "./sentry"
import {
  BACKFILL_SOURCES,
  type BackfillSource,
  type Source,
  type SourceBatch,
  type SourceName,
} from "./sources/source"
import type { Cursor, Store, TxStep } from "./store"

/** How long a backfill write waits between two tries when a row it cannot confirm is below it. */
const WRITE_RETRY_MS = 1_000
/** A backfill write that has waited this long logs one warning. */
const WRITE_WARN_MS = 30_000
/** A backfill waits this long, doubling up to the cap, before it reads a block the endpoint has not served yet again. */
const SERVED_RETRY_MS = 1_000
const SERVED_RETRY_MAX_MS = 30_000
/** A backfill that has been refused one block this long stops, so a stuck endpoint is noticed. */
const SERVED_GIVE_UP_MS = 10 * 60_000

/** Spans after a skip in which a refused write pauses the source (the two-span window). */
const WATCH_SPANS = 2

/** What a span knows about the sources it left out: kept per live process and per backfill run. */
type Run = {
  live: boolean
  /** Sources left out of every span of the run. */
  paused: Set<SourceName>
  /**
   * Sources skipped recently. A refused write in one of the next `spansLeft` spans in which the
   * source has something to write pauses it from `skipFrom`.
   */
  watch: Map<SourceName, { spansLeft: number; skipFrom: bigint }>
  /** A backfill's earliest skipped block per source, where a missing record starts its pause. */
  firstSkip: Map<SourceName, bigint>
}

/** What a failed attempt pins on one source: a missing record (`refused` null) or a refused write. */
type Pinned = { source: Source; refused: PostgresError | null }

type Attempt =
  | { ok: true; toBlock: bigint; touched: string[] }
  | { ok: false; toBlock: bigint; err: unknown; pinned: Pinned | null }

/** A condition warns at most once in this long, and its stretch ends after this long without it. */
const QUIET_MS = 10 * 60_000

/**
 * A condition that comes and goes (a lagging endpoint). Each occurrence of it in a row is one episode.
 * An episode that starts when no warning for this condition was logged in the last QUIET_MS logs at
 * warn; every other line, including an episode's end, logs at debug. A stretch is the run of episodes
 * with no QUIET_MS gap between them; when one ends and some of its episodes were not warned about,
 * a single info line sums it up.
 */
class Condition {
  private since: number | null = null
  private hits = 0
  private lastWarn: number | null = null
  private stretch: {
    start: number
    last: number
    episodes: number
    suppressed: number
    hosts: Set<string>
  } | null = null

  constructor(
    private readonly name: string,
    private readonly logger: Logger,
  ) {}

  /** The level for this occurrence's line: warn only for the first one of an episode that is due. */
  hit(host?: string): Level {
    const now = Date.now()
    this.flush(now)
    this.hits++
    const stretch = this.stretch ?? {
      start: now,
      last: now,
      episodes: 0,
      suppressed: 0,
      hosts: new Set<string>(),
    }
    this.stretch = stretch
    stretch.last = now
    if (host) stretch.hosts.add(host)
    if (this.since !== null) return "debug"
    this.since = now
    stretch.episodes++
    if (this.lastWarn === null || now - this.lastWarn >= QUIET_MS) {
      this.lastWarn = now
      return "warn"
    }
    stretch.suppressed++
    return "debug"
  }

  /** Closes the open episode, if any, and returns how long it lasted and how many occurrences it had. */
  end(): { durationMs: number; hits: number } | null {
    if (this.since === null) return null
    const now = Date.now()
    const ended = { durationMs: now - this.since, hits: this.hits }
    this.since = null
    this.hits = 0
    if (this.stretch) this.stretch.last = now
    return ended
  }

  /** Closes a stretch that has had no episode for QUIET_MS. Called on every tick, so it needs no timer. */
  flush(now = Date.now()) {
    const s = this.stretch
    if (!s || this.since !== null || now - s.last < QUIET_MS) return
    this.stretch = null
    if (s.suppressed === 0) return
    this.logger("info", `${this.name}; stretch ended`, {
      condition: this.name,
      start: new Date(s.start).toISOString(),
      end: new Date(s.last).toISOString(),
      episodes: s.episodes,
      ...(s.hosts.size > 0 && { hosts: [...s.hosts].sort() }),
    })
  }
}

export class Indexer {
  private running: Promise<void> | null = null
  private again = false
  /** When the last tick started, in `Date.now()` ms; only kept when `tickMinIntervalMs` is set. */
  private lastStart = 0
  /** The deferred-tick timer, and what ends its wait early. A trigger while it waits joins that tick. */
  private wait: { timer: ReturnType<typeof setTimeout>; done: () => void } | null = null
  private stopped = false
  /** The chain head the last tick started from; undefined before the first tick. */
  lastHead: bigint | undefined
  /** How many head fetches have succeeded. */
  headFetches = 0
  /** How many ticks have completed without error, for the stall watchdog. */
  tickSuccesses = 0
  /** From the tick that found the fallback head stale until one finds it caught up. */
  private readonly staleHead: Condition
  /** From the first tick that could not read a block until a tick that served it. */
  private readonly notServed: Condition
  /** The stored cursor block, kept in memory so liveness checks never wait on the database. */
  cursorBlock: bigint | null | undefined
  /** Sources with an open live pause: left out of every live span until the pause is cleared. */
  private readonly livePaused: Set<SourceName>
  /** The live loop's pauses and two-span windows. The windows are kept in memory, so a restart starts clean. */
  private readonly liveRun: Run

  constructor(
    private readonly deps: {
      chain: Chain
      store: Store
      logger: Logger
      sources: Source[]
      /** The filter groups the live tick reads (see `Source.filters`); undefined reads all. */
      only?: readonly BackfillSource[]
      /** Where a skipped or paused source is reported; the default reports nowhere. */
      report?: Pick<Reporter, "warn" | "error">
      /** The sources with an open live pause when the indexer starts. */
      paused?: readonly SourceName[]
      /** False asks for each logical filter on its own, the reference the merged requests are tested against. Default true. */
      mergeRequests?: boolean
      /** The least time between the starts of two live ticks; 0 or unset starts one on every trigger. */
      tickMinIntervalMs?: number
      /** Waits and clock of a backfill that retries; tests replace them. */
      sleep?: (ms: number) => Promise<void>
      now?: () => number
    },
  ) {
    this.livePaused = new Set(deps.paused)
    this.liveRun = { live: true, paused: this.livePaused, watch: new Map(), firstSkip: new Map() }
    this.staleHead = new Condition("stale head", deps.logger)
    this.notServed = new Condition("block not yet served", deps.logger)
  }

  /** True when the named source has an open live pause. */
  isPaused(name: string): boolean {
    return this.livePaused.has(name as SourceName)
  }

  /** The sources with an open live pause. */
  paused(): SourceName[] {
    return [...this.livePaused]
  }

  async init() {
    await this.reloadSources()
    this.cursorBlock = (await this.deps.store.getCursor())?.block ?? null
  }

  /**
   * Single-flight: triggers during a running tick fold into one more tick. With `tickMinIntervalMs`,
   * a tick that would start sooner than that after the last one waits on one timer, and every
   * trigger meanwhile joins it. The promise settles when the tick covering the trigger is done.
   */
  trigger(): Promise<void> {
    if (this.running) {
      if (!this.wait) this.again = true
      return this.running
    }
    const run = async () => {
      try {
        do {
          this.again = false
          await this.untilDue()
          if (this.stopped) return
          this.lastStart = Date.now()
          await this.tick()
        } while (this.again)
      } finally {
        this.running = null
      }
    }
    this.running = run()
    return this.running
  }

  /** Cancels a deferred tick: its timer is cleared, the triggers waiting on it settle and it never runs. */
  stop() {
    this.stopped = true
    if (!this.wait) return
    clearTimeout(this.wait.timer)
    this.wait.done()
  }

  /** Resolves when the minimum interval since the last tick start has passed (at once when it has, or is 0). */
  private async untilDue() {
    const delay = this.lastStart + (this.deps.tickMinIntervalMs ?? 0) - Date.now()
    if (!(delay > 0)) return
    await new Promise<void>((resolve) => {
      const done = () => {
        this.wait = null
        resolve()
      }
      this.wait = { timer: setTimeout(done, delay), done }
    })
  }

  async tick() {
    const { chain, store } = this.deps
    this.staleHead.flush()
    this.notServed.flush()
    let head = await chain.getBlockNumber()
    this.lastHead = head
    this.headFetches++
    try {
      await this.checkReorg()
      const cursor = await store.getCursor()
      // shortcut: a fresh database starts every source at InkyPump's start block. A source with
      // older history needs a per-source start block, and a backfill for the range it missed.
      let from = cursor ? cursor.block + 1n : INKYPUMP_START_BLOCK
      head = await this.headFor(head, from)
      this.lastHead = head
      while (from <= head)
        from = (await this.ingest(from, head, head, this.liveRun, this.deps.only)) + 1n
      await store.confirm(head)
      this.tickSuccesses++
      const ended = this.notServed.end()
      if (ended)
        this.deps.logger("debug", "block served after retrying", {
          block: head,
          retries: ended.hits,
          durationMs: ended.durationMs,
        })
    } catch (err) {
      if (!(err instanceof BlockNotServedError)) throw err
      this.deps.logger(this.notServed.hit(), "block not yet served; retrying on next head", {
        block: err.block,
      })
    }
  }

  /**
   * The head this tick works from. A head the fallback transport reports below `from` may be stale
   * (one endpoint can keep answering eth_blockNumber with an old block while it serves the chain),
   * so then every endpoint's own head is read and the highest one is used. A head above `from` is
   * returned as is, with no extra calls.
   */
  private async headFor(head: bigint, from: bigint): Promise<bigint> {
    if (head >= from) {
      this.headRecovered()
      return head
    }
    const heads = await this.deps.chain.getTransportHeads(from)
    const highest = heads.reduce((a, h) => (h.head > a ? h.head : a), head)
    if (highest === head) {
      this.headRecovered()
      return head
    }
    const lowest = heads.reduce((a, h) => (h.head < a.head ? h : a))
    this.deps.logger(this.staleHead.hit(lowest.name), `stale head from ${lowest.name}`, {
      host: lowest.name,
      staleHead: head,
      highestHead: highest,
    })
    return highest
  }

  private headRecovered() {
    const ended = this.staleHead.end()
    if (ended)
      this.deps.logger("debug", "head source recovered", {
        durationMs: ended.durationMs,
        ticks: ended.hits,
      })
  }

  /**
   * Re-scans [from, to] idempotently without moving the live cursor. `only` limits it to some
   * sources' filters (see `Source.filters`); a source with none of its filters picked is left out.
   *
   * It may run beside `start` (see ADR 0038). Its writes wait for rows the live tick has not
   * confirmed yet, and it starts from the ath as it stood before `from`, so its rows do not depend
   * on what was written above its range. A block the endpoint has not served yet is retried with a
   * growing wait; after ten minutes on one block it throws, naming the block to resume from.
   *
   * A source the database refuses is left out of one span, or of the rest of the range after a
   * repeat or a missing record, and the run goes on (see `ingest`). The rows are recorded with mode
   * `backfill`. The run keeps its own pauses and ignores the live ones, so a replay can run a source
   * the live loop has paused.
   */
  async backfill(from: bigint, to?: bigint, only?: readonly BackfillSource[]) {
    const end = to ?? (await this.deps.chain.getBlockNumber())
    const { sleep, now } = this.timing()
    await this.reloadSources({ athAsOf: from - 1n })
    const resume = (n: bigint) =>
      `--from ${n} --to ${end}${only ? ` --sources ${only.join(",")}` : ""}`
    const run: Run = { live: false, paused: new Set(), watch: new Map(), firstSkip: new Map() }
    let stuck = null as { next: bigint; since: number; waitMs: number } | null
    for (let next = from; next <= end; ) {
      try {
        next = (await this.ingest(next, end, end, run, only)) + 1n
        if (stuck) {
          const ended = this.notServed.end()
          this.deps.logger("info", "backfill block served after retrying", {
            next,
            retries: ended?.hits,
            durationMs: ended?.durationMs,
          })
          stuck = null
        }
      } catch (err) {
        if (!(err instanceof BlockNotServedError)) {
          this.deps.logger("error", "backfill failed", {
            resumeFrom: next,
            to: end,
            sources: only?.join(",") ?? "all",
          })
          throw err
        }
        if (stuck?.next !== next) stuck = { next, since: now(), waitMs: SERVED_RETRY_MS }
        if (now() - stuck.since >= SERVED_GIVE_UP_MS)
          throw new Error(
            `backfill stopped: block ${err.block} was not served for ${SERVED_GIVE_UP_MS / 60_000} minutes; resume with ${resume(next)}`,
            { cause: err },
          )
        this.deps.logger(this.notServed.hit(), "backfill block not yet served; retrying", {
          block: err.block,
          next,
          waitMs: stuck.waitMs,
        })
        await sleep(stuck.waitMs)
        stuck.waitMs = Math.min(stuck.waitMs * 2, SERVED_RETRY_MAX_MS)
      }
    }
  }

  /**
   * Reads and writes the span from `from`. When the database refuses one source's write, or a source
   * finds that a record it needs is missing, that source is left out of the span and the same blocks
   * are read and written again without it, in as many reads as the endpoint needs, up to the block
   * the failed attempt reached. Returns the last block written.
   */
  private async ingest(
    from: bigint,
    to: bigint,
    head: bigint,
    run: Run,
    only?: readonly BackfillSource[],
  ): Promise<bigint> {
    const moveCursor = run.live
    const excluded = new Set<string>(run.paused)
    const touched = new Set<string>()
    let end: bigint | null = null
    let next = from
    for (;;) {
      const attempt = await this.attempt(next, end ?? to, head, moveCursor, only, excluded)
      if (attempt.ok) {
        for (const name of attempt.touched) touched.add(name)
        if (end === null || attempt.toBlock >= end) {
          this.countDown(run.watch, touched)
          return end ?? attempt.toBlock
        }
        next = attempt.toBlock + 1n
        continue
      }
      const pinned = attempt.pinned
      if (!pinned) {
        // Sources may hold in-memory state (new hooks) for rows that were never written; drop it.
        // A backfill reloads its all-time highs as of the span it is retrying.
        await this.reloadSources(moveCursor ? undefined : { athAsOf: from - 1n })
        throw attempt.err
      }
      end ??= attempt.toBlock
      try {
        await this.quarantine(
          pinned,
          attempt.err,
          { from: next, to: end, last: to },
          run,
          excluded,
          touched,
        )
      } catch (err) {
        await this.reloadSources(moveCursor ? undefined : { athAsOf: from - 1n })
        // The failed record is what stops the indexer; the refused write stays attached to it.
        if (err instanceof Error && err.cause === undefined) err.cause = attempt.err
        throw err
      }
    }
  }

  /** One read, process and write of [from, to] with the `excluded` sources left out. */
  private async attempt(
    from: bigint,
    to: bigint,
    head: bigint,
    moveCursor: boolean,
    only: readonly BackfillSource[] | undefined,
    excluded: ReadonlySet<string>,
  ): Promise<Attempt> {
    const { chain, store, logger } = this.deps
    const spanOnly =
      excluded.size === 0
        ? only
        : subtractPaused(only ?? BACKFILL_SOURCES, [...excluded].filter(isSourceName))
    const picked = this.deps.sources
      .filter((source) => !excluded.has(source.name))
      .map((source) => ({ source, filters: source.filters(spanOnly) }))
      .filter((s) => s.filters.some((f) => f !== null))
    const sources = picked.map((s) => s.source)
    // Every request covers the same range. A transport may serve less than asked, so each call asks
    // up to the lowest end returned so far, and logs above the final end are dropped.
    const { logs, toBlock } = await readLogs(
      chain,
      picked.map((p) => p.filters),
      from,
      to,
      this.deps.mergeRequests ?? true,
    )
    let events = 0
    // The sources whose process or write step is running, so a failure can be pinned on one of them.
    let processing: Source | null = null
    let writing: Source | null = null
    const batches: SourceBatch[] = []
    try {
      const readStateAt = moveCursor ? toBlock : await this.backfillReadBlock(toBlock)
      for (const [i, source] of sources.entries()) {
        processing = source
        batches.push(
          await source.process(logs[i]!, {
            fromBlock: from,
            toBlock,
            live: moveCursor,
            readStateAt,
            only: spanOnly,
          }),
        )
        processing = null
      }
      let cursor: Cursor | null = null
      if (moveCursor) {
        const end = await chain.getBlock(toBlock)
        if (!end) throw new BlockNotServedError(toBlock)
        // The logs and the block hash may come from different endpoints. If the newest log block
        // no longer has the hash its logs reported, a reorg landed between the two calls.
        const newest = batches
          .flatMap((b) => b.blocks)
          .reduce<SourceBatch["blocks"][number] | undefined>(
            (a, b) => (!a || b.number > a.number ? b : a),
            undefined,
          )
        if (
          newest &&
          (newest.number === toBlock ? end.hash : await this.blockHash(newest.number)) !==
            newest.hash
        )
          throw new BlockNotServedError(newest.number)
        cursor = { block: toBlock, hash: end.hash }
      }
      const writers = sources.map(
        (source, i): TxStep =>
          async (tx) => {
            writing = source
            await source.write(tx, batches[i]!)
            writing = null
          },
      )
      if (moveCursor) await store.writeBatch(batches, writers, { cursor, head })
      else await this.writeBackfill(batches, writers)
      if (cursor) this.cursorBlock = cursor.block
      events = batches.reduce((n, b) => n + b.events.length, 0)
    } catch (err) {
      const pinned = await this.pin(err, processing, writing, sources, batches)
      return { ok: false, toBlock, err, pinned }
    }
    if (events > 0) logger("info", "ingested", { from, to: toBlock, events })
    const touched = sources
      .filter((_, i) => batches[i]!.events.length > 0 || batches[i]!.blocks.length > 0)
      .map((s) => s.name)
    return { ok: true, toBlock, touched }
  }

  /**
   * The source a failure is the fault of, when it is one the indexer can leave out and carry on:
   * a source that found a record missing, or the source whose write the database refused as bad
   * data. A refusal outside every source's write (the events insert, block hashes, the cursor) is
   * pinned by inserting each source's events alone. Anything else, a lost connection or a lock
   * timeout included, may work on another try and is not pinned.
   */
  private async pin(
    err: unknown,
    processing: Source | null,
    writing: Source | null,
    sources: Source[],
    batches: SourceBatch[],
  ): Promise<Pinned | null> {
    if (processing)
      return err instanceof DependencyError && isSourceName(processing.name)
        ? { source: processing, refused: null }
        : null
    const refused = badDataError(err)
    if (!refused) return null
    let source = writing
    if (!source) {
      const probe = await this.deps.store.probeEvents(batches)
      if (probe === null || probe === "other") return null
      source = sources[probe.index] ?? null
    }
    return source && isSourceName(source.name) ? { source, refused } : null
  }

  /**
   * Records the failure, leaves the source out of the rest of the span and reloads every source.
   * A missing record pauses the source. A refused write skips the source for this span, or pauses
   * it when it was skipped within the last two spans in which it had something to write. A live
   * pause lasts until it is cleared; a backfill's, to the end of the range.
   */
  private async quarantine(
    { source, refused }: Pinned,
    err: unknown,
    span: { from: bigint; to: bigint; last: bigint },
    run: Run,
    excluded: Set<string>,
    touched: Set<string>,
  ) {
    const { store, logger, report } = this.deps
    const { from, to } = span
    const name = source.name as SourceName
    const watched = run.watch.get(name)
    const pause = refused === null || watched !== undefined
    const mode = run.live ? "live" : "backfill"
    // A refused write that repeats pauses from the first skip. A missing record pauses from the
    // earliest skip still open: the store looks that up live; a backfill keeps its own.
    const earlier = refused ? watched?.skipFrom : run.firstSkip.get(name)
    // A backfill skip of a source that follows only what it loaded is recorded through the run's
    // end, with the same replay sources as a pause.
    const toEnd = !run.live && !pause && backfillSkipToEnd(name)
    const row: QuarantineRow = {
      source: name,
      kind: pause ? "pause" : "skip",
      mode,
      fromBlock: earlier ?? from,
      toBlock: pause ? (run.live ? null : span.last) : toEnd ? span.last : to,
      replaySources: replaySources(name, pause || toEnd ? "pause" : "skip"),
      sqlstate: refused?.code ?? "dependency",
      message: cutMessage(err instanceof Error ? err.message : String(err)),
    }
    const fromBlock = await store.recordQuarantine(row, {
      fromEarliestSkip: run.live && refused === null,
    })
    const stored = { ...row, fromBlock }
    excluded.add(source.name)
    if (pause) {
      run.paused.add(name)
      run.watch.delete(name)
    } else {
      run.watch.set(name, { spansLeft: WATCH_SPANS, skipFrom: from })
      if (!run.live && !run.firstSkip.has(name)) run.firstSkip.set(name, from)
      touched.delete(source.name)
    }
    const context = {
      source: name,
      kind: stored.kind,
      mode: stored.mode,
      fromBlock,
      toBlock: stored.toBlock,
      sqlstate: stored.sqlstate,
      message: stored.message,
      replay: replaySteps(stored),
    }
    const text = pause
      ? run.live
        ? `${name} paused from block ${fromBlock}; the other sources keep running`
        : `backfill: ${name} left out from block ${fromBlock} to ${stored.toBlock}`
      : run.live
        ? `${name} skipped blocks ${from} to ${to} after a refused write; the other sources kept the span`
        : `backfill: ${name} skipped blocks ${from} to ${to}`
    logger("error", text, context)
    if (pause) report?.error(text, context)
    else report?.warn(text, context)
    await this.reloadSources(run.live ? undefined : { athAsOf: span.from - 1n })
  }

  /** Counts one span off the two-span window of each source that had something to write in it. */
  private countDown(watch: Run["watch"], touched: ReadonlySet<string>) {
    for (const [name, w] of watch) {
      if (!touched.has(name)) continue
      if (w.spansLeft <= 1) watch.delete(name)
      else w.spansLeft--
    }
  }

  private timing() {
    return {
      sleep: this.deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms))),
      now: this.deps.now ?? Date.now,
    }
  }

  /**
   * A backfill write confirms the rows below a head it has just read. When a row it cannot confirm
   * yet is below its own (the live tick's head block, or an off-chain row at the cursor), the store
   * refuses it; this reads a newer head and writes the same batches again, without reading the
   * chain again.
   */
  private async writeBackfill(batches: SourceBatch[], writers: TxStep[]) {
    const { chain, store, logger } = this.deps
    const { sleep, now } = this.timing()
    const started = now()
    let warned = false
    for (;;) {
      const head = await chain.getBlockNumber()
      try {
        await store.writeBatch(batches, writers, { cursor: null, head })
        return
      } catch (err) {
        if (!(err instanceof UnconfirmedAboveHeadError)) throw err
        if (!warned && now() - started >= WRITE_WARN_MS) {
          warned = true
          logger("warn", "backfill write waiting for newer rows to confirm", { head })
        }
        await sleep(WRITE_RETRY_MS)
      }
    }
  }

  private async checkReorg() {
    const { store } = this.deps
    const cursor = await store.getCursor()
    if (!cursor) return
    if ((await this.blockHash(cursor.block)) === cursor.hash) return
    for (const b of await store.recentBlocks()) {
      if ((await this.blockHash(b.number)) === b.hash) {
        await this.rollback(b.number, b.hash)
        return
      }
    }
    throw new Error(
      `reorg below every stored block hash (cursor ${cursor.block}); refusing to guess the fork point`,
    )
  }

  /** The endpoint's hash for a block. A null block is unknown, never a mismatch. */
  private async blockHash(n: bigint): Promise<Hash> {
    const block = await this.deps.chain.getBlock(n)
    if (!block) throw new BlockNotServedError(n)
    return block.hash
  }

  private async rollback(fork: bigint, forkHash: Hash) {
    const { store, logger, sources } = this.deps
    // Network reads first, so the transaction holds no locks while waiting on the chain.
    const prepared: unknown[] = []
    for (const source of sources) prepared.push(await source.prepareRollback(fork))
    await store.rollback(
      fork,
      forkHash,
      sources.map((source, i) => (tx) => source.rollback(tx, fork, prepared[i])),
    )
    this.cursorBlock = fork
    await this.reloadSources()
    logger("warn", "reorg: rolled back to fork block", { fork })
  }

  private async reloadSources(opts?: { athAsOf?: bigint }) {
    for (const source of this.deps.sources) await source.reload(opts)
  }

  /**
   * The block a backfill span reads unattached state at: the live cursor's block when a live
   * process has gone at least as far as the span, a block the endpoints serve. Null reads at the head.
   */
  private async backfillReadBlock(toBlock: bigint): Promise<bigint | null> {
    const cursor = await this.deps.store.getCursor()
    return cursor && cursor.block >= toBlock ? cursor.block : null
  }
}
