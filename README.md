# PNG Squeeze

[![make.fun](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/hurulsufi12-art/png-squeeze/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/hurulsufi12-art/png-squeeze/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

Squeeze 1280×720 screenshots into the smallest lossless PNG — an entry for
[make.fun's png-squeeze-01-run-20261127](https://make.fun/bounty/png-squeeze-01-run-20261127)
($100, 50 paid places).

## How it works

`main.ts` (Node 22, stdlib only, no dependencies) answers all 8 instances of a
set in one run, in under 60 seconds:

1. **Colour-type reduction, per instance** — palette (≤ 256 colours, transparent
   entries first, `tRNS`) for flat/alpha captures, grey (type 0) or grey+alpha
   (type 4) for grey captures, RGB (type 2) or RGBA (type 6) otherwise, with a
   `tRNS` key when a single fully-transparent value can stand in for an alpha
   channel. Every pixel decodes exactly, including a fully-transparent pixel's
   colour.
2. **Filter search, per form** — several filter strategies are tried (all rows
   unfiltered, fixed filters, per-row adaptive by minimum-sum / entropy, and
   per-row brute force weighed by zlib level 4 with a 32 KiB dictionary, as the
   kit's own scale compressor does) and the smallest result by actual encoded
   bytes wins. Unfiltered rows often win on screenshots: they let the
   compressor match whole repeated rows directly.
3. **An own DEFLATE encoder** — lazy LZ77 with hash chains (32 KiB window,
   work-based effort ladder, never clock-based), per-block dynamic Huffman
   codes (length-limited to 15 bits, fixed-Huffman comparison, stored fallback)
   and block splitting. No zlib for the output: zlib level 9 + Paeth *is* the
   house baseline, so the encoder has to beat it — and does (measured at or
   better than zlib level 9 on the practice set's filtered data).

Deterministic: no clock, no randomness, no environment-dependent variation —
two runs on the same set produce byte-identical outputs.

## Run

```sh
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

Reads `/input/<id>/image.png` (or `$MAKEFUN_INPUT_DIR`) and writes
`/output/<id>/image.png` (or `$MAKEFUN_OUTPUT_DIR`).

## Files

- `main.ts` — the whole entry (decoder, analysis, filters, DEFLATE, PNG writer)
- `README.md` — this file
- `LICENSE` — MIT

## License

MIT — see `LICENSE`.
