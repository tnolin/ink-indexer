-- Sentry launchpad (sentry.trading) tokens trade from their launch in Uniswap v4 pools. Its hooks
-- are added as their launches appear.
alter table indexer.hooks drop constraint hooks_kind_check;
alter table indexer.hooks add constraint hooks_kind_check
  check (kind in ('native', 'xstocks', 'inkfun', 'tsunami', 'hookit', 'chimera', 'sentrylauncher'));
