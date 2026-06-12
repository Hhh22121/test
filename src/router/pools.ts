/**
 * pools.ts — static pool universe for the local router.
 *
 * NOTE: The USDT/USDC pool (last entry) can never sit on a bot-token path because
 * USDT touches exactly one pool and paths cannot repeat pools.  It stays in the
 * universe as a decode / fixture target only.  A later "unused pool" routability
 * log that mentions it is EXPECTED, not a bug.
 *
 * A/B (X/Y) order, feeRate and tickSpacing below were VERIFIED against live
 * on-chain type params / fields by scripts/smoke-pools.ts (2026-06-12).
 */

import { TOKENS } from "../config.ts";

// ---------------------------------------------------------------------------
// Shared on-chain IDs (verbatim)
// ---------------------------------------------------------------------------

export const IDS = {
  CETUS_CLMM_PKG:        "0x1eabed72c53feb3805120a081dc15963c204dc8d091542592abaf7a35689b2fb",
  CETUS_INTEGRATE:       "0xb2db7142fa83210a7d78d9c12ac49c043b3cbbd482224fea6e3da00aa5a5ae2d",
  CETUS_GLOBAL_CONFIG:   "0xdaa46292632c3c4d8f31f23ea0f9b36a28ff3677e9684980e4438403a67a3d8f",
  FLOWX_V2_PKG:          "0xba153169476e8c3114962261d1edc70de5ad9781b83cc617ecc8c1923191cae0",
  FLOWX_V2_CONTAINER:    "0xb65dcbf63fd3ad5d0ebfbf334780dc9f785eff38a4459e37ab08fa79576ee511",
  FLOWX_V2_PAIRS_BAG:    "0xd15e209f5a250d6055c264975fee57ec09bf9d6acdda3b5f866f76023d1563e6",
  FLOWX_V3_PKG_CALL:     "0xde2c47eb0da8c74e4d0f6a220c41619681221b9c2590518095f0f0c2d3f3c772",
  FLOWX_V3_PKG_TYPES:    "0x25929e7f29e0a30eb4e692952ba1b5b65a3a4d65ab5f2a32e1ba3edcb587f26d",
  FLOWX_V3_POOL_REGISTRY:"0x27565d24a4cd51127ac90e4074a841bbe356cca7bf5759ddc14a975be1632abc",
  FLOWX_V3_VERSIONED:    "0x67624a1533b5aff5d0dfcf5e598684350efd38134d2d245f475524c03a64e656",
  CLOCK:                 "0x6",
  MIN_SQRT_PRICE:        4295048016n,
  MAX_SQRT_PRICE:        79226673515401279992447579055n,
  CETUS_TICK_BOUND:      443636,
} as const;

// ---------------------------------------------------------------------------
// USDT coin type — read live from the FlowX v3 USDT/USDC pool's type params
// (sui_getObject on 0x6cb1...ea9b, 2026-06-12)
// ---------------------------------------------------------------------------

export const USDT_TYPE =
  "0x375f70cf2ae4c00bf37117d0c85a2c71545e6ee05c4a5c7d282cd66a4504b068::usdt::USDT";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type DexType = "cetus" | "flowx_v2" | "flowx_v3";

export interface RouterPool {
  poolId:       string;
  dex:          DexType;
  coinA:        string;  // full coin type
  coinB:        string;  // full coin type
  feeRate:      bigint;
  feeDenom:     bigint;
  tickSpacing?: number;  // CLMM only; verified live by scripts/smoke-pools.ts
}

// ---------------------------------------------------------------------------
// Pool universe (12 pools)
// feeDenom: cetus & flowx_v3 → 1_000_000n; flowx_v2 → 10_000n
// ---------------------------------------------------------------------------

