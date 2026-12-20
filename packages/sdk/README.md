# @ink-indexer/sdk

Decoders, curve and pool math, and state readers for Ink launchpads and NFT marketplaces. Works with any [viem](https://viem.sh) client. MIT licensed.

## Decoders

Each decoder takes a log and returns a typed event.

| Platform | Decoder |
| --- | --- |
| Hookit.fun | `decodeHookitLog` |
| Sentry | `decodeSentrylauncherLog` |
| OpenSea | `decodeOrderFulfilled`, `decodeSeaDropLog` |
| NFTX | `decodeNftxLog`, `decodeCcaLog` |
| Chimera | `decodeChimeraCampaign` |
| Tsunami | `decodeTsunamiLog` |
| ink.fun | `decodeInkfunLog` |
| InkyPump | `decodeLog` |
| NFT mints and transfers | `decodeNftTransfers` |
| Uniswap v4 swaps | `decodeSwap` |

Contract addresses and event topics are exported as constants, such as `HOOKIT_MASTER_FACTORIES` and `HOOKIT_LOG_TOPICS`.

## Example

[`examples/decode-launches.ts`](../../examples/decode-launches.ts) prints recent Sentry launches:

```sh
pnpm tsx examples/decode-launches.ts
```
