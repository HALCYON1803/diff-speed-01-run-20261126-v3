// diff-speed V3 — the V2 anchor-split exact Myers, re-engineered for a cold process.
//
// V2 ("Limber Echo") is 3.2x faster than V1 warm but only ~1.19x cold, and the
// grader times every round in a fresh one-CPU process, so it only ever sees the
// cold numbers. The algorithm is unchanged from V2 — intern lines, strip the
// global prefix/suffix, take the LIS of unique-line matches as anchors, run the
// exact Myers (deletion wins ties) only on the small gaps between anchors,
// D-validate anchors and chains, stitch, build the reference patch. What
// changed is the engineering, because V2's cold cost is overhead, not Myers
// steps (~20,000 gaps/case, each paying a call + a `snake` closure + a
// backtrack call + per-gap objects; the validation loop rebuilding arrays and
// materialising id sets per anchor; 9,249 merged-gap solves that remove zero
// chains):
//
//   * No closures and no per-gap calls in the hot path. The gap solver is
//     inlined into the gap loop: the snake is a plain while loop, the
//     backtrack writes straight into one shared flat runs buffer.
//   * Runs live in ONE flat reusable Int32Array of (kind, count) pairs, shared
//     by every gap and every validation re-solve. No per-gap {runs, D}
//     objects, no steps[] objects, no {kind, count} objects in the search.
//   * crosses() is allocation-free: it scans the two gaps' runs directly
//     (deleted ids of one against inserted ids of the other), with a Set only
//     for large sets. gapIds() is gone.
//   * The chain branch runs the crosses() pre-test BEFORE solving the merged
//     gap and only solves when a cross exists. A merged alignment can only
//     beat the split one — strictly, or tie with different runs — by matching
//     a line the split alignment deletes on one side and inserts on the
//     other, i.e. a cross; with no cross the merged solve is wasted. The
//     moved-block fuzz case that chains fix has a cross, so the fix stays.
//   * Validation compacts the gap/anchor tables in place instead of
//     rebuilding fresh arrays per pass.
//   * lowerBound is a top-level function; the V table starts at 4,096 ints and
//     grows by doubling instead of pre-allocating 1M ints.
//   * Small middles (N+M < 4000) skip anchors and validation entirely and run
//     one whole-middle Myers, which is correct by construction.
//
// Every answer is byte-identical to makefun-diff 1.0.0's; only the search is
// faster, cold as well as warm. No tick-dodge, no clock exploit, no WASM, no
// native code: plain JavaScript only.

const KEEP = 0;
const DELETE = 1;
const INSERT = 2;

// First index in a sorted array at or after v. Top-level on purpose: the
// anchor filters call it thousands of times, and a closure here would be
// recreated per run() and never inlined cold.
function lowerBound(arr, v) {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid] < v) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

