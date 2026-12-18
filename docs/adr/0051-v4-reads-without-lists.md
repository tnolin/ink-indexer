# 0051. v4 swaps and burns are read without pool lists

Date: 2026-12-18
Status: Accepted

Amends [ADR 0033](0033-uniswap-v4-swaps-and-pool-registry.md) and [ADR 0021](0021-merged-log-requests-and-call-summary.md), and replaces the v4 filters described in [ADR 0040](0040-bounded-log-filter-lists.md).

## Context

The `v4-swaps` source put the registered pool ids in the swap filter and the registered tokens in the burn filter, and the log router sent each list as one request per 50 entries (ADR 0040). Every launch registers a pool, so requests per span grew with the number of launches. A pool registered during a span needed two more requests.

Over 24 hours on 2026-12-18 the two PoolManagers emitted 54,051 swaps, and there were 14,035 transfers to the dead and zero addresses.

## Decision

The source declares two fixed filters:

- swaps: both PoolManager addresses, topic0 `Swap`;
- burns: any address, topic0 `Transfer`, recipient the dead or zero address.

Before decoding, the source drops swaps whose pool id is not registered or whose emitter is not that pool's PoolManager, and transfers from unregistered tokens. An NFT burn has the same topic0 as a token transfer and would otherwise be reported as an undecodable log.

Launchpad sources run before the `v4` source, so a pool registered during a span already has its swaps in that span's response.

## Requests

| `eth_getLogs` per span | Before | After |
|---|---|---|
| `v4` source alone, P pools and T tokens | ⌈P/50⌉ + ⌈T/50⌉ | 2 |
| Every platform, one registered pool | 7 | 6 |
| `inkypump`, one registered pool | 3 | 3 |
| `inkypump` with `chimera`, one registered pool | 4 | 3 |
| `inkfun`, `tsunami` or `hookit`, one registered pool | 3 | 3 |
| `inkfun`, `tsunami` or `hookit`, no registered pool | 1 | 3 |

The swap filter restricts only addresses and topic0, so it shares a request with the other address filters (ADR 0021): 11 logical filters in 6 requests, down from 7.

## Consequences

- Requests per span no longer depend on the number of pools.
- Responses are larger. With the SeaDrop filter on, the shared address request also returns every other event of both PoolManagers, 96,805 logs over the same 24 hours. A response over an endpoint's size limit is handled by halving the block range (ADR 0010).
- A database with no registered pool makes both requests too.
- The log router still splits long filter lists (ADR 0040).
