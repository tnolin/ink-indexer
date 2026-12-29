-- Hourly price and volume of every Uniswap v4 pool, and daily NFT totals. Every statement adds a
-- table, index or view; the one insert reads the stored `nft.stats` events.

-- Every pool either PoolManager has created, from `Initialize`.
create table indexer.v4_pools (
  manager text not null,
  pool_id text not null,
  currency0 text not null,
  currency1 text not null,
  hook text not null,
  block bigint not null,
  primary key (manager, pool_id)
);
create index v4_pools_block on indexer.v4_pools (block);

-- Swaps not yet rolled into an hour. `hour` counts hours since the Unix epoch.
create table indexer.v4_swaps (
  block bigint not null,
  log_index int not null,
  hour int not null,
  manager text not null,
  pool_id text not null,
  sender text not null,
  amount0 numeric(39, 0) not null,
  amount1 numeric(39, 0) not null,
  sqrt_price_x96 numeric(49, 0) not null,
  primary key (block, log_index)
);
create index v4_swaps_hour on indexer.v4_swaps (hour);
create index v4_swaps_pool on indexer.v4_swaps (manager, pool_id);

-- The block ranges whose swaps have been read: disjoint and not adjacent.
create table indexer.v4_covered (
  from_block bigint primary key,
  to_block bigint not null
);

-- Hours already rolled up.
create table indexer.v4_hours_done (hour int primary key);

-- `zero_for_one` swaps pay currency0 and receive currency1; `one_for_zero` the other way. A swap
-- the pool's own hook sends moves the price and is not counted.
create table indexer.v4_pool_hours (
  manager text not null,
  pool_id text not null,
  hour timestamptz not null,
  open numeric(49, 0) not null,
  high numeric(49, 0) not null,
  low numeric(49, 0) not null,
  close numeric(49, 0) not null,
  zero_for_one_swaps int not null,
  zero_for_one_in numeric not null,
  zero_for_one_out numeric not null,
  one_for_zero_swaps int not null,
  one_for_zero_in numeric not null,
  one_for_zero_out numeric not null,
  primary key (manager, pool_id, hour)
);

-- The stored swaps of known pools, summed as `v4_pool_hours` rows.
create view indexer.v4_swap_hours as
select s.manager, s.pool_id, s.hour,
  (array_agg(s.sqrt_price_x96 order by s.block, s.log_index))[1] as open,
  max(s.sqrt_price_x96) as high,
  min(s.sqrt_price_x96) as low,
  (array_agg(s.sqrt_price_x96 order by s.block desc, s.log_index desc))[1] as close,
  (count(*) filter (where t.zf))::int as zero_for_one_swaps,
  coalesce(sum(-s.amount0) filter (where t.zf), 0) as zero_for_one_in,
  coalesce(sum(s.amount1) filter (where t.zf), 0) as zero_for_one_out,
  (count(*) filter (where not t.zf))::int as one_for_zero_swaps,
  coalesce(sum(-s.amount1) filter (where not t.zf), 0) as one_for_zero_in,
  coalesce(sum(s.amount0) filter (where not t.zf), 0) as one_for_zero_out
from indexer.v4_swaps s
join indexer.v4_pools p on p.manager = s.manager and p.pool_id = s.pool_id
-- `zf` is null for a swap that is not a trade, so neither filter takes it.
cross join lateral (
  select case
    when s.sender = p.hook or (s.amount0 = 0 and s.amount1 = 0) then null
    else s.amount0 < 0 or s.amount1 > 0
  end as zf
) t
group by s.manager, s.pool_id, s.hour;

-- Written hours and the ones still being collected, the current hour included.
create view indexer.v4_pool_hours_all as
select * from indexer.v4_pool_hours
union all
select manager, pool_id, to_timestamp(hour * 3600::bigint), open, high, low, close,
  zero_for_one_swaps, zero_for_one_in, zero_for_one_out,
  one_for_zero_swaps, one_for_zero_in, one_for_zero_out
from indexer.v4_swap_hours;

-- One row per NFT collection and UTC day, kept for good.
create table indexer.nft_days (
  contract text not null,
  day date not null,
  floor_wei numeric(78, 0),
  owners int,
  listed_count int,
  listed_capped bool,
  total_supply numeric(78, 0),
  -- Null when the day's mint rows are not all stored.
  mints numeric(78, 0),
  primary key (contract, day)
);

-- Past days from the `nft.stats` events: the last known value of each column. An owner count of 0
-- stands for an unknown one.
insert into indexer.nft_days (contract, day, floor_wei, owners, listed_count, listed_capped, total_supply)
select contract, day,
  (array_agg(floor_wei order by at desc, id desc) filter (where floor_wei is not null))[1],
  (array_agg(owners order by at desc, id desc) filter (where owners is not null))[1],
  (array_agg(listed_count order by at desc, id desc) filter (where listed_count is not null))[1],
  (array_agg(listed_capped order by at desc, id desc) filter (where listed_count is not null))[1],
  (array_agg(total_supply order by at desc, id desc) filter (where total_supply is not null))[1]
from (
  select id, entity as contract,
    (payload->>'blockTimestamp')::bigint as at,
    (to_timestamp((payload->>'blockTimestamp')::bigint) at time zone 'utc')::date as day,
    (payload->>'floorWei')::numeric as floor_wei,
    nullif((payload->>'owners')::int, 0) as owners,
    (payload->>'listedCount')::int as listed_count,
    (payload->>'listedCapped')::bool as listed_capped,
    (payload->>'totalSupply')::numeric as total_supply
  from indexer.events
  where type = 'nft.stats'
) e
where day < (now() at time zone 'utc')::date
group by contract, day;
