import { describe, expect, test } from "bun:test";
import { enumeratePaths, type Hop } from "../router/graph.ts";
import { type RouterPool } from "../router/pools.ts";
import { ROUTER_POOLS } from "../router/pools.ts";
import { TOKENS } from "../config.ts";

// ---------------------------------------------------------------------------
// Synthetic pool universe for unit tests
// ---------------------------------------------------------------------------
// Token names (short handles, not real types):
//   A, B, C, D, E
//
// Pool layout:
//   p_AB:  A <-> B   (direct)
//   p_BC:  B <-> C   (2-hop A->B->C)
//   p_CD:  C <-> D   (3-hop A->B->C->D)
//   p_DE:  D <-> E   (4-hop — exceeds maxHops=3)
//   p_AC:  A <-> C   (direct shortcut for "both directions" test)
//   p_AD:  A <-> D   (direct, separate from p_AB/p_BC/p_CD chain)

function makePool(id: string, coinA: string, coinB: string): RouterPool {
  return {
    poolId: id,
    dex: "cetus",
    coinA,
    coinB,
    feeRate: 500n,
    feeDenom: 1_000_000n,
  };
}

const A = "token::A";
const B = "token::B";
const C = "token::C";
const D = "token::D";
const E = "token::E";

const p_AB = makePool("pool-ab", A, B);
const p_BC = makePool("pool-bc", B, C);
const p_CD = makePool("pool-cd", C, D);
const p_DE = makePool("pool-de", D, E);
const p_AC = makePool("pool-ac", A, C);
const p_AD = makePool("pool-ad", A, D);

// Full synthetic universe
const UNIVERSE: RouterPool[] = [p_AB, p_BC, p_CD, p_DE, p_AC, p_AD];