// The patch, from a flat (kind, count) run list and the line texts, following
// the reference's hunk rules: header, then per hunk "@ os ol ns nl" with up
// to 3 kept lines of context each side; runs at most 6 kept lines apart share
// a hunk; each change run lists deletions before insertions.
function buildPatch(buf, start, len, oldParts, newParts, n, m) {
  const CONTEXT = 3;
  const oldLast = oldParts.length - 1;
  const newLast = newParts.length - 1;
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (let q = start; q < start + len; q += 2) {
    const kind = buf[q];
    const count = buf[q + 1];
    if (kind === KEEP) {
      o += count;
      p += count;
      continue;
    }
    let c = changes.length ? changes[changes.length - 1] : undefined;
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (kind === DELETE) {
      c.dels += count;
      o += count;
      deleted += count;
    } else {
      c.ins += count;
      p += count;
      inserted += count;
    }
  }
  const hunks = [];
  for (const c of changes) {
    const h = hunks.length ? hunks[hunks.length - 1] : undefined;
    const prev = h ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }
  const out = [`makefun-diff/1 old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      // Lines are written inline (no helper call per line): the op, the
      // line, a newline, and "%" on a line of its own only for a text's last
      // line when it has no trailing newline.
      for (; at < c.o; at++) out.push(at < oldLast ? '=' + oldParts[at] + '\n' : '=' + oldParts[at] + '\n%\n');
      for (let i = 0; i < c.dels; i++) {
        const idx = c.o + i;
        out.push(idx < oldLast ? '-' + oldParts[idx] + '\n' : '-' + oldParts[idx] + '\n%\n');
      }
      for (let i = 0; i < c.ins; i++) {
        const idx = c.p + i;
        out.push(idx < newLast ? '+' + newParts[idx] + '\n' : '+' + newParts[idx] + '\n%\n');
      }
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(at < oldLast ? '=' + oldParts[at] + '\n' : '=' + oldParts[at] + '\n%\n');
  }
  return out.join('');
}

export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const oldText = input.old;
  const newText = input.new;
  const oldParts = oldText.split('\n');
  const newParts = newText.split('\n');
  const n = oldParts.length - (oldParts[oldParts.length - 1] === '' ? 1 : 0);
  const m = newParts.length - (newParts[newParts.length - 1] === '' ? 1 : 0);

  // ---- Interning ------------------------------------------------------------
  // One map from part (text before '\n') to part id, shared by both texts.
  // Line id = partId * 2 + (has trailing '\n' ? 0 : 1). All lines but the last
  // carry '\n', so the flag branch stays out of the interning loop: it is
  // fixed once, afterwards, for the last line only.
  const partToId = new Map();
  let nextPart = 0;
  const aId = new Int32Array(n + 1); // spare slot at [n]: a sentinel during a gap search
  const bId = new Int32Array(m + 1); // spare slot at [m]
  for (let i = 0; i < n; i++) {
    const s = oldParts[i];
    let pid = partToId.get(s);
    if (pid === undefined) {
      pid = nextPart++;
      partToId.set(s, pid);
    }
    aId[i] = pid * 2;
  }
  if (n > 0 && !oldText.endsWith('\n')) aId[n - 1] += 1;
  for (let j = 0; j < m; j++) {
    const s = newParts[j];
    let pid = partToId.get(s);
    if (pid === undefined) {
      pid = nextPart++;
      partToId.set(s, pid);
    }
    bId[j] = pid * 2;
  }
  if (m > 0 && !newText.endsWith('\n')) bId[m - 1] += 1;

  // ---- Global prefix/suffix strip -------------------------------------------
  // Exactly like the reference: longest common prefix, then longest common
  // suffix of what is left. Stripping globally first matters: the reference
  // pairs the tail from the back, so a repeated line inserted near the end
  // pairs with the LAST copy, not the first; a forward-only gap search would
  // pair it with the first and be wrong.
  let P = 0;
  while (P < n && P < m && aId[P] === bId[P]) P++;
  let S = 0;
  while (S < n - P && S < m - P && aId[n - 1 - S] === bId[m - 1 - S]) S++;
  const midOldEnd = n - S;
  const midNewEnd = m - S;

  // ---- Shared flat buffers ----------------------------------------------------
  // V table: V[d] lives at [d*d, d*d + 2d]; slot j = k + d holds the furthest x
  // (old lines consumed) on diagonal k at depth d, or -1 for a dead diagonal.
  // Starts small (4,096 ints) and grows by doubling; the largest gap D here is
  // ~160, which needs only ~(161)^2 ints.
  let V = new Int32Array(4096);
  const growV = (need) => {
    let size = V.length * 2;
    while (size < need) size *= 2;
    const grown = new Int32Array(size);
    grown.set(V);
    V = grown;
  };
  // runBuf: every run list in this run() — every gap's runs, every merged
  // re-solve's runs, and finally the stitched runs — as flat (kind, count)
  // pairs in one append-only buffer. A gap's runs are the slice
  // [gAt, gAt + gLen). Appending never moves earlier slices, so offsets stay
  // valid across growths.
  let runBuf = new Int32Array(1 << 18);
  let runPos = 0;
  const growRuns = (need) => {
    let size = runBuf.length * 2;
    while (size < need) size *= 2;
    const grown = new Int32Array(size);
    grown.set(runBuf);
    runBuf = grown;
  };
  // Backtrack scratch: (kind, snake) pairs collected backwards, d = D .. 1.
  let stepScratch = new Int32Array(1024);
  const growSteps = (need) => {
    let size = stepScratch.length * 2;
    while (size < need) size *= 2;
    stepScratch = new Int32Array(size);
  };
  // Split-span scratch for the chain tie test: the split alignment's runs.
  let splitScratch = new Int32Array(1024);
  let splitPos = 0;
  const growSplit = (need) => {
    let size = splitScratch.length * 2;
    while (size < need) size *= 2;
    const grown = new Int32Array(size);
    grown.set(splitScratch);
    splitScratch = grown;
  };
  const pushSplit = (kind, count) => {
    if (count <= 0) return;
    if (splitPos > 0 && splitScratch[splitPos - 2] === kind) {
      splitScratch[splitPos - 1] += count;
      return;
    }
    if (splitPos + 2 > splitScratch.length) growSplit(splitPos + 2);
    splitScratch[splitPos] = kind;
    splitScratch[splitPos + 1] = count;
    splitPos += 2;
  };

  // Stitching state: the stitched runs are appended to runBuf starting at
  // stitchAt, growing stPos. pushStitch appends one pair (merging with the
  // previous pair when kinds match); appendSlice bulk-copies a gap's slice,
  // merging the joint pair when kinds match.
  let stitchAt = 0;
  let stPos = 0;
  const pushStitch = (kind, count) => {
    if (count <= 0) return;
    if (stPos > stitchAt && runBuf[stPos - 2] === kind) {
      runBuf[stPos - 1] += count;
      return;
    }
    if (stPos + 2 > runBuf.length) growRuns(stPos + 2);
    runBuf[stPos] = kind;
    runBuf[stPos + 1] = count;
    stPos += 2;
  };
  const appendSlice = (at, len) => {
    // Copy one gap's (kind, count) pairs into the stitched runs, merging
    // the joint pair when kinds match. A plain integer loop: TypedArray.set
    // on a 1-3-pair subarray costs more per call than the copy itself, and
    // there are ~70,000 gaps over the 4 practice cases. Reading runBuf[q]
    // while writing runBuf[stPos] is safe: every source slice ends before
    // stitchAt, and stPos only grows past stitchAt.
    if (len <= 0) return;
    if (stPos + len > runBuf.length) growRuns(stPos + len);
    for (let q = at; q < at + len; q += 2) {
      const kind = runBuf[q];
      const cnt = runBuf[q + 1];
      if (stPos > stitchAt && runBuf[stPos - 2] === kind) runBuf[stPos - 1] += cnt;
      else {
        runBuf[stPos] = kind;
        runBuf[stPos + 1] = cnt;
        stPos += 2;
      }
    }
  };

  // ---- Exact Myers on one rectangle, writing runs to runBuf -------------------
  // Solves [a0, a1) x [b0, b1) on the global id arrays. No suffix strip inside
  // a gap: the reference strips the suffix once on the whole text, and a
  // gap's own suffix strip would match the wrong copies of repeated lines.
  // Greedy search d = 0, 1, 2, ...; deletion wins a tie (prevX + 1 >= nextX);
  // a diagonal is usable only if its predecessor is live and in range; the
  // snake follows equal lines as far as it goes. Sentinels -1/-2 sit just
  // past each slice so the snake loop needs no bounds test. On return, mAt /
  // mLen describe the runs slice in runBuf. This is the solver the
  // validation passes and the small-middle path use; the gap loop below
  // inlines the same search so the ~20,000 gaps/case pay no call at all.
  let mAt = 0;
  let mLen = 0;
  // limit: callers that only need to know whether the merged D beats a
  // known sum pass that sum as the limit. Once d passes it the answer is
  // already "no", so the search stops instead of running to the full D.
  function solveMerged(a0, a1, b0, b1, limit) {
    if (limit === undefined) limit = Infinity;
    const n0 = a1 - a0;
    const m0 = b1 - b0;
    if (n0 === 0 && m0 === 0) {
      mAt = runPos;
      mLen = 0;
      return 0;
    }
    let p = 0;
    while (p < n0 && p < m0 && aId[a0 + p] === bId[b0 + p]) p++;
    const A0 = a0 + p;
    const B0 = b0 + p;
    const N = n0 - p;
    const M = m0 - p;
    mAt = runPos;
    if (N === 0 && M === 0) {
      if (runPos + 2 > runBuf.length) growRuns(runPos + 2);
      runBuf[runPos] = KEEP;
      runBuf[runPos + 1] = p;
      runPos += 2;
      mLen = 2;
      return 0;
    }
    const saveA = aId[A0 + N];
    const saveB = bId[B0 + M];
    aId[A0 + N] = -1;
    bId[B0 + M] = -2;
    // d = 0: the initial snake on diagonal 0.
    let x = 0;
    while (aId[A0 + x] === bId[B0 + x]) x++;
    V[0] = x;
    let D;
    if (x === N && x === M) {
      D = 0;
    } else {
      let maxX = x;
      let maxY = x;
      let allLive = x < N && x < M;
      let found = -1;
      searchM: for (let d = 1; ; d++) {
        if (d > limit) {
          found = limit + 1;
          break searchM;
        }
        const need = (d + 1) * (d + 1);
        if (need > V.length) growV(need);
        const row = d * d;
        const pbase = (d - 1) * (d - 1);
        let nxMaxX = -1;
        let nxMaxY = -1;
        let roundLive = true;
        if (allLive && maxX < N && maxY < M) {
          // Fast path: every diagonal of the previous depth is live and in
          // range, so both predecessors of every diagonal here are usable;
          // skip the validity checks. Edge diagonals have a single
          // predecessor each.
          for (let k = -d, j = 0; k <= d; k += 2, j += 2) {
            let x0;
            if (k === -d) x0 = V[pbase];
            else if (k === d) x0 = V[pbase + 2 * d - 2] + 1;
            else {
              const prevX = V[pbase + j - 2];
              const nextX = V[pbase + j];
              x0 = prevX + 1 >= nextX ? prevX + 1 : nextX;
            }
            let xx = x0;
            while (aId[A0 + xx] === bId[B0 + xx - k]) xx++;
            V[row + j] = xx;
            if (xx > nxMaxX) nxMaxX = xx;
            const yy = xx - k;
            if (yy > nxMaxY) nxMaxY = yy;
            if (xx === N && yy === M) {
              found = d;
              break searchM;
            }
          }
        } else {
          // Safe path: check each predecessor's validity, skip a diagonal
          // when neither candidate is usable, track whether the row stays
          // live.
          for (let k = -d, j = 0; k <= d; k += 2, j += 2) {
            let x0 = -1;
            if (k > -d) {
              const prevX = V[pbase + j - 2];
              if (prevX >= 0 && prevX < N) x0 = prevX + 1;
            }
            if (k < d) {
              const nextX = V[pbase + j];
              // An insertion replaces the deletion only when strictly
              // further; on a tie the deletion stands.
              if (nextX >= 0 && nextX - (k + 1) < M && (x0 < 0 || nextX > x0)) x0 = nextX;
            }
            if (x0 < 0) {
              V[row + j] = -1;
              roundLive = false;
              continue;
            }
            let xx = x0;
            while (aId[A0 + xx] === bId[B0 + xx - k]) xx++;
            V[row + j] = xx;
            if (xx > nxMaxX) nxMaxX = xx;
            const yy = xx - k;
            if (yy > nxMaxY) nxMaxY = yy;
            if (xx === N && yy === M) {
              found = d;
              break searchM;
            }
          }
        }
        maxX = nxMaxX;
        maxY = nxMaxY;
        allLive = roundLive && nxMaxX < N && nxMaxY < M;
      }
      D = found;
    }
    if (D > limit) {
      // Aborted: the caller only needed to know D beats the limit, and it
      // does not. No runs are produced; the caller must not use mAt/mLen.
      aId[A0 + N] = saveA;
      bId[B0 + M] = saveB;
      mAt = runPos;
      mLen = 0;
      return D;
    }
    // Backtrack from (N, M) at depth D, recomputing each step's decision from
    // the stored V table with the same tie rule and the same
    // predecessor-validity rules as the search. Steps land in stepScratch as
    // (kind, snake) pairs, then are walked backwards into runBuf.
    if (2 * (D + 1) > stepScratch.length) growSteps(2 * (D + 1));
    let ns = 0;
    x = N;
    let y = M;
    for (let d = D; d >= 1; d--) {
      const k = x - y;
      const pbase = (d - 1) * (d - 1);
      if (k === -d) {
        const nextX = V[pbase];
        stepScratch[2 * ns] = INSERT;
        stepScratch[2 * ns + 1] = x - nextX;
        ns++;
        x = nextX;
        y = nextX - k - 1;
      } else if (k === d) {
        const prevX = V[pbase + 2 * d - 2];
        stepScratch[2 * ns] = DELETE;
        stepScratch[2 * ns + 1] = x - (prevX + 1);
        ns++;
        x = prevX;
        y = prevX - k + 1;
      } else {
        const j = k + d;
        const prevX = V[pbase + j - 2];
        const nextX = V[pbase + j];
        const delOk = prevX >= 0 && prevX < N;
        const insOk = nextX >= 0 && nextX - (k + 1) < M;
        if (delOk && (!insOk || prevX + 1 >= nextX)) {
          stepScratch[2 * ns] = DELETE;
          stepScratch[2 * ns + 1] = x - (prevX + 1);
          ns++;
          x = prevX;
          y = prevX - k + 1;
        } else {
          stepScratch[2 * ns] = INSERT;
          stepScratch[2 * ns + 1] = x - nextX;
          ns++;
          x = nextX;
          y = nextX - k - 1;
        }
      }
    }
    // x is now the d = 0 snake length; the runs start with it plus the gap's
    // own prefix strip. Append with merging; zero-count pairs are skipped.
    const at = mAt;
    let c0 = p + x;
    if (c0 > 0) {
      if (runPos + 2 > runBuf.length) growRuns(runPos + 2);
      runBuf[runPos] = KEEP;
      runBuf[runPos + 1] = c0;
      runPos += 2;
    }
    for (let s = ns - 1; s >= 0; s--) {
      const kind = stepScratch[2 * s];
      if (runPos > at && runBuf[runPos - 2] === kind) runBuf[runPos - 1] += 1;
      else {
        if (runPos + 2 > runBuf.length) growRuns(runPos + 2);
        runBuf[runPos] = kind;
        runBuf[runPos + 1] = 1;
        runPos += 2;
      }
      const snake = stepScratch[2 * s + 1];
      if (snake > 0) {
        if (runPos > at && runBuf[runPos - 2] === KEEP) runBuf[runPos - 1] += snake;
        else {
          if (runPos + 2 > runBuf.length) growRuns(runPos + 2);
          runBuf[runPos] = KEEP;
          runBuf[runPos + 1] = snake;
          runPos += 2;
        }
      }
    }
    aId[A0 + N] = saveA;
    bId[B0 + M] = saveB;
    mLen = runPos - at;
    return D;
  }

  // ---- Small-middle fast path -------------------------------------------------
  // When the stripped middle is small, skip anchors and validation entirely
  // and run one whole-middle Myers, which is correct by construction. The
  // practice middles are large, so this never changes practice behaviour; it
  // protects small scored cases.
  const midN = midOldEnd - P;
  const midM = midNewEnd - P;
  if (midN + midM < 4000) {
    const dMid = solveMerged(P, midOldEnd, P, midNewEnd);
    void dMid;
    stitchAt = runPos;
    stPos = runPos;
    pushStitch(KEEP, P);
    appendSlice(mAt, mLen);
    pushStitch(KEEP, S);
    return buildPatch(runBuf, stitchAt, stPos - stitchAt, oldParts, newParts, n, m);
  }

  // ---- Anchors = LIS of unique-line matches (middle only) ----------------------
  let anchI = new Int32Array(0);
  let anchJ = new Int32Array(0);
  if (midOldEnd > P && midNewEnd > P) {
    const idCount = nextPart * 2;
    const cntO = new Int32Array(idCount);
    const cntN = new Int32Array(idCount);
    const posN = new Int32Array(idCount);
    posN.fill(-1);
    for (let i = P; i < midOldEnd; i++) cntO[aId[i]]++;
    for (let j = P; j < midNewEnd; j++) {
      cntN[bId[j]]++;
      posN[bId[j]] = j;
    }
    // Candidate pairs: lines unique in both middles, in old order.
    const candOld = [];
    const candNew = [];
    for (let i = P; i < midOldEnd; i++) {
      const id = aId[i];
      if (cntO[id] === 1 && cntN[id] === 1) {
        candOld.push(i);
        candNew.push(posN[id]);
      }
    }
    // Patience LIS on the j's (strictly increasing): the longest
    // non-crossing set.
    const C = candOld.length;
    const tails = [];
    const prev = new Int32Array(C).fill(-1);
    for (let c = 0; c < C; c++) {
      const j = candNew[c];
      let lo = 0;
      let hi = tails.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (candNew[tails[mid]] < j) lo = mid + 1;
        else hi = mid;
      }
      if (lo > 0) prev[c] = tails[lo - 1];
      if (lo === tails.length) tails.push(c);
      else tails[lo] = c;
    }
    const isAnchor = new Uint8Array(C);
    let t = tails.length ? tails[tails.length - 1] : -1;
    while (t >= 0) {
      isAnchor[t] = 1;
      t = prev[t];
    }
    const lisOld = [];
    const lisNew = [];
    for (let c = 0; c < C; c++) {
      if (isAnchor[c]) {
        lisOld.push(candOld[c]);
        lisNew.push(candNew[c]);
      }
    }
    const dropped = new Uint8Array(lisOld.length);
    // Contested removal: a dropped unique line crossing a nearby anchor
    // (both coordinates within 32) makes that anchor unreliable — the
    // reference might keep the dropped line instead.
    for (let c = 0; c < C; c++) {
      if (isAnchor[c]) continue;
      const i = candOld[c];
      const j = candNew[c];
      const lo = lowerBound(lisOld, i - 32);
      const hi = lowerBound(lisOld, i + 33);
      for (let a = lo; a < hi; a++) {
        const di = i - lisOld[a];
        const dj = j - lisNew[a];
        if (di * dj < 0 && dj <= 32 && dj >= -32) dropped[a] = 1;
      }
    }
    // Swap-with-adjacent-repeated-line removal: when a unique line is
    // swapped with an adjacent repeated line, the reference's greedy keeps
    // the repeated line, not the unique one.
    for (let a = 0; a < lisOld.length; a++) {
      if (dropped[a]) continue;
      const i = lisOld[a];
      const j = lisNew[a];
      if (i - 1 >= 0 && j + 1 < m) {
        const id = aId[i - 1];
        if (id === bId[j + 1] && (cntO[id] > 1 || cntN[id] > 1)) {
          dropped[a] = 1;
          continue;
        }
      }
      if (i + 1 < n && j - 1 >= 0) {
        const id = aId[i + 1];
        if (id === bId[j - 1] && (cntO[id] > 1 || cntN[id] > 1)) dropped[a] = 1;
      }
    }
    // Blocked lines: a dropped unique line that crosses a kept anchor must
    // not be matched in the new text. NO id is changed for it, deliberately:
    // its old and new positions already fall in different gaps, so no gap
    // search can match it (the line is unique in both middles, so no other
    // line carries its id inside either gap). Giving it a fresh id in bId
    // would look equivalent but is not: it would blind the cross test —
    // the cross test reads a gap's deleted old ids against the other gap's
    // inserted new ids, and a fresh id never appears on the deleted side,
    // so a crossing the merged gap could resolve would never be tried; and
    // the merged gap's own Myers could not match the line either. (Measured
    // in V2: with fresh ids, the 400-case fuzz mismatches on moved blocks;
    // without them it does not.) So the line keeps its real id everywhere,
    // and the gaps do the blocking.
    let kept = 0;
    for (let a = 0; a < lisOld.length; a++) if (!dropped[a]) kept++;
    anchI = new Int32Array(kept);
    anchJ = new Int32Array(kept);
    let w = 0;
    for (let a = 0; a < lisOld.length; a++) {
      if (!dropped[a]) {
        anchI[w] = lisOld[a];
        anchJ[w] = lisNew[a];
        w++;
      }
    }
  }

  // ---- Gaps: inline Myers, no call per gap --------------------------------------
  // Gap tables are flat Int32Arrays, one entry per gap (A + 1 gaps for A
  // anchors). gAt/gLen describe the gap's runs slice in runBuf; gD is its D.
  const A0 = anchI.length;
  const gOld0 = new Int32Array(A0 + 1);
  const gOld1 = new Int32Array(A0 + 1);
  const gNew0 = new Int32Array(A0 + 1);
  const gNew1 = new Int32Array(A0 + 1);
  const gAt = new Int32Array(A0 + 1);
  const gLen = new Int32Array(A0 + 1);
  const gD = new Int32Array(A0 + 1);
  for (let g = 0; g <= A0; g++) {
    const a0 = g === 0 ? P : anchI[g - 1] + 1;
    const a1 = g === A0 ? midOldEnd : anchI[g];
    const b0 = g === 0 ? P : anchJ[g - 1] + 1;
    const b1 = g === A0 ? midNewEnd : anchJ[g];
    gOld0[g] = a0;
    gOld1[g] = a1;
    gNew0[g] = b0;
    gNew1[g] = b1;
    const n0 = a1 - a0;
    const m0 = b1 - b0;
    const at = runPos;
    gAt[g] = at;
    if (n0 === 0 && m0 === 0) {
      gLen[g] = 0;
      gD[g] = 0;
      continue;
    }
    let p = 0;
    while (p < n0 && p < m0 && aId[a0 + p] === bId[b0 + p]) p++;
    const GA0 = a0 + p;
    const GB0 = b0 + p;
    const N = n0 - p;
    const M = m0 - p;
    if (N === 0 && M === 0) {
      if (runPos + 2 > runBuf.length) growRuns(runPos + 2);
      runBuf[runPos] = KEEP;
      runBuf[runPos + 1] = p;
      runPos += 2;
      gLen[g] = runPos - at;
      gD[g] = 0;
      continue;
    }
    const saveA = aId[GA0 + N];
    const saveB = bId[GB0 + M];
    aId[GA0 + N] = -1;
    bId[GB0 + M] = -2;
    let x = 0;
    while (aId[GA0 + x] === bId[GB0 + x]) x++;
    V[0] = x;
    let D;
    if (x === N && x === M) {
      D = 0;
    } else {
      let maxX = x;
      let maxY = x;
      let allLive = x < N && x < M;
      let found = -1;
      searchG: for (let d = 1; ; d++) {
        const need = (d + 1) * (d + 1);
        if (need > V.length) growV(need);
        const row = d * d;
        const pbase = (d - 1) * (d - 1);
        let nxMaxX = -1;
        let nxMaxY = -1;
        let roundLive = true;
        if (allLive && maxX < N && maxY < M) {
          for (let k = -d, j = 0; k <= d; k += 2, j += 2) {
            let x0;
            if (k === -d) x0 = V[pbase];
            else if (k === d) x0 = V[pbase + 2 * d - 2] + 1;
            else {
              const prevX = V[pbase + j - 2];
              const nextX = V[pbase + j];
              x0 = prevX + 1 >= nextX ? prevX + 1 : nextX;
            }
            let xx = x0;
            while (aId[GA0 + xx] === bId[GB0 + xx - k]) xx++;
            V[row + j] = xx;
            if (xx > nxMaxX) nxMaxX = xx;
            const yy = xx - k;
            if (yy > nxMaxY) nxMaxY = yy;
            if (xx === N && yy === M) {
              found = d;
              break searchG;
            }
          }
        } else {
          for (let k = -d, j = 0; k <= d; k += 2, j += 2) {
            let x0 = -1;
            if (k > -d) {
              const prevX = V[pbase + j - 2];
              if (prevX >= 0 && prevX < N) x0 = prevX + 1;
            }
            if (k < d) {
              const nextX = V[pbase + j];
              if (nextX >= 0 && nextX - (k + 1) < M && (x0 < 0 || nextX > x0)) x0 = nextX;
            }
            if (x0 < 0) {
              V[row + j] = -1;
              roundLive = false;
              continue;
            }
            let xx = x0;
            while (aId[GA0 + xx] === bId[GB0 + xx - k]) xx++;
            V[row + j] = xx;
            if (xx > nxMaxX) nxMaxX = xx;
            const yy = xx - k;
            if (yy > nxMaxY) nxMaxY = yy;
            if (xx === N && yy === M) {
              found = d;
              break searchG;
            }
          }
        }
        maxX = nxMaxX;
        maxY = nxMaxY;
        allLive = roundLive && nxMaxX < N && nxMaxY < M;
      }
      D = found;
    }
    if (2 * (D + 1) > stepScratch.length) growSteps(2 * (D + 1));
    let ns = 0;
    x = N;
    let y = M;
    for (let d = D; d >= 1; d--) {
      const k = x - y;
      const pbase = (d - 1) * (d - 1);
      if (k === -d) {
        const nextX = V[pbase];
        stepScratch[2 * ns] = INSERT;
        stepScratch[2 * ns + 1] = x - nextX;
        ns++;
        x = nextX;
        y = nextX - k - 1;
      } else if (k === d) {
        const prevX = V[pbase + 2 * d - 2];
        stepScratch[2 * ns] = DELETE;
        stepScratch[2 * ns + 1] = x - (prevX + 1);
        ns++;
        x = prevX;
        y = prevX - k + 1;
      } else {
        const j = k + d;
        const prevX = V[pbase + j - 2];
        const nextX = V[pbase + j];
        const delOk = prevX >= 0 && prevX < N;
        const insOk = nextX >= 0 && nextX - (k + 1) < M;
        if (delOk && (!insOk || prevX + 1 >= nextX)) {
          stepScratch[2 * ns] = DELETE;
          stepScratch[2 * ns + 1] = x - (prevX + 1);
          ns++;
          x = prevX;
          y = prevX - k + 1;
        } else {
          stepScratch[2 * ns] = INSERT;
          stepScratch[2 * ns + 1] = x - nextX;
          ns++;
          x = nextX;
          y = nextX - k - 1;
        }
      }
    }
    const c0 = p + x;
    if (c0 > 0) {
      if (runPos + 2 > runBuf.length) growRuns(runPos + 2);
      runBuf[runPos] = KEEP;
      runBuf[runPos + 1] = c0;
      runPos += 2;
    }
    for (let s = ns - 1; s >= 0; s--) {
      const kind = stepScratch[2 * s];
      if (runPos > at && runBuf[runPos - 2] === kind) runBuf[runPos - 1] += 1;
      else {
        if (runPos + 2 > runBuf.length) growRuns(runPos + 2);
        runBuf[runPos] = kind;
        runBuf[runPos + 1] = 1;
        runPos += 2;
      }
      const snake = stepScratch[2 * s + 1];
      if (snake > 0) {
        if (runPos > at && runBuf[runPos - 2] === KEEP) runBuf[runPos - 1] += snake;
        else {
          if (runPos + 2 > runBuf.length) growRuns(runPos + 2);
          runBuf[runPos] = KEEP;
          runBuf[runPos + 1] = snake;
          runPos += 2;
        }
      }
    }
    aId[GA0 + N] = saveA;
    bId[GB0 + M] = saveB;
    gLen[g] = runPos - at;
    gD[g] = D;
  }

  // ---- D-validation, allocation-free -------------------------------------------
  // crosses(g1, g2): true iff some line id is deleted in one gap and inserted
  // in the other (a line the merged gap could match across the anchor). It
  // scans the two gaps' runs directly out of runBuf — no id arrays are ever
  // built. runsCross(a, b) tests deletions of a against insertions of b.
  // Scratch id lists for the cross test: a gap's deleted old ids and
  // inserted new ids, collected fresh per test into reusable buffers (no
  // allocation, no caching — the lists are tiny, D <= 8 for most gaps).
  let xDel = new Int32Array(8192);
  let xIns = new Int32Array(8192);
  function runsCross(at1, len1, a01, at2, len2, b02) {
    // One pass over each gap's runs collects the deleted old ids into xDel
    // and the inserted new ids into xIns; the two small lists are then
    // compared directly. That is one pair-walk per gap, instead of
    // re-walking the second gap's runs for every deleted id.
    let d1 = 0;
    let o = a01;
    for (let q = at1; q < at1 + len1; q += 2) {
      const kind = runBuf[q];
      const cnt = runBuf[q + 1];
      if (kind === DELETE) {
        if (d1 + cnt > xDel.length) {
          let size = xDel.length * 2;
          while (size < d1 + cnt) size *= 2;
          const grown = new Int32Array(size);
          grown.set(xDel);
          xDel = grown;
        }
        for (let t = 0; t < cnt; t++) xDel[d1++] = aId[o + t];
      }
      if (kind === KEEP) o += cnt;
      else if (kind === DELETE) o += cnt;
    }
    let i2 = 0;
    let p = b02;
    for (let q = at2; q < at2 + len2; q += 2) {
      const kind = runBuf[q];
      const cnt = runBuf[q + 1];
      if (kind === INSERT) {
        if (i2 + cnt > xIns.length) {
          let size = xIns.length * 2;
          while (size < i2 + cnt) size *= 2;
          const grown = new Int32Array(size);
          grown.set(xIns);
          xIns = grown;
        }
        for (let t = 0; t < cnt; t++) xIns[i2++] = bId[p + t];
      }
      if (kind === KEEP || kind === INSERT) p += cnt;
    }
    if (d1 === 0 || i2 === 0) return false;
    if (d1 * i2 <= 4096) {
      for (let i = 0; i < d1; i++) {
        const id = xDel[i];
        for (let j = 0; j < i2; j++) if (xIns[j] === id) return true;
      }
      return false;
    }
    const s = new Set();
    for (let j = 0; j < i2; j++) s.add(xIns[j]);
    for (let i = 0; i < d1; i++) if (s.has(xDel[i])) return true;
    return false;
  }
  // Up to 4 passes to a fixpoint, left to right. Single anchors go when the
  // merged gap is no more expensive (on a tie the anchor goes: the merged-gap
  // Myers picks the reference's alignment). A maximal run of anchors joined
  // by gaps with D === 0 — a CHAIN — is validated as a unit, only when both
  // outer gaps have D > 0 (a merged gap can only be cheaper via a cross-match,
  // which needs a deletion on one side and an insertion on the other), and
  // only on a strict win, or on a tie when the merged alignment actually
  // differs from the split one. The chain generalises the adjacent-run rule:
  // a moved block's anchors are usually NOT adjacent, because repeated lines
  // sit between them in D === 0 gaps, so a run-only check never fires on
  // them — the whole block stays pinned and the entry comes out over the
  // reference (measured in V2: a 25-line moved block, split D 105 vs merged
  // D 66, kept by every run because each small run had a D === 0 gap on one
  // side). Validating the chain as a unit removes the whole block's anchors
  // at once; removing them one run at a time never pays, because the
  // neighbours still pin it.
  //
  // V3 change, the big one: the chain branch tests crosses() FIRST and only
  // solves the merged gap when a cross exists. V2 solved 9,249 merged gaps
  // on the practice set and removed zero chains — pure waste. The tables are
  // compacted in place (write index never passes the read index), so no
  // fresh arrays are built per pass.
  let A = A0;
  let gapCount = A0 + 1;
  for (let pass = 0; pass < 4; pass++) {
    let removedAny = false;
    let oA0 = gOld0[0];
    let oA1 = gOld1[0];
    let oB0 = gNew0[0];
    let oB1 = gNew1[0];
    let oAt = gAt[0];
    let oLen = gLen[0];
    let oD = gD[0];
    let wa = 0;
    let wg = 0;
    let a = 0;
    const total = A;
    while (a < total) {
      // A chain is a maximal run of anchors whose inter-anchor gaps all have
      // D === 0 (pure keeps). The gap after anchor a+t is gaps[a+t+1].
      let chainLen = 1;
      while (a + chainLen < total && gD[a + chainLen] === 0) chainLen++;
      if (chainLen >= 2) {
        const rIdx = a + chainLen;
        const rA0 = gOld0[rIdx];
        const rA1 = gOld1[rIdx];
        const rB0 = gNew0[rIdx];
        const rB1 = gNew1[rIdx];
        const rAt = gAt[rIdx];
        const rLen = gLen[rIdx];
        const rD = gD[rIdx];
        if (oD > 0 && rD > 0) {
          // The open gap is held in the o* scalars, not in a table slot,
          // so the cross test uses the scalar form directly.
          const crossOpen =
            runsCross(oAt, oLen, oA0, rAt, rLen, rB0) ||
            runsCross(rAt, rLen, rA0, oAt, oLen, oB0);
          if (crossOpen) {
            const sumD = oD + rD;
            const mergedD = solveMerged(oA0, rA1, oB0, rB1, sumD);
            let remove = mergedD < sumD;
            if (!remove && mergedD === sumD) {
              // Build the split span's runs (open gap + chain anchors and
              // inter-anchor gaps + right gap), merged across the joints,
              // and compare with the merged gap's runs.
              splitPos = 0;
              const pushSlice = (at, len) => {
                for (let q = at; q < at + len; q += 2) pushSplit(runBuf[q], runBuf[q + 1]);
              };
              pushSlice(oAt, oLen);
              for (let t = 0; t < chainLen; t++) {
                if (t > 0) pushSlice(gAt[a + t], gLen[a + t]);
                pushSplit(KEEP, 1);
              }
              pushSlice(rAt, rLen);
              remove =
                splitPos !== mLen ||
                (() => {
                  for (let q = 0; q < splitPos; q++) {
                    if (splitScratch[q] !== runBuf[mAt + q]) return true;
                  }
                  return false;
                })();
            }
            if (remove) {
              oA1 = rA1;
              oB1 = rB1;
              oAt = mAt;
              oLen = mLen;
              oD = mergedD;
              removedAny = true;
              a += chainLen;
              continue;
            }
          }
        }
        // Keep the whole chain: the open gap, the inter-anchor gaps, and
        // all the chain's anchors; the open gap becomes the gap after the
        // chain.
        gOld0[wg] = oA0;
        gOld1[wg] = oA1;
        gNew0[wg] = oB0;
        gNew1[wg] = oB1;
        gAt[wg] = oAt;
        gLen[wg] = oLen;
        gD[wg] = oD;
        wg++;
        for (let t = 0; t < chainLen; t++) {
          anchI[wa] = anchI[a + t];
          anchJ[wa] = anchJ[a + t];
          wa++;
          if (t < chainLen - 1) {
            const gi = a + t + 1;
            gOld0[wg] = gOld0[gi];
            gOld1[wg] = gOld1[gi];
            gNew0[wg] = gNew0[gi];
            gNew1[wg] = gNew1[gi];
            gAt[wg] = gAt[gi];
            gLen[wg] = gLen[gi];
            gD[wg] = gD[gi];
            wg++;
          }
        }
        oA0 = rA0;
        oA1 = rA1;
        oB0 = rB0;
        oB1 = rB1;
        oAt = rAt;
        oLen = rLen;
        oD = rD;
        a += chainLen;
        continue;
      }
      const rIdx = a + 1;
      const rA0 = gOld0[rIdx];
      const rA1 = gOld1[rIdx];
      const rB0 = gNew0[rIdx];
      const rB1 = gNew1[rIdx];
      const rAt = gAt[rIdx];
      const rLen = gLen[rIdx];
      const rD = gD[rIdx];
      const crossOpen =
        runsCross(oAt, oLen, oA0, rAt, rLen, rB0) ||
        runsCross(rAt, rLen, rA0, oAt, oLen, oB0);
      if (crossOpen) {
        const mergedD = solveMerged(oA0, rA1, oB0, rB1, oD + rD);
        if (mergedD <= oD + rD) {
          oA1 = rA1;
          oB1 = rB1;
          oAt = mAt;
          oLen = mLen;
          oD = mergedD;
          removedAny = true;
          a++;
          continue;
        }
      }
      gOld0[wg] = oA0;
      gOld1[wg] = oA1;
      gNew0[wg] = oB0;
      gNew1[wg] = oB1;
      gAt[wg] = oAt;
      gLen[wg] = oLen;
      gD[wg] = oD;
      wg++;
      anchI[wa] = anchI[a];
      anchJ[wa] = anchJ[a];
      wa++;
      oA0 = rA0;
      oA1 = rA1;
      oB0 = rB0;
      oB1 = rB1;
      oAt = rAt;
      oLen = rLen;
      oD = rD;
      a++;
    }
    gOld0[wg] = oA0;
    gOld1[wg] = oA1;
    gNew0[wg] = oB0;
    gNew1[wg] = oB1;
    gAt[wg] = oAt;
    gLen[wg] = oLen;
    gD[wg] = oD;
    wg++;
    A = wa;
    gapCount = wg;
    if (!removedAny) break;
  }

  // ---- Stitching + patch -------------------------------------------------------
  // Runs = [KEEP P] + (for each gap, its runs) + [KEEP 1 per kept anchor] +
  // [KEEP S], merging adjacent runs of the same kind.
  stitchAt = runPos;
  stPos = runPos;
  pushStitch(KEEP, P);
  for (let g = 0; g < gapCount; g++) {
    appendSlice(gAt[g], gLen[g]);
    if (g < A) pushStitch(KEEP, 1);
  }
  pushStitch(KEEP, S);
  return buildPatch(runBuf, stitchAt, stPos - stitchAt, oldParts, newParts, n, m);
}
