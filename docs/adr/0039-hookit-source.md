# 0039. Hookit source

Date: 2026-11-07
Status: Accepted

## Context

Hookit launches tokens through two kinds of factory. Master factories create a token that trades from its first block in a concentrated, single-sided Uniswap v4 pool under a Hookit hook, and a launch can open several pools, one per quote currency. The bonding factory (Classic) sells a token on a curve and, at graduation, moves it into a full-range pool under the graduated-fee hook. Seven Master factories exist, all emitting the same events, and their numeric launch ids repeat across factories. Some hooks buy the token back in the pool, and some burn tokens by sending them to the zero address, so a token's supply falls over time.

## Decision

- **One filter.** The source reads a single topic-only filter for the Master and Classic launch events, the Master `MarketLaunched`, `LaunchConfigured` and `DevBuyExecuted`, and the Classic `Bought`, `Sold`, `HktHolderDrop` and `Graduated`. It has the same shape as the other launchpads' filters, so the log planner merges them into one `eth_getLogs` request.
- **Trust by emitter.** The Master events (`TokenLaunched`, `MarketLaunched`, `LaunchConfigured`, `DevBuyExecuted`) are accepted only from the seven Master factories, and the Classic events only from the Classic factory.
  - A launch-shaped log from any other address is dropped with one warning per address, and after 1,000 addresses one warning says there are more.
  - Other Hookit-shaped logs from unknown addresses are dropped silently, because names such as `Bought` and `Sold` are common.
  - A log of a Hookit topic that does not decode is dropped. From a trusted factory it is logged with its emitter, transaction hash and log index, at most once per emitter every ten minutes with the number dropped since the last warning, and its first occurrence per emitter is reported to Sentry. From any other address it is dropped silently.
- **Launches per transaction.** A Master launch is spread over several logs. The source collects a transaction's `MarketLaunched`, `LaunchConfigured` and `TokenLaunched` logs and builds the launch at `TokenLaunched`, registering every market's pool before the dev-buy swaps that follow it in the same span. A launch's `launchId` is its token address padded to 32 bytes, since the factories' numeric ids repeat. A Master launch has `startsInPool` true and no `targetRaise` or sale supply, lists its hook modules in the order Hookit shows them, and carries `markets` when it has more than one pool. The token row's `phase` is `pool` for a Master token, which has no curve, and `curve` and then `bonded` for a Classic token.
- **A launch without `LaunchConfigured`.** When a trusted Master factory emits `TokenLaunched` and the transaction has no `LaunchConfigured`, the source reads the launch's modules bitmask, quote asset, tick spacing and fee from the same factory at the launch block (`launches`, `launchBitmasks`, `launchQuote`, `launchTickSpacing`, `launchFeeFlag`; all seven Master factories expose them) and builds the launch from that.
  - It accepts the read only when the factory holds the same token for the launch id.
  - A launch the factory cannot answer for, or answers with another token, is skipped with a warning in the log and a report to Sentry naming the token, transaction, factory and reason.
  - A read that errors, including a refusal of a block the endpoint has not served yet, fails the span so it is retried.
  - The first launch of each factory without the event is also reported to Sentry, whatever the outcome.
  - The markets still come from the transaction's `MarketLaunched` logs, so a multi-market launch missing both would register only its first pool.
- **Warnings that need a person.** A Classic graduation whose `Graduated.poolId` does not hash from the pool key it implies is logged, indexed with the id the event names, and reported to Sentry when `SENTRY_DSN` is set.
- **Approval from the factory.** A token counts as approved when its launch event has `customHook` false. Each hook the source has not seen gets an `indexer.hooks` row of kind `hookit` as it appears, so a hook added later needs no migration.
- **Classic state from `tokensSold`.** The Classic events carry no curve state. The source reads the curve's starting reserves, supply and graduation quote once, at the launch block, and derives every later state from the net tokens sold. Progress (`soldBps` and `progressBpsAfter`) is the net quote raised over the graduation quote, capped at 10,000 and 10,000 at the trade that graduates. `HktHolderDrop` moves the curve but is not a trade: its tokens are added to the tokens sold and no event is written.
- **Trader.** The trader is the transaction's sender, read with one block fetch per block that holds Hookit logs. The dev-buy swap of a Master launch takes the buyer named by `DevBuyExecuted`, because the launch's creator can be a payout contract that does not send the transaction.
- **The hook's own swaps update state only.** A swap whose sender is its pool's own hook is a buyback. The `v4` source applies it to the pool's price and liquidity but writes no `launchpad.swap` event or trade, so a user's buy is not counted again. Swaps by the protocol's buyback contract are events, with that contract as their trader.
- **Burns lower supply.** For Hookit tokens the burn filter also takes transfers to the zero address, in the same request, and each one lowers the cached supply of a Hookit token that trades in a pool. A `total_supply_block` guards against counting a burn that is already in a supply read, and a process that starts following a token reads its supply again at the span's read block. Other launchpads are unaffected: Tsunami's vault inventory is already left out of its supply, and ink.fun's graduation burn is in the supply read at migration.
- **Range-aware liquidity.** For a pool with a tick range (a Master pool), `quoteLiquidity` is the quote amount inside that range, computed from the in-range liquidity and the price clamped to the range, so a price outside the range leaves one side at zero. Swaps in such a pool also carry the optional `tokenLiquidity`, the token amount inside the range. Pools without a tick range (InkyPump, ink.fun, Tsunami and graduated Classic pools) keep the full-range formula and carry no `tokenLiquidity`.
- **Ath per pool.** For a token with more than one market the all-time-high market cap is kept for each pool, because the pools' quote currencies differ. A token with one market keeps one ath.
- **Metadata from `ipfs://` and inline JSON.** A launch's metadata URI is read from the token.
  - A `data:application/json;base64,` URI of at most 8,192 characters is decoded in process. An `ipfs://` URI is fetched through `HOOKIT_IPFS_GATEWAY`. Any other URI leaves the launch without description, image and links.
  - The description is cut at 4,000 characters.
  - The image is kept only as an `https` URL or an `ipfs://` link served through the gateway.
  - A link is kept as written unless it carries a scheme other than `https:`, at most 2,048 characters.
  - JSON nested deeper than 8 levels is refused.
- **Amounts in the quote's own units.** Every amount, price, market cap and liquidity is in the quote currency's base units; nothing is scaled to 18 decimals.
- **Storage.** Migration 0018 adds the `hookit` hook kind, makes `target_raise` and `sale_supply` nullable, adds `total_supply_block` to tokens, adds `hook`, tick bounds and per-pool ath columns to pools, creates `hookit_curves` for the starting reserves and tokens sold of Classic curves, and inserts the seven known hooks.
- **Platform.** `hookit` is a platform in `INDEXER_SOURCES` (on by default) and a backfill name; it also turns on `v4-swaps`. A backfill beside `start` follows ADR 0038.

## Consequences

- A Hookit launch adds no `eth_getLogs` request. A block that holds Hookit logs adds one block fetch for senders. A launch block adds one multicall each for total supply, name and symbol, and metadata URI, plus one `launches(id)` read for a Classic launch and, for an `ipfs://` URI, one gateway fetch.
- A token's market cap uses its current supply, which falls as the token burns.
- Concentrated liquidity is valued with the launch's tick range; positions a hook adds later at other ranges are counted as if they shared it.
- A re-run over blocks already applied to a Classic curve leaves its trade rows as they are: the curve state is exact, and rows missing inside the range are not rewritten.
- A dev buy made while a backfill runs beside `start` can be written by the live process first, with the transaction's sender as trader; the first copy stands.