export const ROUTER_POOLS: RouterPool[] = [
  // --- Cetus: USDC/SUI ---
  {
    poolId:   "0xb8d7d9e66a60c239e7a60110efcf8de6c705580ed924d0dde141f4a0e2c90105",
    dex:      "cetus",
    coinA:    TOKENS.USDC.type,
    coinB:    TOKENS.SUI.type,
    feeRate:  2500n,
    feeDenom: 1_000_000n,
    tickSpacing: 60,
  },
  {
    poolId:   "0x51e883ba7c0b566a26cbc8a94cd33eb0abd418a77cc1e60ad22fd9b1f29cd2ab",
    dex:      "cetus",
    coinA:    TOKENS.USDC.type,
    coinB:    TOKENS.SUI.type,
    feeRate:  500n,
    feeDenom: 1_000_000n,
    tickSpacing: 10,
  },
  // --- Cetus: DEEP/SUI ---
  {
    poolId:   "0xe01243f37f712ef87e556afb9b1d03d0fae13f96d324ec912daffc339dfdcbd2",
    dex:      "cetus",
    coinA:    TOKENS.DEEP.type,
    coinB:    TOKENS.SUI.type,
    feeRate:  2500n,
    feeDenom: 1_000_000n,
    tickSpacing: 60,
  },
  {
    poolId:   "0xd978d331772a5b90d5a4781e1232d18afd12019d0c35db79e3674beeda8f9126",
    dex:      "cetus",
    coinA:    TOKENS.DEEP.type,
    coinB:    TOKENS.SUI.type,
    feeRate:  500n,
    feeDenom: 1_000_000n,
    tickSpacing: 10,
  },
  // --- Cetus: DEEP/USDC ---
  {
    poolId:   "0xa2f4e24dc234cf024bae1bd5b1275ab5bdc7c28dd1ec84dd98c2d012bbd315f0",
    dex:      "cetus",
    coinA:    TOKENS.DEEP.type,
    coinB:    TOKENS.USDC.type,
    feeRate:  500n,
    feeDenom: 1_000_000n,
    tickSpacing: 10,
  },
  // --- Cetus: WAL/SUI ---
  {
    poolId:   "0x72f5c6eef73d77de271886219a2543e7c29a33de19a6c69c5cf1899f729c3f17",
    dex:      "cetus",
    coinA:    TOKENS.WAL.type,
    coinB:    TOKENS.SUI.type,
    feeRate:  2500n,
    feeDenom: 1_000_000n,
    tickSpacing: 60,
  },
  {
    poolId:   "0xf4238fa592c9ed7f148fd091cb2c4147cb15ad81b797115ce42971923ebf6e4c",
    dex:      "cetus",
    coinA:    TOKENS.WAL.type,
    coinB:    TOKENS.SUI.type,
    feeRate:  500n,
    feeDenom: 1_000_000n,
    tickSpacing: 10,
  },
  // --- Cetus: IKA/SUI ---
  {
    poolId:   "0xc23e7e8a74f0b18af4dfb7c3280e2a56916ec4d41e14416f85184a8aab6b7789",
    dex:      "cetus",
    coinA:    TOKENS.IKA.type,
    coinB:    TOKENS.SUI.type,
    feeRate:  2000n,
    feeDenom: 1_000_000n,
    tickSpacing: 40,
  },
  // --- Cetus: NS/SUI ---
  {
    poolId:   "0x763f63cbada3a932c46972c6c6dcf1abd8a9a73331908a1d7ef24c2232d85520",
    dex:      "cetus",
    coinA:    TOKENS.NS.type,
    coinB:    TOKENS.SUI.type,
    feeRate:  2500n,
    feeDenom: 1_000_000n,
    tickSpacing: 60,
  },
  // --- FlowX V2: SUI/USDC ---
  {
    poolId:   "0x8eba28d4fef9750f52baaaed896d096b0765973ca6c8f193870236b5451a413c",
    dex:      "flowx_v2",
    coinA:    TOKENS.SUI.type,
    coinB:    TOKENS.USDC.type,
    feeRate:  30n,
    feeDenom: 10_000n,
  },
  // --- FlowX V3: SUI/USDC ---
  {
    poolId:   "0x325239132e2b619147c00052986461cea02815172ea9d000c58e68484f514a90",
    dex:      "flowx_v3",
    coinA:    TOKENS.SUI.type,
    coinB:    TOKENS.USDC.type,
    feeRate:  3000n,
    feeDenom: 1_000_000n,
    tickSpacing: 60,
  },
  // --- FlowX V3: USDT/USDC (coin type + fee read live; swap_fee_rate = 10) ---
  // NOTE: This pool never sits on a bot-token path; see module-level comment.
  {
    poolId:   "0x6cb109e1cc06eaa305f8fc4a6af2239d9f271e8031df0bd7da5587a8d186ea9b",
    dex:      "flowx_v3",
    coinA:    USDT_TYPE,
    coinB:    TOKENS.USDC.type,
    feeRate:  10n,
    feeDenom: 1_000_000n,
    tickSpacing: 1,
  },
];
