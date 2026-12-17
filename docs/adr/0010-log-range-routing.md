# 0010. getLogs routing by learned range

Date: 2026-10-08
Status: Accepted. Amended by ADR 0014.

Amended by ADR 0014: reads other than `eth_getLogs` now go over HTTP through a fallback ranked by recent success and latency, so "All other calls keep that order" and "keeps the primary endpoint first for everything else" no longer hold. Log routing by range, as described here, stays.

## Context

ADR 0003 orders the RPC providers: a primary endpoint, then Ink's two public endpoints. Their `eth_getLogs` block-range caps differ widely. Measured on 2026-10-08: about 100 blocks for the primary endpoint's free plan, 10,000 for one public endpoint and 1,000 for the other. The primary endpoint's error messages misreport its limit and include transient internal errors.

## Decision

- Every `eth_getLogs` goes to the healthy transport with the largest current range. Ties go to ADR 0003's order. All other calls keep that order.
- Each transport's range starts at its measured cap (by hostname, 1,000 for unknown hosts), and that cap is also its ceiling.
- Any `getLogs` error halves that transport's range, without parsing the message. After 20 consecutive successes the range doubles, up to the ceiling.
- Each span's end is clamped to the chosen transport's own `eth_blockNumber`, cached for one second per transport. A node that is behind the chain head can return a successful but incomplete result for blocks above its own head, so the router returns the clamped `toBlock` and the cursor never moves past blocks that transport had not seen. A transport whose head is below the start block is skipped. If every transport is suspended or behind, the call backs off from 1 to 30 seconds and retries the same span.
- A transport that fails at range 1, or 5 times in a row, is suspended for 60 seconds.
- A WebSocket-level failure suspends the transport at once instead of halving its range; see ADR 0013.

## Consequences

- Backfill runs at the widest range any provider allows, and live indexing keeps the primary endpoint first for everything else.
- A provider upgrade means updating its seed.
- The cursor only advances over spans that were fetched successfully.
