# @ink-indexer/db

Postgres schema and migrations for ink-indexer. AGPL-3.0-only.

- `migrations/`: numbered SQL files applied in order. Never edit an applied migration; add a new file.
- `connect(url)`: a postgres.js connection that parses `int8` as `bigint`.
- `migrate(sql)`: applies pending migrations. Also available as `pnpm db:migrate`.

Everything lives in the `indexer` schema and can be rebuilt from the chain.

## Upgrading and rollback

`pnpm db:migrate` (and `pnpm start`) applies new migrations in order. Migration 0003 replaces the events table's `unique (tx_hash, log_index)` with `unique (tx_hash, log_index, sub)`. A binary from before 0003 inserts with `on conflict (tx_hash, log_index)`, which the table no longer has, so it cannot write events. Rolling the code back past 0003 needs the reverse migration first:

```sql
-- Logs that yielded several events keep their first row only.
delete from indexer.events e using indexer.events k
where e.tx_hash = k.tx_hash and e.log_index = k.log_index and e.sub > k.sub;
drop index indexer.events_type_entity_id;
alter table indexer.events drop constraint events_tx_hash_log_index_sub_key;
alter table indexer.events add unique (tx_hash, log_index);
alter table indexer.events drop column sub;
```
