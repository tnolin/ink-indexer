# Contributing

Outside pull requests open once our contributor license agreement (CLA) is in place. Until then, please open an issue to report a bug or suggest a change.

## Development

- Node 22.12 or later and pnpm 12.
- `pnpm install`, then `pnpm test`. Tests start a throwaway Postgres automatically, or use `TEST_DATABASE_URL` if set. The tests create four databases named after that one (`<name>_1` to `<name>_4`) and drop the `indexer` schema in them, so the database user needs permission to create databases. `DATABASE_URL` is never used for tests.
- `pnpm lint`, `pnpm typecheck` and `pnpm format`.

## Rules

- Write the failing test first.
- Conventional commit messages: `feat:`, `fix:`, `docs:`, `test:`, `chore:`, `ci:`, `refactor:`.
- CI (lint, typecheck, tests, secret scan) must pass before merge.
- Never commit secrets or `.env` files. `.env.example` lists every variable with an empty value.
- Record significant technical decisions as a dated ADR in `docs/adr/`.
- A release moves the `CHANGELOG.md` entries under Unreleased to a heading for its version, `## [indexer-vX.Y.Z] - YYYY-MM-DD`, before the tag is created.
- Minor versions (0.x.0) get a GitHub Release with highlights; patch versions are tagged and listed in the CHANGELOG.

## Writing style

- Write for outside developers. Use plain technical wording: name the exact thing and what it does.
- No metaphors or figures of speech (a check "reports", not "catches"; a range is "doubled", not "regrown"; an endpoint is "suspended", not "benched").
- No first person in docs or comments; say "MAKO", "the indexer" or "the source".
- Comments explain why the code works as it does. Do not restate what the code says, and do not record how a change came about.
- Commit messages and PR titles are short and conventional: `type(scope): what changed`, under about 60 characters.
- CHANGELOG entries say what changed for someone using the project, one change per line, in plain words.
- Docs state what the project does, not what it is not or how it compares.
- Prefer a list or a table to a paragraph longer than about five sentences.
