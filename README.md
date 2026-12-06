# Rubik's Cube solver — make.fun, 6 December 2026

One program, `main.ts` (Node 22), that answers a set of ten scrambled 3x3x3 cubes
with the shortest move strings it can find in the half-turn metric, inside one
60-second wall for the whole set, deterministically.

## How it works

The engine is Herbert Kociemba's two-phase algorithm (`cube.mjs` / `twophase.mjs`,
MIT — the kit's house baseline, itself a port of cubejs 1.3.2; see `NOTICE`).
The driver in `main.ts` is new, and it searches in two passes instead of one flat
search:

1. **Short hunt.** Each of the three whole-cube orientations (U/D, R/L and F/B as
   the up/down axis — the two-phase search tree depends on that axis) is searched
   with a tight cap of 18 moves and 2,000,000 nodes. Short solutions live in a
   much smaller tree, so a tight cap spends every node where a short answer can
   be found.
2. **Deepen.** The orientations are retried best-first with a 22-move cap and
   10,000,000 nodes each, chasing anything shorter than the best answer so far.

Either pass stops a cube as soon as a solution of 16 moves or fewer is found
(par is 14–16, so 16 is at most par+2). Every candidate is replayed on the
original cube before it is accepted, so a wrongly remapped orientation can never
ship a bad solution; the fallback is the baseline's own first-solution call.

## Determinism

Every search is cut off by a node count, never by the clock. The program reads
no clock, no environment variable as a source of variation, and no file outside
`/bot`, `/input` and `/output`, so two executions write byte-identical answers.

## Local run

```sh
mkdir -p out && MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

Practice set (from the kit): **706,888** — +25% over the house baseline's
564,967. A set of ten takes ~17s of CPU on one core locally, well inside the
60-second wall.