// ---------------------------------------------------------------------------
// Helper: extract token sequence from a path
// ---------------------------------------------------------------------------
function tokenSequence(hops: Hop[]): string[] {
  if (hops.length === 0) return [];
  const tokens: string[] = [];
  tokens.push(hops[0].aToB ? hops[0].pool.coinA : hops[0].pool.coinB);
  for (const hop of hops) {
    tokens.push(hop.aToB ? hop.pool.coinB : hop.pool.coinA);
  }
  return tokens;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("enumeratePaths — synthetic universe", () => {
  test("direct path found (1 hop A→B)", () => {
    const paths = enumeratePaths(UNIVERSE, A, B);
    expect(paths.length).toBeGreaterThan(0);
    // At least one path is a single hop
    const directPaths = paths.filter((p) => p.length === 1);
    expect(directPaths.length).toBeGreaterThan(0);
    const direct = directPaths[0];
    expect(direct[0].pool.poolId).toBe("pool-ab");
    expect(direct[0].aToB).toBe(true);
  });

  test("direct path B→A (reverse direction, aToB=false)", () => {
    const paths = enumeratePaths(UNIVERSE, B, A);
    const directPaths = paths.filter((p) => p.length === 1);
    expect(directPaths.length).toBeGreaterThan(0);
    const direct = directPaths[0];
    expect(direct[0].pool.poolId).toBe("pool-ab");
    expect(direct[0].aToB).toBe(false);
  });

  test("2-hop path via intermediate (A→B→C)", () => {
    const paths = enumeratePaths([p_AB, p_BC], A, C);
    expect(paths.length).toBeGreaterThan(0);
    const twoHopPaths = paths.filter((p) => p.length === 2);
    expect(twoHopPaths.length).toBeGreaterThan(0);
    const seq = tokenSequence(twoHopPaths[0]);
    expect(seq[0]).toBe(A);
    expect(seq[1]).toBe(B);
    expect(seq[2]).toBe(C);
  });

  test("3-hop path (A→B→C→D)", () => {
    const paths = enumeratePaths([p_AB, p_BC, p_CD], A, D);
    const threeHopPaths = paths.filter((p) => p.length === 3);
    expect(threeHopPaths.length).toBeGreaterThan(0);
    const seq = tokenSequence(threeHopPaths[0]);
    expect(seq).toEqual([A, B, C, D]);
  });

  test("no path → empty array", () => {
    // E only connects to D; A cannot reach E with just p_AB
    const paths = enumeratePaths([p_AB], A, E);
    expect(paths).toEqual([]);
  });

  test("paths longer than maxHops are excluded", () => {
    // A→B→C→D→E is 4 hops; maxHops=3 should exclude it
    const paths = enumeratePaths([p_AB, p_BC, p_CD, p_DE], A, E, 3);
    expect(paths).toEqual([]);
  });

  test("maxHops=4 allows the 4-hop path", () => {
    const paths = enumeratePaths([p_AB, p_BC, p_CD, p_DE], A, E, 4);
    const fourHopPaths = paths.filter((p) => p.length === 4);
    expect(fourHopPaths.length).toBeGreaterThan(0);
  });

  test("does not revisit tokens (no cycle A→B→A would not count as a valid path to A)", () => {
    // With p_AB and p_BC, ask for A→A — expect no paths returned that cycle
    const paths = enumeratePaths([p_AB, p_BC], A, A);
    // Either empty or (if direct self-loop allowed — it should not be) empty
    // The DFS must not revisit tokens, so no path should exist from A back to A
    expect(paths).toEqual([]);
  });

  test("does not repeat pools in a path", () => {
    // All returned paths have distinct pool IDs
    const paths = enumeratePaths(UNIVERSE, A, D);
    for (const path of paths) {
      const poolIds = path.map((h) => h.pool.poolId);
      const unique = new Set(poolIds);
      expect(unique.size).toBe(poolIds.length);
    }
  });

  test("both directions of same pool usable in different paths", () => {
    // p_AC: A <-> C
    // Path A→C uses aToB=true; path C→A uses aToB=false
    const pathsAC = enumeratePaths([p_AC], A, C);
    const pathsCA = enumeratePaths([p_AC], C, A);

    expect(pathsAC.length).toBeGreaterThan(0);
    expect(pathsAC[0][0].aToB).toBe(true);

    expect(pathsCA.length).toBeGreaterThan(0);
    expect(pathsCA[0][0].aToB).toBe(false);
  });

  test("multiple paths returned when available", () => {
    // A→C: direct via p_AC, and via p_AB+p_BC
    const paths = enumeratePaths([p_AB, p_BC, p_AC], A, C);
    expect(paths.length).toBeGreaterThanOrEqual(2);
    const lengths = paths.map((p) => p.length).sort();
    expect(lengths).toContain(1); // direct
    expect(lengths).toContain(2); // 2-hop
  });
});

// ---------------------------------------------------------------------------
// Integration test: real ROUTER_POOLS
// ---------------------------------------------------------------------------

describe("enumeratePaths — real ROUTER_POOLS", () => {
  test("WAL→USDC includes at least one 2-hop path via SUI (cetus pools)", () => {
    const paths = enumeratePaths(ROUTER_POOLS, TOKENS.WAL.type, TOKENS.USDC.type);
    expect(paths.length).toBeGreaterThan(0);

    // Find a path that goes WAL → SUI → USDC
    const walSuiUsdc = paths.find((hops) => {
      const seq = tokenSequence(hops);
      return (
        seq[0] === TOKENS.WAL.type &&
        seq.includes(TOKENS.SUI.type) &&
        seq[seq.length - 1] === TOKENS.USDC.type &&
        hops.length === 2
      );
    });
    expect(walSuiUsdc).toBeDefined();
  });

  test("WAL→USDC: no path touches SEND", () => {
    const paths = enumeratePaths(ROUTER_POOLS, TOKENS.WAL.type, TOKENS.USDC.type);
    for (const hops of paths) {
      const seq = tokenSequence(hops);
      expect(seq.includes(TOKENS.SEND.type)).toBe(false);
    }
  });

  test("WAL→USDC paths use cetus pools for the SUI leg", () => {
    const paths = enumeratePaths(ROUTER_POOLS, TOKENS.WAL.type, TOKENS.USDC.type);
    // Verify cetus pools appear in paths (WAL/SUI is cetus-only)
    const hasCetus = paths.some((hops) => hops.some((h) => h.pool.dex === "cetus"));
    expect(hasCetus).toBe(true);
  });

  test("no path length exceeds maxHops=3 (default)", () => {
    const paths = enumeratePaths(ROUTER_POOLS, TOKENS.WAL.type, TOKENS.USDC.type);
    for (const p of paths) {
      expect(p.length).toBeLessThanOrEqual(3);
    }
  });
});
