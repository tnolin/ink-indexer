import { type Address, type Hash, type Hex, parseAbi, toEventSelector } from "viem"
import { CALAMARI_POOL_MANAGER } from "../tsunami/constants"
import { UNISWAP_V4_POOL_MANAGER } from "../v4/constants"

// The Sentry launchpad (sentry.trading). Not the error monitor of the same name.

export const SENTRYLAUNCHER_V4_FACTORY: Address = "0xcf44b151aee1ef69677f24caded4d2d61b0d45bd"
export const SENTRYLAUNCHER_V5_FACTORY: Address = "0x802ee2d4fd825075ca133d406214905033504314"
/** The block the V4 factory was deployed at. */
export const SENTRYLAUNCHER_START_BLOCK = 52_014_353n

/** The PoolManager each factory makes its pools in. */
export const SENTRYLAUNCHER_POOL_MANAGERS: Readonly<Record<Address, Address>> = {
  [SENTRYLAUNCHER_V4_FACTORY]: UNISWAP_V4_POOL_MANAGER,
  [SENTRYLAUNCHER_V5_FACTORY]: CALAMARI_POOL_MANAGER,
}

/** The contract that records how each V5 token's trade fee is shared. */
export const SENTRYLAUNCHER_FEE_SCHEDULE: Address = "0x279b9c78e9d2d64bae92f7eb0ff3519d958eff6c"
export const sentrylauncherFeeScheduleAbi = parseAbi([
  "function schedule(address token) view returns ((address recipient, uint256 bps, uint256 extra)[])",
])

/** Tokens Sentry lists that its factories did not launch: IKA and QWIRE, pooled in Uniswap's PoolManager. */
export const SENTRYLAUNCHER_DIRECT: readonly { token: Address; poolId: Hash; block: bigint }[] = [
  {
    token: "0x9fa192f485c2edbff420e068854b4d476d454fc7",
    poolId: "0x05432e228494db7191ccf373ec42c20dee39be5c155bc769d3195351a4b3dff2",
    block: 54_066_750n,
  },
  {
    token: "0xfddb101d08998fec888b69bd3b9dfe8dec99a28a",
    poolId: "0x6be848c50c4c77b0b92cf46118f70fee179962ca71a799a11f4a44cf12f6094b",
    block: 54_617_097n,
  },
]

export const SENTRYLAUNCHER_TOPICS = {
  tokenDeployed: toEventSelector("TokenDeployed(address,string,string,address,bytes32)"),
  launched: toEventSelector("Launched(address,address,address,bytes32)"),
  baseTokenAdded: toEventSelector("BaseTokenAdded(address,address)"),
  stockBaseTokenAdded: toEventSelector("StockBaseTokenAdded(address,address,address)"),
  baseTokenRemoved: toEventSelector("BaseTokenRemoved(address)"),
  // The V5 factory's source is not published; this is the topic it emits when it sets up a pair.
  v5PairSet: "0x5bbff5bb4a3adc86fb66538d82eae1c716daa0d2d19dc7d1d71e8cce7da30636" as Hex,
  upgraded: toEventSelector("Upgraded(address)"),
} as const
export const SENTRYLAUNCHER_LOG_TOPICS: Hex[] = Object.values(SENTRYLAUNCHER_TOPICS)
