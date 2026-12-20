# 0055. NFT listing events are kept for 48 hours

Date: 2026-12-21
Status: Accepted

## Context

`nft.listing` rows are about 8 million of the 8.2 million rows in `indexer.events` on a busy deployment, and they were never deleted. No reader needs an old listing: the reader that follows events by id skips NFT events that are old when it reads them, and no query reads an earlier listing.

## Decision

- The daily prune (03:30 UTC) deletes `nft.listing` rows of `indexer.events` whose `created_at` is more than 48 hours ago.
- No other event type is deleted.
- `nft_listing_state` keeps its own rule: a row is deleted when its listing expires.
- There is no new index and no setting.

## Consequences

- A listing row lives between 48 and 72 hours.
- A reader that stops for more than 48 hours does not receive the listings written before that.
- A backfill over an older span writes its listings again with new ids, and the next prune deletes them.
- A delete does not shrink the table file. `vacuum full indexer.events` returns the space to the disk and locks the table while it runs.
