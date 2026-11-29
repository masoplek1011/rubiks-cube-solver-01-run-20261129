// Rubik's Cube solver: Kociemba two-phase IDA* search, written from scratch.
// Node 22, stdlib only, no network, no clock reads. Deterministic: every search
// is bounded by a fixed node count, never by wall time, so two runs write
// byte-identical output.
//
// Phase 1 restricts the cube to subgroup G1 (edges and corners oriented, the
// four UD-slice edges back in the slice) using pruning tables built at runtime
// by BFS from the solved state. Phase 2 solves inside G1 with the ten moves
// {U, U2, U', D, D2, D', R2, L2, F2, B2}. Several phase-1 depths are tried and
// the shortest total solution inside the node budget wins.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------------------
// Cube model (cubie form). Face order U, R, F, D, L, B; facelet string is
// Kociemba order: 54 letters, nine per face, row by row as seen from outside.
// ---------------------------------------------------------------------------
const FACES = 'URFDLB';
const MOVE_NAMES = ['U', 'U2', "U'", 'R', 'R2', "R'", 'F', 'F2', "F'", 'D', 'D2', "D'", 'L', 'L2', "L'", 'B', 'B2', "B'"];

// Corner slots URF, UFL, ULB, UBR, DFR, DLF, DBL, DRB; edge slots UR, UF, UL,
// UB, DR, DF, DL, DB, FR, FL, BL, BR.
const CORNER_FACELET = [
  [8, 9, 20], [6, 18, 38], [0, 36, 47], [2, 45, 11],
  [29, 26, 15], [27, 44, 24], [33, 53, 42], [35, 17, 51],
];
const EDGE_FACELET = [
  [5, 10], [7, 19], [3, 37], [1, 46],
  [32, 16], [28, 25], [30, 43], [34, 52],
  [23, 12], [21, 41], [50, 39], [48, 14],
];
const CORNER_COLOR = ['URF', 'UFL', 'ULB', 'UBR', 'DFR', 'DLF', 'DBL', 'DRB'];
const EDGE_COLOR = ['UR', 'UF', 'UL', 'UB', 'DR', 'DF', 'DL', 'DB', 'FR', 'FL', 'BL', 'BR'];

