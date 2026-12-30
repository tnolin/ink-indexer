# AGENTS.md

## Layout

- `packages/events`: typed event schema (MIT). The public contract for anything reading `indexer.events`.
- `packages/sdk`: decoders, curve math, event builders and multicall readers (MIT). No database code.
- `packages/db`: SQL migrations and the postgres.js connection (AGPL).
- `apps/indexer`: the ingestion loop, RPC routing and the per-protocol sources in `src/sources/` (AGPL).
- `docs/adr`: dated decision records. Read them before changing behaviour they cover.

## Conventions

- `shortcut:` comments mark deliberate simplifications. Each names its limit and the upgrade path. Search for `shortcut:` before scaling a part of the system.

## Writing style

- Write for outside developers. Use plain technical wording: name the exact thing and what it does.
- No metaphors or figures of speech (a check "reports", not "catches"; a range is "doubled", not "regrown"; an endpoint is "suspended", not "benched").
- No first person in docs or comments; say "MAKO", "the indexer" or "the source".
- Comments explain why the code works as it does. Do not restate what the code says, and do not record how a change came about.
- Commit messages and PR titles are short and conventional: `type(scope): what changed`, under about 60 characters.
- CHANGELOG entries say what changed for someone using the project, one change per line, in plain words.
- Docs state what the project does, not what it is not or how it compares.
- Prefer a list or a table to a paragraph longer than about five sentences.

## Commands

- `pnpm test`: all tests. A throwaway Postgres starts automatically unless `TEST_DATABASE_URL` is set (the tests create four databases named after it, `<name>_1` to `<name>_4`, and drop the `indexer` schema in them, so the database user needs permission to create databases; `DATABASE_URL` is never used for tests).
- `pnpm lint`, `pnpm typecheck`, `pnpm format`.
- `pnpm db:dev`: persistent local Postgres in `.data/postgres`.
- `pnpm db:migrate`, `pnpm start`, `pnpm backfill --from <block> [--to <block>] [--sources inkypump,inkfun,tsunami,hookit,v4-swaps,v4-hours,v4-pools,nft-mints,nft-sales,nft-launches,nftx] [--block-reads <1-16>]` (default: every source, 4 block reads). A backfill can run beside `pnpm start` while its platform is not in `INDEXER_SOURCES` (ADR 0038); `--sources` names source groups, `INDEXER_SOURCES` names platforms.
- `pnpm nft:mark <contract> <real|filtered|continuous|drop|clear> [--max-supply <n>]`: a manual verdict, kind or max supply for a collection.
- `pnpm nft:auction <auction> <contract>`: link a floor-token auction to a collection by hand.

## Adding an InkyPump hook

xStocks hooks are discovered on-chain. For a new native hook (the indexer logs "ignoring InkyPump-shaped event from an unknown contract" at its first launch):

1. Add it to `NATIVE_HOOKS` in `packages/sdk/src/inkypump/deployments.ts` with its ABI family and start block.
2. Capture one launch and one trade as fixtures (`pnpm tsx scripts/capture-fixture.ts <name> <tx>`) and add their names to `FIXTURES` in `packages/sdk/test/fixtures.ts`.
3. Release, stop `pnpm start`, run `pnpm backfill --from <start block>`, then start again.

## Adding an event source

1. Decoders and pure event builders go in `packages/sdk/src/<protocol>/`, tested against captured mainnet fixtures.
2. New event types go in `packages/events` (a new schema version if an existing shape changes).
3. Ingestion goes in `apps/indexer/src/sources/<protocol>/` as a `Source` (the interface in `apps/indexer/src/sources/source.ts`: `filters`, `process`, `write`, `prepareRollback`, `rollback`, `reload`), registered in `apps/indexer/src/main.ts`. A launchpad source that creates Uniswap v4 pools registers each one in the shared `PoolRegistry` (`apps/indexer/src/sources/pools.ts`); the `v4` source then indexes its swaps. Every source shares one cursor, one batch transaction and one rollback. New event types get a case in `entityOf`. If one log can yield several events, give each a distinct `sub`. If a backfill should pick the source's filters, add a name to `BACKFILL_SOURCES` in `source.ts`. Declare the source in `SOURCE_GROUPS` (its `name` is the key, its backfill groups the value), set `groups: SOURCE_GROUPS.<name>` on the source, and add a launchpad source to `LAUNCHPAD_SOURCES`. A source that follows only curves or collections it loaded earlier (so a launch inside a skipped span loses its later events) is added to `CURSOR_REPLAY_SOURCES` in `apps/indexer/src/quarantine.ts`, so its skip replays to the live cursor. When `process` cannot handle a log because a record an earlier span should have written is missing, throw `DependencyError` (`apps/indexer/src/errors.ts`).
4. Events with no transaction (marketplace data) go through `store.writeOffchain` (ADR 0018), never a direct insert.
5. Record the decision in a new ADR.

## Adding an NFTX contract or event

The NFTX source (`apps/indexer/src/sources/nftx/`) binds each contract to the logs it may emit: the topic lists in `constants.ts` name the topics the source reads, the decoder in `packages/sdk/src/nftx/decode.ts` decodes a log by its topic, and `emitterOk` in `sources/nftx/index.ts` checks that a decoded log came from the contract that emits its kind. NFTX pools are not registered in `PoolRegistry`: their prices come from the hook's `PoolStateUpdated` logs, and the `v4` source does not index their swaps. Add the address and topic there, decode it, then handle it in `sources/nftx/index.ts`. Prices are wei per NFT, computed by `packages/sdk/src/nftx/math.ts`; auction state that the contract updates lazily is read with `readAuctionCheckpoint`. Test against recorded transactions (`pnpm tsx scripts/capture-fixture.ts <name> <tx>`), not hand-built logs, except for cases no recorded transaction covers.
