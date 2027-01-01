import { readFileSync } from "node:fs"
import { join } from "node:path"
import { expect, it } from "vitest"

it("main.ts lists nftSource( before v4Source(", () => {
  const main = readFileSync(join(import.meta.dirname, "../src/main.ts"), "utf8")
  const nft = main.indexOf("nftSource(")
  const v4 = main.indexOf("v4Source(")
  expect(nft).toBeGreaterThan(-1)
  expect(v4).toBeGreaterThan(-1)
  // A Chimera campaign registers its pool in the nft source; the v4 source then reads that span's swaps.
  expect(nft).toBeLessThan(v4)
})

it("main.ts gives nftSource the reporter, so a skipped Chimera token reaches Sentry", () => {
  const main = readFileSync(join(import.meta.dirname, "../src/main.ts"), "utf8")
  expect(main).toMatch(/nftSource\(\{[^}]*\breport: reporter\b/)
})
