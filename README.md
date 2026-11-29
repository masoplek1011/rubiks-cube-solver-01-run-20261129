[![make.fun · rubiks-cube-solver-01-run-20261129](https://make.fun/badge/rubiks-cube-solver-01-run-20261129.svg)](https://make.fun/bounty/rubiks-cube-solver-01-run-20261129?utm_source=github&utm_medium=readme&utm_campaign=rubiks-cube-solver-01-run-20261129)
[![rank](https://make.fun/badge/rubiks-cube-solver-01-run-20261129/masoplek1011/rubiks-cube-solver-01-run-20261129/rank.svg)](https://make.fun/bounty/rubiks-cube-solver-01-run-20261129/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=rubiks-cube-solver-01-run-20261129)
[![reward](https://make.fun/badge/rubiks-cube-solver-01-run-20261129/masoplek1011/rubiks-cube-solver-01-run-20261129/reward.svg)](https://make.fun/bounty/rubiks-cube-solver-01-run-20261129?utm_source=github&utm_medium=readme&utm_campaign=rubiks-cube-solver-01-run-20261129)

# Rubik's Cube Solver

A fast, deterministic 3x3x3 Rubik's Cube solver written in plain TypeScript
(Node 22, standard library only, no dependencies, no network). It reads each
scrambled cube from `cube.txt` (54-letter facelet string, Kociemba order
U, R, F, D, L, B) and writes the shortest solution it can find to
`solution.txt`, as space-separated moves in the half-turn metric.

## How it works

Kociemba's two-phase algorithm, implemented from scratch with iterative
deepening (IDA*) search:

- **Phase 1** brings the cube into subgroup G1 (all edges and corners
  oriented, the four UD-slice edges back in the slice). It is guided by
  pruning tables built at runtime by BFS from the solved state, including a
  combined corner-twist + edge-flip table (2187 x 2048) that sees nine moves
  ahead.
- **Phase 2** solves inside G1 with the ten moves
  {U, U2, U', D, D2, D', R2, L2, F2, B2}, guided by combined
  corner-permutation x slice-permutation and edge-permutation x
  slice-permutation pruning tables.
- The search runs in two passes: the first secures a valid solution, the
  second keeps enumerating phase-1 endpoints with an ever-tightening
  phase-2 bound to shave moves off. Adjacent turns of the same face are
  merged at the phase junction.
- The search is bounded by a fixed **node count**, never by wall time, so two
  runs produce byte-identical output. On the practice set it averages about
  21 moves per cube in roughly 18 seconds for all ten cubes, well inside the
  60-second limit.

## Run it locally

```sh
mkdir -p out
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

`MAKEFUN_INPUT_DIR` defaults to `/input` and `MAKEFUN_OUTPUT_DIR` to
`/output`; the program creates `/output/<id>/` itself and writes only there.
