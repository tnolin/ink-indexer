# 0049. Timed range doubling and four block reads

Date: 2026-11-27
Status: Accepted

## Context

The RPC client halves an endpoint's `eth_getLogs` range each time a `getLogs` call to the endpoint fails, other than for a connection error, a refusal at the chain tip or a refusal of a list of logs, and doubles it again, up to its starting size. The doubling happened only when the endpoint was picked for a read. An endpoint that was cut to a small range ranked below the others, so it was rarely picked, and its range stayed small for as long as the others worked. After a burst of rate limits the endpoint was not used again.

Backfills read 8 blocks at a time by default (ADR 0037, ADR 0038). Beside `start`, that default pushed the public endpoints into rate limits more often than a smaller one.

## Decision

- **Timed doubling.** A cut range is doubled, up to its starting size, once 2 minutes have passed since it was last cut, whether or not the endpoint is picked. Each doubling restarts the 2 minutes. A range cut again starts its wait again.
- **Unchanged.** Suspending an endpoint after repeated failures works as before and does not stop its range from being doubled. A rate-limit answer still cuts the range.
- **Four block reads.** A backfill reads 4 blocks at a time by default. `--block-reads` still takes 1 to 16.
- ADR 0037 stays as written; the default it names is now 4.

## Consequences

- An endpoint cut by a burst of rate limits is used again with its full range within a few minutes, without waiting to be picked.
- A backfill makes fewer concurrent block reads by default and takes longer on a busy range; `--block-reads` raises it where the endpoints allow.
- An endpoint that keeps rate limiting is cut again each time its range is doubled, so its range moves between the cut and its starting size.
