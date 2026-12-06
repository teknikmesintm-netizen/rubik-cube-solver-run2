// Rubik's Cube solver for make.fun's "Build the best Rubik's Cube solver, 6 December 2026".
//
// Engine: Herbert Kociemba's two-phase algorithm (cube.mjs / twophase.mjs, MIT, the kit's
// house baseline, itself a port of cubejs 1.3.2). The driver below is new work: it hunts for
// short solutions in two passes instead of one flat search.
//
//   Pass 1 — "short hunt": each of the three whole-cube orientations (U/D, R/L, F/B as the
//   up/down axis; the two-phase search tree depends on that axis) is searched with a tight
//   length cap of 18 moves and a small node budget. Short solutions live in a much smaller
//   tree, so a tight cap spends every node where a short answer can be found.
//   Pass 2 — "deepen": the orientations are retried best-first with a 22-move cap and a
//   larger budget, chasing anything shorter than the best answer so far.
//   Either pass stops the whole cube as soon as a solution of 16 moves or fewer is found
//   (par is 14-16, so 16 is at most par+2 and already near the top of the scoring curve).
//
// Every candidate answer is replayed on the original cube before it is accepted, so a
// wrongly remapped orientation can never ship a bad solution; the fallback is the baseline's
// own first-solution call, which always finds one.
//
// Determinism: every search is cut off by a NODE COUNT, never by the clock. The program
// reads no clock, no environment variable as a source of variation, and no file outside
// /bot, /input and /output, so two executions write byte-identical answers.
//
// Budgets (worst case 36M nodes for a cube, ~17s of CPU on one core locally for a set of
// ten, inside the 60-second wall with margin):
//   pass 1: 2,000,000 nodes per orientation, cap 18 moves
//   pass 2: 10,000,000 nodes per orientation, cap 22 moves
//
// Practice set (from the kit): 706,888 — +25% over the house baseline's 564,967.
//
// Local run on the practice set:
//   mkdir -p out && MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Cube, moveName } from './cube.mjs';
import { initTables, solve } from './twophase.mjs';

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

/** Pass 1: tight length cap, small budget — spend nodes only where a short answer lives. */
const HUNT_MAX = 18;
const HUNT_NODES = 2000000;
/** Pass 2: wider cap, larger budget, best orientation first. */
const DEEPEN_MAX = 22;
const DEEPEN_NODES = 10000000;
/** Stop the whole cube once a solution this short (or shorter) is found. */
const GOOD_ENOUGH = 16;
/** Longest solution any search may return (also the fallback's cap). */
const MAX_LENGTH = 22;

const FACES = 'URFDLB';

// ---------------------------------------------------------------- 3D facelet map
// Each facelet is located by a 3D position (x right, y up, z front) and an outward normal.
// The table gives, per face, the position of its top-left sticker (row 0, column 0) and the
// step vectors for rows and columns; this is read off the net in cube.mjs (U's rows run
// z -1..+1 with F at the bottom, R's columns run z +1..-1, F's columns run x -1..+1, D's
// rows run z +1..-1 with F at the top, L's columns run z -1..+1, B's columns run x +1..-1).
const FACE_TABLE = [
  { face: 'U', origin: [-1, 1, -1], rowStep: [0, 0, 1], colStep: [1, 0, 0], normal: [0, 1, 0] },
  { face: 'R', origin: [1, 1, 1], rowStep: [0, -1, 0], colStep: [0, 0, -1], normal: [1, 0, 0] },
  { face: 'F', origin: [-1, 1, 1], rowStep: [0, -1, 0], colStep: [1, 0, 0], normal: [0, 0, 1] },
  { face: 'D', origin: [-1, -1, 1], rowStep: [0, 0, -1], colStep: [1, 0, 0], normal: [0, -1, 0] },
  { face: 'L', origin: [-1, 1, -1], rowStep: [0, -1, 0], colStep: [0, 0, 1], normal: [-1, 0, 0] },
  { face: 'B', origin: [1, 1, -1], rowStep: [0, -1, 0], colStep: [-1, 0, 0], normal: [0, 0, -1] },
];

const add3 = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const scale3 = (a, k) => [a[0] * k, a[1] * k, a[2] * k];
const key3 = (p, n) => `${p[0]},${p[1]},${p[2]}|${n[0]},${n[1]},${n[2]}`;

const posOf = new Array(54);
const norOf = new Array(54);
const normalOfFace = {};
{
  const lookup = new Map();
  for (const spec of FACE_TABLE) {
    normalOfFace[spec.face] = spec.normal;
    const base = 9 * FACES.indexOf(spec.face);
    for (let r = 0; r < 3; r++) {
      for (let c = 0; c < 3; c++) {
        const i = base + r * 3 + c;
        posOf[i] = add3(spec.origin, add3(scale3(spec.rowStep, r), scale3(spec.colStep, c)));
        norOf[i] = spec.normal;
        lookup.set(key3(posOf[i], norOf[i]), i);
      }
    }
  }
  // Stash the lookup on the array for the rotation builder below (module scope, no export).
  posOf.lookup = lookup;
}
const faceOfNormal = (n) => {
  for (const f of FACES) {
    const m = normalOfFace[f];
    if (m[0] === n[0] && m[1] === n[1] && m[2] === n[2]) return f;
  }
  throw new Error(`no face has normal ${n}`);
};

