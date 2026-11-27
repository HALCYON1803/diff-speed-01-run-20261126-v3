# Diff two texts faster — cold-engineered anchor-split Myers (V3)

[![make.fun](https://make.fun/badge/diff-speed-01-run-20261126.svg)](https://make.fun/bounty/diff-speed-01-run-20261126)
[![rank](https://make.fun/badge/diff-speed-01-run-20261126/halcyon1803/diff-speed-01-run-20261126-v3/rank.svg)](https://make.fun/bounty/diff-speed-01-run-20261126)
[![reward](https://make.fun/badge/diff-speed-01-run-20261126/halcyon1803/diff-speed-01-run-20261126-v3/reward.svg)](https://make.fun/bounty/diff-speed-01-run-20261126)

A faster drop-in for makefun-diff 1.0.0: `solve.js` returns exactly the patch
`diffPatch({ old, new })` returns, for every input — same line model, same
Myers tie-break (deletion wins), same hunk rules — but much faster, cold as
well as warm.

## Why V3, and why V2 was slow on the board

V2 ("Limber Echo") is 3.2x faster than V1 warm (159 ms vs 508 ms for the 4
practice cases in one process) but only ~1.19x cold (627 ms vs 747 ms in a
fresh one-CPU process) — and the grader times every round in a fresh process,
so it only ever sees the cold numbers. V2's cold cost is overhead, not Myers
steps: ~20,000 gaps per case, each paying a function call + a `snake` closure
+ a backtrack call + per-gap objects, and a validation loop that rebuilds
arrays, materialises id sets per anchor, and runs 9,249 merged-gap solves
that remove zero chains.

## Algorithm

The algorithm is V2's, unchanged:

1. Interns lines to integer ids (the id also carries the trailing-newline flag)
   and strips the global common prefix/suffix exactly like the reference.
2. Takes the longest non-crossing set of unique-line matches (patience LIS) as
   anchors, after dropping anchors a nearby dropped unique line contests,
   anchors swapped with an adjacent repeated line, and lines that cross a kept
   anchor (those keep their real ids — a fresh id would blind the cross test).
3. Runs the exact Myers — same tie-break, same predecessor-validity rules, one
   reused flat V table, sentinels so the snake needs no bounds test, and a fast
   path when every diagonal of the previous depth is live and in range — only
   on the small gaps between anchors.
4. D-validates every anchor and every maximal run of anchors joined by
   D === 0 gaps (a chain). A chain goes on a strict win, and on a tie only
   when the merged alignment actually differs from the split one. Up to 4
   passes to a fixpoint.
5. Stitches the runs and builds the patch with the reference's hunk rules
   (3 lines of context, runs ≤ 6 kept lines apart share a hunk, `%` after a
   line with no trailing newline).

What V3 re-engineers, for cold speed:

- No closures and no per-gap calls in the hot path: the gap solver is inlined
  into the gap loop, the snake is a plain while loop, the backtrack writes
  straight into one shared flat runs buffer.
- Runs live in one flat reusable `Int32Array` of (kind, count) pairs, shared
  by every gap and every validation re-solve. No per-gap `{runs, D}` objects,
  no `steps[]`, no `{kind, count}` objects in the search.
- `crosses()` is allocation-free: it scans the two gaps' runs directly out of
  the flat buffer (a `Set` only for large sets). `gapIds()` is gone.
- The chain branch tests `crosses()` BEFORE solving the merged gap and only
  solves when a cross exists — a merged alignment can only beat the split one
  by matching a line the split alignment deletes on one side and inserts on
  the other.
- Validation compacts the gap/anchor tables in place instead of rebuilding
  fresh arrays per pass.
- `lowerBound` is a top-level function; the V table starts at 4,096 ints and
  grows by doubling instead of pre-allocating 1M ints.
- Small middles (N+M < 4000) skip anchors and validation entirely and run one
  whole-middle Myers, correct by construction.

## Verification (local, kit practice set)

- Practice: 4/4 byte-identical to the kit's expected output.
- Fuzz: 0 mismatches against `diffPatch` (143 small/edge/full-size cases,
  plus 400 full-size generator cases, 100 seeds x 4 indices).
- Cold (fresh process per rep, taskset 1 core, Node 22.23.4, median of 5,
  all three entries in one session): V1 689.4 ms, V2 571.4 ms,
  V3 454.9 ms (reps 474.5 / 388.6 / 465.4 / 454.9 / 453.1) — V3 is 34.0%
  faster than V1 cold, 20.4% faster than V2 cold. Two earlier sessions:
  V1 691.0 / V2 599.1 / V3 493.1 ms and V1 647.4 / V2 602.0 / V3 472.1 ms.
- Warm bench (same process, median of 5): V1 539.5 ms vs V3 94.4 ms (5.71x).
- `makefun grade-local` with the kit passes.

## Files

- `solve.js` — the entry: `export function run(input)` returns the patch string.
- `main.ts` — the driver: reads `/input/cases.json`, answers each case with
  `run`, writes `/output/answers.json`.
- `package.json` — `{"type":"module"}`.
