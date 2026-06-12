/**
 * graph.ts — pure path enumeration over the RouterPool universe.
 *
 * API: enumeratePaths(pools, tokenIn, tokenOut, maxHops?)
 *   Returns all acyclic paths from tokenIn to tokenOut using at most maxHops
 *   pools. Each path is an array of Hop objects; aToB=true means we are
 *   swapping coinA→coinB of that pool, aToB=false means coinB→coinA.
 *
 * Constraints:
 *   - No repeated token in a path (acyclic).
 *   - No repeated pool in a path.
 *   - Path length (number of pools) <= maxHops (default 3).
 *
 * This module is intentionally pure: no RPC, no config, types-only import.
 */

import type { RouterPool } from "./pools.ts";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface Hop {
  pool:  RouterPool;
  aToB:  boolean;  // true = coinA→coinB, false = coinB→coinA
}

// ---------------------------------------------------------------------------
// enumeratePaths
// ---------------------------------------------------------------------------

export function enumeratePaths(
  pools:    RouterPool[],
  tokenIn:  string,
  tokenOut: string,
  maxHops:  number = 3,
): Hop[][] {
  const results: Hop[][] = [];

  // DFS state
  const pathHops: Hop[]     = [];
  const visitedTokens        = new Set<string>();
  const visitedPools         = new Set<string>();

  function dfs(currentToken: string): void {
    if (currentToken === tokenOut) {
      // Found a complete path — only record if we traversed at least one hop
      if (pathHops.length > 0) {
        results.push([...pathHops]);
      }
      return;
    }

    // Prune: already at max depth
    if (pathHops.length >= maxHops) return;

    for (const pool of pools) {
      if (visitedPools.has(pool.poolId)) continue;

      // Determine which direction (if any) the pool is traversable from currentToken
      let nextToken: string | null = null;
      let aToB: boolean = false;

      if (pool.coinA === currentToken) {
        nextToken = pool.coinB;
        aToB = true;
      } else if (pool.coinB === currentToken) {
        nextToken = pool.coinA;
        aToB = false;
      }

      if (nextToken === null) continue;       // pool doesn't connect
      if (visitedTokens.has(nextToken)) continue; // would create a cycle

      // Recurse
      visitedPools.add(pool.poolId);
      visitedTokens.add(nextToken);
      pathHops.push({ pool, aToB });

      dfs(nextToken);

      // Backtrack
      pathHops.pop();
      visitedTokens.delete(nextToken);
      visitedPools.delete(pool.poolId);
    }
  }

  visitedTokens.add(tokenIn);
  dfs(tokenIn);

  return results;
}
