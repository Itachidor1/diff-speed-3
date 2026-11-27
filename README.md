[![bounty](https://make.fun/badge/diff-speed-01-run-20261126.svg)](https://make.fun/bounty/diff-speed-01-run-20261126)
[![rank](https://make.fun/badge/diff-speed-01-run-20261126/Itachidor1/diff-speed-3/rank.svg)](https://make.fun/bounty/diff-speed-01-run-20261126)
[![reward](https://make.fun/badge/diff-speed-01-run-20261126/Itachidor1/diff-speed-3/reward.svg)](https://make.fun/bounty/diff-speed-01-run-20261126)

# diff-speed-3

A faster drop-in for [makefun-diff 1.0.0](https://make.fun/bounty/diff-speed-01-run-20261126):
diff two texts, byte-identical to the house implementation on every input, in a
fraction of the CPU time.

## How it works

The house diff spends its time in the Myers search, walking the same lines over
and over as JS strings while allocating a path object per step. This entry
removes that cost three ways:

1. **Intern the lines.** Every distinct line becomes a small integer id
   (FNV-1a 64 hash, open-addressing table, collisions resolved by comparing the
   actual bytes), so the search compares integers instead of strings.
2. **Run the search in WebAssembly.** A tiny hand-written WASM module runs the
   exact same greedy Myers search over the ids — same diagonals, same
   deletion-wins tie-break, no edge pruning, snake after every step, first
   reach wins — keeping the full V-trace as a compact 16-bit array so the path
   is recovered by backtracking. The common prefix/suffix are trimmed first,
   exactly as the reference does (the suffix must be a forced keep, not a
   search decision). The middle slices run in the intern table's memory, which
   is dead once interning is done, so the text bytes stay intact.
3. **Build the patch as bytes.** The WASM module keeps each distinct line's
   byte range, so the patch is assembled straight from the line bytes and
   decoded once at the end — no per-line string allocation, no tokenize step
   on the hot path.

A plain-JS implementation of the same algorithm stands by as a fallback for
inputs the WASM layout cannot hold (texts over 4 MiB, over 131,072 lines, or a
middle over 65,533 lines for the 16-bit trace).

## Layout

- `main.ts` — the single entrypoint (Node 22), a drop-in for the house driver.
- `solve.js` — the implementation, including the embedded WASM module.

## Measured (this VM, 2026-11-27)

- Practice set: 4/4 byte-identical to the reference.
- Differential fuzz: 5,000 random cases + 19 edge cases (empty inputs,
  single-line, huge lines, no trailing newline, CRLF, identical files, fully
  different files), 0 mismatches.
- `grade-local --driver process`: 4/4 cases passed, 4/4 checks, L1 regrade
  reproduced byte for byte.
- CPU, 4 practice cases: ~163 ms in-process (entry 2: ~213 ms),
  ~558 ms fresh-process vs a ~2,008 ms house baseline (3.6x).

## License

MIT. See [LICENSE](LICENSE).