// ---------------------------------------------------------------- whole-cube rotations
// A rotation is a 3x3 matrix given as a function on [x, y, z] (integer entries, so the
// inverse is its transpose: swap the roles of input and output coordinates). The two
// non-trivial rotations put R/L and F/B in the up/down seat:
//   rotF: 90 degrees clockwise as seen from F; the U/D axis becomes R/L.
//   rotR: 90 degrees clockwise as seen from R; the U/D axis becomes F/B.
// From the matrix alone this builder derives everything the driver needs: which source
// sticker lands on each facelet (perm), how colours are relabelled so the centres come
// back to their own faces (color), and how a move in the rotated frame maps back to the
// original frame (moveBack).
function buildRotation(name, mat) {
  // Inverse of a rotation matrix is its transpose: recover it by probing the basis.
  const inv = ([x, y, z]) => {
    // Solve mat([a, b, c]) = [x, y, z] by trying the six signed basis images is overkill;
    // a rotation matrix's inverse is its transpose, and these two matrices are their own
    // simple transposes, computed here by inverting the linear map on the basis vectors.
    const e = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
    const cols = e.map(mat); // images of the basis vectors
    // mat(v)[i] = sum_j cols[j][i] * v[j]; so inv(w)[j] = sum_i cols[j][i] * w[i].
    return [0, 1, 2].map((j) => cols[j][0] * x + cols[j][1] * y + cols[j][2] * z);
  };
  const perm = new Array(54);
  for (let i = 0; i < 54; i++) {
    perm[i] = posOf.lookup.get(key3(inv(posOf[i]), inv(norOf[i])));
  }
  const color = {};
  const moveBack = {};
  for (const f of FACES) {
    color[f] = faceOfNormal(mat(normalOfFace[f]));
    moveBack[f] = faceOfNormal(inv(normalOfFace[f]));
  }
  return { name, perm, color, moveBack };
}

const ROTATIONS = [
  { name: 'identity', perm: null, color: null, moveBack: null },
  buildRotation('rotF', ([x, y, z]) => [y, -x, z]),
  buildRotation('rotR', ([x, y, z]) => [x, z, -y]),
];

/** The facelet string of the cube rotated by `rot` (identity returns it unchanged). */
function rotateFacelets(s, rot) {
  if (!rot.perm) return s;
  const out = new Array(54);
  for (let i = 0; i < 54; i++) out[i] = rot.color[s[rot.perm[i]]];
  return out.join('');
}

/** Move numbers of the rotated frame mapped back to the original frame. */
function remapMoves(moves, rot) {
  if (!rot.moveBack) return moves.slice();
  return moves.map((m) => {
    const face = (m / 3) | 0;
    return FACES.indexOf(rot.moveBack[FACES[face]]) * 3 + (m % 3);
  });
}

// ---------------------------------------------------------------- the driver

initTables();

for (const id of readdirSync(I).sort()) {
  const facelets = readFileSync(join(I, id, 'cube.txt'), 'utf8').trim();
  const cube = Cube.fromFacelets(facelets);
  if (cube === null) throw new Error(`${id}/cube.txt names no cube`);

  // Try a candidate answer: remap it to the original frame and replay it on the
  // original cube. Only a replay that solves the cube is accepted.
  const accept = (moves, rot) => {
    if (moves === null) return null;
    const back = remapMoves(moves, rot);
    const check = Cube.fromFacelets(facelets);
    check.apply(back);
    return check.isSolved() ? back : null;
  };

  let best = null;
  const hunted = []; // per-orientation pass-1 lengths (Infinity when nothing was found)

  // Pass 1 — short hunt on every orientation.
  for (let o = 0; o < ROTATIONS.length; o++) {
    const rot = ROTATIONS[o];
    const rotated = rotateFacelets(facelets, rot);
    const rc = Cube.fromFacelets(rotated);
    let len = Infinity;
    if (rc !== null) {
      const r = solve(rc, { maxLength: HUNT_MAX, first: false, nodes: HUNT_NODES });
      const ok = accept(r.moves, rot);
      if (ok !== null) {
        len = ok.length;
        if (best === null || ok.length < best.length) best = ok;
      }
    }
    hunted.push(len);
    if (best !== null && best.length <= GOOD_ENOUGH) break;
  }

  // Pass 2 — deepen, best orientation first, while the answer is still improvable.
  if (best === null || best.length > GOOD_ENOUGH) {
    const order = ROTATIONS.map((_, o) => o).sort((a, b) => hunted[a] - hunted[b] || a - b);
    for (const o of order) {
      const rot = ROTATIONS[o];
      const rotated = rotateFacelets(facelets, rot);
      const rc = Cube.fromFacelets(rotated);
      if (rc === null) continue;
      const r = solve(rc, { maxLength: DEEPEN_MAX, first: false, nodes: DEEPEN_NODES });
      const ok = accept(r.moves, rot);
      if (ok !== null && (best === null || ok.length < best.length)) best = ok;
      if (best !== null && best.length <= GOOD_ENOUGH) break;
    }
  }

  if (best === null) {
    // Fallback: the baseline's own call, first solution of at most 22 moves. Always finds one.
    const r = solve(cube, { maxLength: MAX_LENGTH, first: true });
    best = r.moves ?? [];
  }

  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'solution.txt'), best.map(moveName).join(' ') + '\n');
}
