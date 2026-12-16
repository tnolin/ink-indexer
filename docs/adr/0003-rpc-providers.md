# 0003. A primary RPC provider with Ink public endpoints as failover

Date: 2026-10-02
Status: Accepted

## Context

The indexer needs WebSocket subscriptions on Ink mainnet. [Ink's RPC docs](https://docs.inkonchain.com/tools/rpc) list several providers with WebSocket support.

## Decision

Use one RPC provider's WebSocket endpoint as the primary endpoint and Ink's two public endpoints as failover, behind one transport that rotates on errors.

## Consequences

- Free to start.
- Failover is built in from v0.
- RPC is the cost line most likely to grow; a paid tier is the first upgrade.