// The six quarter turns, as cubie permutations + orientation deltas.
// cp[to] = the corner that moves into slot `to`; co[to] added mod 3, same idea
// for edges (mod 2). This is the definition of the 18 moves.
const BASIC = [
  { cp: [3, 0, 1, 2, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [3, 0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }, // U
  { cp: [4, 1, 2, 0, 7, 5, 6, 3], co: [2, 0, 0, 1, 1, 0, 0, 2], ep: [8, 1, 2, 3, 11, 5, 6, 7, 4, 9, 10, 0], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }, // R
  { cp: [1, 5, 2, 3, 0, 4, 6, 7], co: [1, 2, 0, 0, 2, 1, 0, 0], ep: [0, 9, 2, 3, 4, 8, 6, 7, 1, 5, 10, 11], eo: [0, 1, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0] }, // F
  { cp: [0, 1, 2, 3, 5, 6, 7, 4], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [0, 1, 2, 3, 5, 6, 7, 4, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }, // D
  { cp: [0, 2, 6, 3, 4, 1, 5, 7], co: [0, 1, 2, 0, 0, 2, 1, 0], ep: [0, 1, 10, 3, 4, 5, 9, 7, 8, 2, 6, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }, // L
  { cp: [0, 1, 3, 7, 4, 5, 2, 6], co: [0, 0, 1, 2, 0, 0, 2, 1], ep: [0, 1, 2, 11, 4, 5, 6, 10, 8, 9, 3, 7], eo: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 1] }, // B
];

// Compose two cubie transforms: apply a, then b (result = b after a).
function compose(a, b) {
  const cp = new Array(8); const co = new Array(8);
  const ep = new Array(12); const eo = new Array(12);
  for (let i = 0; i < 8; i++) { cp[i] = a.cp[b.cp[i]]; co[i] = (a.co[b.cp[i]] + b.co[i]) % 3; }
  for (let i = 0; i < 12; i++) { ep[i] = a.ep[b.ep[i]]; eo[i] = (a.eo[b.ep[i]] + b.eo[i]) % 2; }
  return { cp, co, ep, eo };
}

// The 18 moves: move f*3+p is p+1 quarter turns of face f.
const MOVES = [];
for (let f = 0; f < 6; f++) {
  let m = BASIC[f];
  MOVES.push(m);
  m = compose(m, BASIC[f]); MOVES.push(m);
  m = compose(m, BASIC[f]); MOVES.push(m);
}

// Apply a move transform to a cubie state, returning a fresh state.
function applyMove(s, mv) {
  const cp = new Array(8); const co = new Array(8);
  const ep = new Array(12); const eo = new Array(12);
  for (let i = 0; i < 8; i++) { cp[i] = s.cp[mv.cp[i]]; co[i] = (s.co[mv.cp[i]] + mv.co[i]) % 3; }
  for (let i = 0; i < 12; i++) { ep[i] = s.ep[mv.ep[i]]; eo[i] = (s.eo[mv.ep[i]] + mv.eo[i]) % 2; }
  return { cp, co, ep, eo };
}

const SOLVED = { cp: [0, 1, 2, 3, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] };

function isSolved(s) {
  for (let i = 0; i < 8; i++) if (s.cp[i] !== i || s.co[i] !== 0) return false;
  for (let i = 0; i < 12; i++) if (s.ep[i] !== i || s.eo[i] !== 0) return false;
  return true;
}

// Facelet string -> cubie state.
function parseFacelets(str) {
  const s = str.trim();
  const cp = new Array(8); const co = new Array(8);
  const ep = new Array(12); const eo = new Array(12);
  const cornerKey = {};
  const edgeKey = {};
  for (let i = 0; i < 8; i++) cornerKey[[...CORNER_COLOR[i]].sort().join('')] = i;
  for (let i = 0; i < 12; i++) edgeKey[[...EDGE_COLOR[i]].sort().join('')] = i;
  for (let i = 0; i < 8; i++) {
    const letters = [s[CORNER_FACELET[i][0]], s[CORNER_FACELET[i][1]], s[CORNER_FACELET[i][2]]];
    cp[i] = cornerKey[[...letters].sort().join('')];
    co[i] = letters[0] === 'U' || letters[0] === 'D' ? 0 : letters[1] === 'U' || letters[1] === 'D' ? 1 : 2;
  }
  for (let i = 0; i < 12; i++) {
    const a = s[EDGE_FACELET[i][0]]; const b = s[EDGE_FACELET[i][1]];
    ep[i] = edgeKey[[a, b].sort().join('')];
    // Oriented when the facelet at slot 0 is the first letter of this edge's
    // own name (e.g. an FR edge sitting in a U slot is oriented when its F
    // facelet is at slot 0); the "a is U/D" shortcut is wrong for edges that
    // have moved across orientation classes.
    eo[i] = a === EDGE_COLOR[ep[i]][0] ? 0 : 1;
  }
  return { cp, co, ep, eo };
}

// ---------------------------------------------------------------------------
// Coordinates. Twist (corner orientation, 3^7), flip (edge orientation,
// 2^11), slice (UD-slice edges: combination of their 4 slots x permutation,
// C(12,4)*24 = 11880), corner permutation (8!), UD-edge permutation (8!),
// slice-edge permutation (4!).
// ---------------------------------------------------------------------------
const FACT = [1, 1, 2, 6, 24, 120, 720, 5040, 40320];
const C12 = [[1]];
for (let n = 1; n <= 12; n++) {
  C12[n] = [1];
  for (let k = 1; k <= n; k++) C12[n][k] = (C12[n - 1][k - 1] || 0) + (C12[n - 1][k] || 0);
}
const C = (n, k) => (k < 0 || k > n ? 0 : C12[n][k] ?? 0);

function twistOf(s) {
  let t = 0;
  for (let i = 0; i < 7; i++) t = t * 3 + s.co[i];
  return t;
}
function flipOf(s) {
  let f = 0;
  for (let i = 0; i < 11; i++) f = f * 2 + s.eo[i];
  return f;
}
function sliceOf(s) {
  // positions of the four slice edges (values 8..11), in increasing order
  const pos = [];
  for (let i = 0; i < 12; i++) if (s.ep[i] >= 8) pos.push(i);
  let comb = 0;
  for (let i = 0; i < 4; i++) comb += C(pos[i], i + 1);
  let perm = 0;
  const vals = pos.map((p) => s.ep[p] - 8);
  for (let i = 0; i < 4; i++) {
    let c = 0;
    for (let j = i + 1; j < 4; j++) if (vals[j] < vals[i]) c++;
    perm += c * FACT[3 - i];
  }
  return comb * 24 + perm;
}
function sliceCombOf(s) {
  const pos = [];
  for (let i = 0; i < 12; i++) if (s.ep[i] >= 8) pos.push(i);
  let comb = 0;
  for (let i = 0; i < 4; i++) comb += C(pos[i], i + 1);
  return comb;
}
function cornerPermOf(s) {
  let idx = 0;
  for (let i = 0; i < 8; i++) {
    let c = 0;
    for (let j = i + 1; j < 8; j++) if (s.cp[j] < s.cp[i]) c++;
    idx += c * FACT[7 - i];
  }
  return idx;
}
function edgePermOf(s) {
  let idx = 0;
  for (let i = 0; i < 8; i++) {
    let c = 0;
    for (let j = i + 1; j < 8; j++) if (s.ep[j] < s.ep[i]) c++;
    idx += c * FACT[7 - i];
  }
  return idx;
}
function slicePermOf(s) {
  const vals = [];
  for (let i = 8; i < 12; i++) vals.push(s.ep[i] - 8);
  let idx = 0;
  for (let i = 0; i < 4; i++) {
    let c = 0;
    for (let j = i + 1; j < 4; j++) if (vals[j] < vals[i]) c++;
    idx += c * FACT[3 - i];
  }
  return idx;
}

// Decoders: rebuild a (partial) cubie state from one coordinate, everything
// else solved, for building move tables.
function stateFromTwist(t) {
  const s = { cp: SOLVED.cp.slice(), co: new Array(8).fill(0), ep: SOLVED.ep.slice(), eo: SOLVED.eo.slice() };
  let sum = 0;
  for (let i = 6; i >= 0; i--) { s.co[i] = t % 3; t = (t / 3) | 0; sum += s.co[i]; }
  s.co[7] = (3 - (sum % 3)) % 3;
  return s;
}
function stateFromFlip(f) {
  const s = { cp: SOLVED.cp.slice(), co: SOLVED.co.slice(), ep: SOLVED.ep.slice(), eo: new Array(12).fill(0) };
  let sum = 0;
  for (let i = 10; i >= 0; i--) { s.eo[i] = f % 2; f = (f / 2) | 0; sum += s.eo[i]; }
  s.eo[11] = sum % 2;
  return s;
}
function stateFromSlice(x) {
  const s = { cp: SOLVED.cp.slice(), co: SOLVED.co.slice(), ep: SOLVED.ep.slice(), eo: SOLVED.eo.slice() };
  const comb = (x / 24) | 0; let perm = x % 24;
  // unrank the combination: positions p0<p1<p2<p3 with comb = sum C(pi, i+1)
  const pos = new Array(4); let rem = comb;
  for (let i = 3; i >= 0; i--) {
    let p = i;
    while (C(p + 1, i + 1) <= rem) p++;
    pos[i] = p; rem -= C(p, i + 1);
  }
  // unrank the permutation of the four slice edges
  const vals = [0, 1, 2, 3];
  const order = [];
  for (let i = 0; i < 4; i++) {
    const f = FACT[3 - i];
    const k = (perm / f) | 0; perm %= f;
    order.push(vals.splice(k, 1)[0]);
  }
  // the eight non-slice edges fill the other slots, in home order
  const rest = [];
  for (let i = 0; i < 12; i++) if (!pos.includes(i)) rest.push(i);
  for (let i = 0; i < 8; i++) s.ep[rest[i]] = i;
  for (let i = 0; i < 4; i++) s.ep[pos[i]] = 8 + order[i];
  return s;
}
function stateFromSliceComb(x) {
  const s = { cp: SOLVED.cp.slice(), co: SOLVED.co.slice(), ep: SOLVED.ep.slice(), eo: SOLVED.eo.slice() };
  const pos = new Array(4); let rem = x;
  for (let i = 3; i >= 0; i--) {
    let q = i;
    while (C(q + 1, i + 1) <= rem) q++;
    pos[i] = q; rem -= C(q, i + 1);
  }
  const rest = [];
  for (let i = 0; i < 12; i++) if (!pos.includes(i)) rest.push(i);
  for (let i = 0; i < 8; i++) s.ep[rest[i]] = i;
  for (let i = 0; i < 4; i++) s.ep[pos[i]] = 8 + i;
  return s;
}
function stateFromCornerPerm(idx) {
  const s = { cp: new Array(8), co: SOLVED.co.slice(), ep: SOLVED.ep.slice(), eo: SOLVED.eo.slice() };
  const vals = [0, 1, 2, 3, 4, 5, 6, 7];
  for (let i = 0; i < 8; i++) {
    const f = FACT[7 - i];
    const k = (idx / f) | 0; idx %= f;
    s.cp[i] = vals.splice(k, 1)[0];
  }
  return s;
}
function stateFromEdgePerm(idx) {
  const s = { cp: SOLVED.cp.slice(), co: SOLVED.co.slice(), ep: new Array(12), eo: SOLVED.eo.slice() };
  const vals = [0, 1, 2, 3, 4, 5, 6, 7];
  for (let i = 0; i < 8; i++) {
    const f = FACT[7 - i];
    const k = (idx / f) | 0; idx %= f;
    s.ep[i] = vals.splice(k, 1)[0];
  }
  for (let i = 8; i < 12; i++) s.ep[i] = i;
  return s;
}
function stateFromSlicePerm(idx) {
  const s = { cp: SOLVED.cp.slice(), co: SOLVED.co.slice(), ep: SOLVED.ep.slice(), eo: SOLVED.eo.slice() };
  const vals = [8, 9, 10, 11];
  for (let i = 0; i < 4; i++) {
    const f = FACT[3 - i];
    const k = (idx / f) | 0; idx %= f;
    s.ep[8 + i] = vals.splice(k, 1)[0];
  }
  return s;
}

// ---------------------------------------------------------------------------
// Move tables (built once at startup by BFS-free enumeration) and pruning
// tables (BFS from the solved coordinate).
// ---------------------------------------------------------------------------
const P2 = [0, 1, 2, 9, 10, 11, 4, 13, 7, 16]; // U U2 U' D D2 D' R2 L2 F2 B2

function buildMoveTable(size, decode, encode, moves) {
  const tab = new Uint16Array(size * moves.length);
  for (let i = 0; i < size; i++) {
    const s = decode(i);
    for (let j = 0; j < moves.length; j++) tab[i * moves.length + j] = encode(applyMove(s, MOVES[moves[j]]));
  }
  return tab;
}

function bfsPrune(size, moveTab, nMoves, root) {
  const dist = new Int8Array(size).fill(-1);
  dist[root] = 0;
  const queue = new Int32Array(size);
  let head = 0; let tail = 0;
  queue[tail++] = root;
  while (head < tail) {
    const cur = queue[head++];
    const d = dist[cur] + 1;
    const base = cur * nMoves;
    for (let m = 0; m < nMoves; m++) {
      const nxt = moveTab[base + m];
      if (dist[nxt] < 0) { dist[nxt] = d; queue[tail++] = nxt; }
    }
  }
  return dist;
}

const ALL18 = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17];
const TWIST_M = buildMoveTable(2187, stateFromTwist, twistOf, ALL18);
const FLIP_M = buildMoveTable(2048, stateFromFlip, flipOf, ALL18);
const SLICE_M = buildMoveTable(11880, stateFromSlice, sliceOf, ALL18);
const CP_M = buildMoveTable(40320, stateFromCornerPerm, cornerPermOf, P2);
const EP_M = buildMoveTable(40320, stateFromEdgePerm, edgePermOf, P2);
const SP_M = buildMoveTable(24, stateFromSlicePerm, slicePermOf, P2);
const SC_M = buildMoveTable(495, stateFromSliceComb, sliceCombOf, ALL18);

const TWIST_P = bfsPrune(2187, TWIST_M, 18, 0);
const FLIP_P = bfsPrune(2048, FLIP_M, 18, 0);
const SLICE_P = bfsPrune(11880, SLICE_M, 18, sliceOf(SOLVED));

// Combined phase-2 pruning tables: corner-permutation x slice-permutation
// and edge-permutation x slice-permutation. Each sees 1-2 moves further than
// the separate tables, which shrinks the phase-2 search tree a lot.
function buildCombinedPrune(sizeA, sizeB, moveA, moveB, nMoves, root = 0) {
  const N = sizeA * sizeB;
  const dist = new Int8Array(N).fill(-1);
  dist[root] = 0;
  const queue = new Int32Array(N);
  let head = 0; let tail = 0;
  queue[tail++] = root;
  while (head < tail) {
    const cur = queue[head++];
    const a = (cur / sizeB) | 0; const b = cur % sizeB;
    const d = dist[cur] + 1;
    const ab = a * nMoves; const bb = b * nMoves;
    for (let m = 0; m < nMoves; m++) {
      const nxt = moveA[ab + m] * sizeB + moveB[bb + m];
      if (dist[nxt] < 0) { dist[nxt] = d; queue[tail++] = nxt; }
    }
  }
  return dist;
}
const TSC_P = buildCombinedPrune(2187, 495, TWIST_M, SC_M, 18, 494);
const FSC_P = buildCombinedPrune(2048, 495, FLIP_M, SC_M, 18, 494);
const CPSP_P = buildCombinedPrune(40320, 24, CP_M, SP_M, 10);
const EPSP_P = buildCombinedPrune(40320, 24, EP_M, SP_M, 10);

// Combined twist+flip pruning table (2187 x 2048). The separate tables only
// see 6-7 moves ahead, which leaves the phase-1 search tree far too wide;
// the combined table sees 9 and prunes it down by orders of magnitude.
const TF_P = new Int8Array(2187 * 2048).fill(-1);
{
  TF_P[0] = 0;
  const queue = new Int32Array(2187 * 2048);
  let head = 0; let tail = 0;
  queue[tail++] = 0;
  while (head < tail) {
    const cur = queue[head++];
    const tw = (cur / 2048) | 0; const fl = cur % 2048;
    const d = TF_P[cur] + 1;
    const tb = tw * 18; const fb = fl * 18;
    for (let m = 0; m < 18; m++) {
      const nxt = TWIST_M[tb + m] * 2048 + FLIP_M[fb + m];
      if (TF_P[nxt] < 0) { TF_P[nxt] = d; queue[tail++] = nxt; }
    }
  }
}

// ---------------------------------------------------------------------------
// Search. Shared node counter per cube; the budget is a count of DFS nodes,
// never wall time, so results are reproducible.
// ---------------------------------------------------------------------------
let nodes = 0;
let nodeLimit = 0;

// Same-face moves never help; same-axis moves commute, so only one ordering
// of an axis pair is ever tried (the face with the larger index second).
// AXIS: U/D 0, R/L 1, F/B 2.
const AXIS = [0, 1, 2, 0, 1, 2];

// Phase 1 DFS: enumerate solutions of exactly `bound` moves. `onSol(path)` is
// called for each one found; returning true stops the enumeration. Returns 0
// ok, 1 stopped by the callback, 2 node budget out.
function dfs1(tw, fl, sl, sc, depth, bound, prevFace, path, onSol) {
  if (nodes >= nodeLimit) return 2;
  nodes++;
  let h = TF_P[tw * 2048 + fl];
  const hs = SLICE_P[sl];
  if (hs > h) h = hs;
  const ht = TSC_P[tw * 495 + sc];
  if (ht > h) h = ht;
  const hf = FSC_P[fl * 495 + sc];
  if (hf > h) h = hf;
  if (h > bound - depth) return 0;
  if (depth === bound) {
    if (h === 0) return onSol(path) ? 1 : 0;
    return 0;
  }
  const tb = tw * 18; const fb = fl * 18; const sb = sl * 18; const cb = sc * 18;
  for (let m = 0; m < 18; m++) {
    const face = (m / 3) | 0;
    if (prevFace >= 0 && (face === prevFace || (AXIS[face] === AXIS[prevFace] && face < prevFace))) continue;
    path.push(m);
    const r = dfs1(TWIST_M[tb + m], FLIP_M[fb + m], SLICE_M[sb + m], SC_M[cb + m], depth + 1, bound, face, path, onSol);
    path.pop();
    if (r !== 0) return r;
  }
  return 0;
}

// Phase 2 DFS: first solution within `bound` moves (solved is checked at every
// depth, so a shorter solution inside the bound is taken as soon as it is
// found). Returns 1 found (path filled), 0 none within bound, 2 budget out.
function dfs2(cp, ep, sp, depth, bound, prevFace, path) {
  if (nodes >= nodeLimit) return 2;
  nodes++;
  const cpv = CPSP_P[cp * 24 + sp];
  const epv = EPSP_P[ep * 24 + sp];
  const h = cpv > epv ? cpv : epv;
  if (h === 0) return 1;
  if (h > bound - depth) return 0;
  if (depth === bound) return 0;
  const cb = cp * 10; const eb = ep * 10; const sb = sp * 10;
  for (let j = 0; j < 10; j++) {
    const m = P2[j];
    const face = (m / 3) | 0;
    if (prevFace >= 0 && (face === prevFace || (AXIS[face] === AXIS[prevFace] && face < prevFace))) continue;
    path.push(m);
    const r = dfs2(CP_M[cb + j], EP_M[eb + j], SP_M[sb + j], depth + 1, bound, face, path);
    if (r !== 0) return r;
    path.pop();
  }
  return 0;
}

// Minimal phase-2 solution via iterative deepening (bounds tried in
// increasing order, so the first solution found is the shortest for this
// endpoint). Aborts with null when the shared node budget runs out.
function solvePhase2(cp, ep, sp, maxBound) {
  const h0 = Math.max(CPSP_P[cp * 24 + sp], EPSP_P[ep * 24 + sp]);
  for (let bound = h0; bound <= maxBound; bound++) {
    const path = [];
    const r = dfs2(cp, ep, sp, 0, bound, -1, path);
    if (r === 1) return path;
    if (r === 2) return null;
  }
  return null;
}

// Merge adjacent turns of the same face (the phase-1/phase-2 junction can
// hold cancelling pairs like U' U). Stack-based, so cascades collapse too.
function mergeMoves(moves) {
  const out = [];
  for (const m of moves) {
    const f = (m / 3) | 0;
    if (out.length && ((out[out.length - 1] / 3) | 0) === f) {
      const prev = out.pop();
      const s = ((prev % 3) + 1 + (m % 3) + 1) % 4;
      if (s !== 0) out.push(f * 3 + (s - 1));
    } else out.push(m);
  }
  return out;
}

const NODE_BUDGET = 60000000;
const P2_CALL_BUDGET = 800000;
const P2B_CALL_BUDGET = 150000;
const PC_CALL_BUDGET = 2000000;
const PD_CUBE_BUDGET = 160000000;
const PD_GLOBAL_BUDGET = 350000000;
let pdUsed = 0;

function h2Of(state) {
  return Math.max(CPSP_P[cornerPermOf(state) * 24 + slicePermOf(state)], EPSP_P[edgePermOf(state) * 24 + slicePermOf(state)]);
}

function solveCube(start) {
  if (isSolved(start)) return [];
  nodes = 0; nodeLimit = NODE_BUDGET;
  const tw0 = twistOf(start); const fl0 = flipOf(start); const sl0 = sliceOf(start); const sc0 = sliceCombOf(start);
  const h1 = Math.max(TF_P[tw0 * 2048 + fl0], SLICE_P[sl0], TSC_P[tw0 * 495 + sc0], FSC_P[fl0 * 495 + sc0]);
  let best = null;
  let bestLen = Infinity;

  const tryEndpoint = (p1, state, maxBound2, callBudget) => {
    const h2 = h2Of(state);
    if (h2 > maxBound2) return;
    const savedLimit = nodeLimit;
    nodeLimit = Math.min(savedLimit, nodes + callBudget);
    const path = solvePhase2(cornerPermOf(state), edgePermOf(state), slicePermOf(state), maxBound2);
    nodeLimit = savedLimit;
    if (path !== null) {
      const merged = mergeMoves(p1.concat(path));
      if (merged.length < bestLen) { bestLen = merged.length; best = merged; }
    }
  };

  // Pass A: secure a valid solution. A few endpoints at the shallowest
  // phase-1 depth, phase 2 solved minimally.
  for (let d1 = h1; d1 <= 12 && best === null && nodes < nodeLimit; d1++) {
    const sols = [];
    const r = dfs1(tw0, fl0, sl0, sc0, 0, d1, -1, [], (p) => { sols.push(p.slice()); return sols.length >= 4; });
    if (r === 2) break;
    const scored = sols.map((p1) => {
      let state = start;
      for (const m of p1) state = applyMove(state, MOVES[m]);
      return { p1, state, h2: h2Of(state) };
    });
    scored.sort((a, b) => a.h2 - b.h2);
    for (const { p1, state } of scored) {
      if (nodes >= nodeLimit) break;
      tryEndpoint(p1, state, 18, P2_CALL_BUDGET);
    }
  }

  // Candidates for Pass C, collected during Pass B's enumeration so the
  // tree is walked once, not twice.
  const pcCands = [];
  // Pass B: improve. Keep enumerating phase-1 endpoints at every depth;
  // for each, a cheap bounded phase-2 search that only has to beat the
  // current best. The bound tightens with every improvement found.
  for (let d1 = h1; d1 <= 12 && nodes < nodeLimit && bestLen > 14; d1++) {
    const bound2 = () => bestLen - 1 - d1;
    const r = dfs1(tw0, fl0, sl0, sc0, 0, d1, -1, [], (p) => {
      if (nodes >= nodeLimit || bestLen <= 14) return true;
      if (bound2() < 0) return false;
      let state = start;
      for (const m of p) state = applyMove(state, MOVES[m]);
      const h2 = h2Of(state);
      if (d1 + h2 < bestLen) pcCands.push({ d1, p: p.slice(), state, h2 });
      if (h2 > bound2()) return false;
      const savedLimit = nodeLimit;
      nodeLimit = Math.min(savedLimit, nodes + P2B_CALL_BUDGET);
      const path = [];
      const rr = dfs2(cornerPermOf(state), edgePermOf(state), slicePermOf(state), 0, bound2(), -1, path);
      nodeLimit = savedLimit;
      if (rr === 1) {
        // Polish: the bounded search returns the first solution within the
        // bound, which is often longer than the shortest for this endpoint.
        // Re-solve it minimally (capped) to recover the lost move(s).
        const savedLimit2 = nodeLimit;
        nodeLimit = Math.min(savedLimit2, nodes + 500000);
        const shorter = solvePhase2(cornerPermOf(state), edgePermOf(state), slicePermOf(state), path.length - 1);
        nodeLimit = savedLimit2;
        const merged = mergeMoves(p.concat(shorter !== null ? shorter : path));
        if (merged.length < bestLen) { bestLen = merged.length; best = merged; }
      }
      return false;
    });
    if (r === 2) break;
  }

  // Pass C: minimal phase-2 over the most promising endpoints collected
  // during Pass B (same set Pass C used to re-enumerate for, now without
  // walking the tree a second time). Solved depth by depth, lowest h2
  // first within each depth, exactly as before.
  pcCands.sort((a, b) => (a.d1 - b.d1) || (a.h2 - b.h2));
  for (const { d1, p, state, h2 } of pcCands) {
    if (nodes >= nodeLimit || bestLen <= 14) break;
    if (d1 + h2 >= bestLen) continue;
    const savedLimit = nodeLimit;
    nodeLimit = Math.min(savedLimit, nodes + PC_CALL_BUDGET);
    const path = solvePhase2(cornerPermOf(state), edgePermOf(state), slicePermOf(state), bestLen - 1 - d1);
    nodeLimit = savedLimit;
    if (path !== null) {
      const merged = mergeMoves(p.concat(path));
      if (merged.length < bestLen) { bestLen = merged.length; best = merged; }
    }
  }

  // Pass D: phase-1 depth 13. The d1<=12 optimum is proven by Pass C,
  // but a 13-deep split can still beat it. Only run when the slack
  // (bestLen - 13) is at least 9: an endpoint then needs a phase-2
  // distance of 8 or less, and with 8 the candidate pool is in the
  // thousands; with 7 or less it is in the low hundreds and (on the
  // practice set) never pays. The enumeration is the expensive part
  // (~80-110M nodes per cube), so it is capped per cube and globally
  // across the set by node count, never by wall clock, so the run stays
  // deterministic and well inside the wall budget.
  if (bestLen >= 22) {
    const enumStart = nodes;
    const savedLimitD = nodeLimit;
    nodeLimit = nodes + PD_CUBE_BUDGET;
    const cands = [];
    dfs1(tw0, fl0, sl0, sc0, 0, 13, -1, [], (pp) => {
      if (nodes - enumStart + pdUsed >= PD_GLOBAL_BUDGET) return true;
      let state = start;
      for (const m of pp) state = applyMove(state, MOVES[m]);
      const h2 = h2Of(state);
      if (13 + h2 < bestLen) cands.push({ p: pp.slice(), state, h2 });
      return false;
    });
    nodeLimit = savedLimitD;
    pdUsed += nodes - enumStart;
    // The enumeration above pushed `nodes` past the 60M pass limit; give
    // the (cheap) candidate solves their own headroom.
    nodeLimit = nodes + 10000000;
    cands.sort((a, b) => a.h2 - b.h2);
    for (const { p, state, h2 } of cands) {
      if (nodes >= nodeLimit || bestLen <= 14) break;
      if (13 + h2 >= bestLen) continue;
      const savedLimit = nodeLimit;
      nodeLimit = Math.min(savedLimit, nodes + PC_CALL_BUDGET);
      const path = solvePhase2(cornerPermOf(state), edgePermOf(state), slicePermOf(state), bestLen - 1 - 13);
      nodeLimit = savedLimit;
      if (path !== null) {
        const merged = mergeMoves(p.concat(path));
        if (merged.length < bestLen) { bestLen = merged.length; best = merged; }
      }
    }
  }

  if (best === null) {
    // Should not happen: one more deterministic pass, phase 2 unbounded
    // within the remaining budget, to guarantee an answer.
    nodes = 0; nodeLimit = NODE_BUDGET;
    for (let d1 = h1; d1 <= 12 && best === null; d1++) {
      const r = dfs1(tw0, fl0, sl0, sc0, 0, d1, -1, [], (p) => {
        let state = start;
        for (const m of p) state = applyMove(state, MOVES[m]);
        const path = [];
        const rr = dfs2(cornerPermOf(state), edgePermOf(state), slicePermOf(state), 0, 18, -1, path);
        if (rr === 1) { best = mergeMoves(p.concat(path)); return true; }
        return false;
      });
      if (r === 2) break;
    }
  }
  return best ?? [];
}

// ---------------------------------------------------------------------------
// Driver: one run over the whole set. Writes only under MAKEFUN_OUTPUT_DIR.
// ---------------------------------------------------------------------------
const IN = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUT = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(IN).sort()) {
  const text = readFileSync(join(IN, id, 'cube.txt'), 'utf8');
  const cube = parseFacelets(text);
  const moves = solveCube(cube);
  mkdirSync(join(OUT, id), { recursive: true });
  writeFileSync(join(OUT, id, 'solution.txt'), moves.map((m) => MOVE_NAMES[m]).join(' ') + '\n');
}
