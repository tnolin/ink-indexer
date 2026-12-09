-- Chimera tokens trade from their launch in a Uniswap v4 pool whose hook is ChimeraHook404.
alter table indexer.hooks drop constraint hooks_kind_check;
alter table indexer.hooks add constraint hooks_kind_check
  check (kind in ('native', 'xstocks', 'inkfun', 'tsunami', 'hookit', 'chimera'));

-- tokens.hook references indexer.hooks. Every Chimera pool is quoted in WETH.
insert into indexer.hooks (address, launchpad, kind, abi_family, quote_asset, quote_decimals, discovered_block)
values ('0x2eebd90bf253a27961624762f73eee1409c52dcc', 'chimera', 'chimera', 'chimera',
        '0x4200000000000000000000000000000000000006', 18, 57217317)
on conflict do nothing;
