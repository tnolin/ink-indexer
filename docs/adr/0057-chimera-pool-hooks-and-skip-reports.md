# 0057. Chimera pool hooks and skip reports

Date: 2027-01-01
Status: Accepted

## Context

- The indexer accepted one Chimera pool hook, ChimeraHook404, in Uniswap's PoolManager. A campaign from the same factory can use another hook, quote in native ETH and open its pool in Calamari's PoolManager, and its token was skipped.
- A skipped launch was a log line or a warning-level Sentry message. Sentry alerts only on high priority issues.

## Decision

**The pool decides.** The pool id comes from the trusted factory, so the hook and quote asset in that pool's `Initialize` are accepted.

- The pool is read from Uniswap's and Calamari's PoolManager only, and only from the campaign's own transaction.
- A pool id does not name its PoolManager. The liquidity must come from the PoolManager that emitted `Initialize`, and an id initialized in both in that transaction is skipped.
- The `launchpad.launch` event, `indexer.pools` and the pool registry record the PoolManager that holds the pool.
- A hook's `indexer.hooks` row is written with its first token. It keeps that pool's quote asset.

**Errors for what is missed.** These are sent to Sentry at error level:

- a skipped Chimera, Hookit or Sentry launch;
- a factory Hookit lists that the indexer does not read;
- a Sentry factory upgraded or with changed pairs;
- a trusted contract's log that does not decode, the Chimera factory's `CampaignCreated` included.

Messages carry no stack trace and are fingerprinted by message and reason. A skipped launch's reason says why it was skipped. An undecodable log's reason names the source and emitter, a pair change's the factory, kind of change and pair, and an upgrade's the factory and transaction.

## Consequences

- A campaign with a new hook is indexed without a release.
- A rollback keeps the hook's row; a replay leaves it as it is.
- A new reason for a message opens its own Sentry issue.
