// png-squeeze-01-run-20261127 — Squeeze screenshots into the smallest PNG.
// Node 22, stdlib only, erasable TypeScript. One run answers 8 instances
// (1280x720 RGBA) from MAKEFUN_INPUT_DIR (default /input) to
// MAKEFUN_OUTPUT_DIR (default /output), losslessly, deterministically.
//
// Strategy: per-instance colour-type reduction (palette / grey / grey+alpha /
// RGB / RGBA, with tRNS-key when applicable), adaptive per-row PNG filters
// (minsum/entropy cost), and an own DEFLATE encoder — lazy LZ77 with hash
// chains, per-block dynamic Huffman (fixed-Huffman comparison, stored
// fallback), block splitting. No zlib for output (zlib level 9 + Paeth IS
// the house baseline); node:zlib is used only to inflate the input PNGs.
//
// Determinism: no clock, no randomness, no environment-dependent variation.
// Work budgets (hash-chain caps, block size) are fixed constants chosen
// from input size only.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';

// ---------------------------------------------------------------- CRC-32 / Adler-32

const CRC_TABLE: Int32Array = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

export function crc32(bytes: Uint8Array, start = 0, end = bytes.length): number {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

export function adler32(bytes: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; ) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) {
      a += bytes[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ---------------------------------------------------------------- PNG codec

export const PNG_SIGNATURE: Uint8Array = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

export function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

/** Filter one row: cur (stride samples), prev (row above or null), bpp bytes per pixel. */
export function filterRow(type: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): void {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
    }
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

/** Sum of a filtered row's bytes read as signed (-128..127), absolute. */
export function signedSum(row: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

function ihdrOf(width: number, height: number, colourType: number): Uint8Array {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

const ascii = (s: string): Uint8Array => Uint8Array.from(s, (ch) => ch.charCodeAt(0));

function pngOf(chunks: Array<[string, Uint8Array]>): Uint8Array {
  let size = PNG_SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(PNG_SIGNATURE, 0);
  let at = PNG_SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

export type DecodedPng =
  | { ok: true; width: number; height: number; colourType: number; rgba: Uint8Array }
  | { ok: false; why: string };

/** Decode any PNG the contest accepts (bit depth 8, non-interlaced, colour types 0/2/3/4/6). */
export function decodePng(bytes: Uint8Array): DecodedPng {
  const fail = (why: string): DecodedPng => ({ ok: false, why });
  if (bytes.length < PNG_SIGNATURE.length || PNG_SIGNATURE.some((b, i) => bytes[i] !== b)) {
    return fail('it does not start with the PNG signature');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = PNG_SIGNATURE.length;
  let header: { width: number; height: number; colourType: number } | null = null;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  let idatDone = false;
  let ended = false;
  const allowed = ['IHDR', 'PLTE', 'tRNS', 'IDAT', 'IEND'];
  while (at < bytes.length) {
    if (ended) return fail('it holds bytes after IEND');
    if (at + 12 > bytes.length) return fail(`a chunk at byte ${at} is cut short`);
    const len = view.getUint32(at);
    if (len > 0x7fffffff || at + 12 + len > bytes.length) return fail(`the chunk at byte ${at} claims ${len} bytes the file does not hold`);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (!/^[A-Za-z]{4}$/.test(type)) return fail(`the chunk at byte ${at} has no chunk type (four letters)`);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) return fail(`the ${type} chunk at byte ${at} fails its CRC`);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (!allowed.includes(type)) return fail(`it holds a ${type} chunk, and only ${allowed.join(', ')} are read`);
    if (header === null && type !== 'IHDR') return fail(`its first chunk is ${type}, not IHDR`);
    if (type !== 'IDAT' && idat.length > 0) idatDone = true;
    if (type === 'IHDR') {
      if (header !== null) return fail('it holds IHDR twice');
      if (len !== 13) return fail('its IHDR is not 13 bytes');
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      const h = { width: dv.getUint32(0), height: dv.getUint32(4), depth: data[8], colourType: data[9], compression: data[10], filter: data[11], interlace: data[12] };
      if (h.width === 0 || h.height === 0) return fail('its width or height is 0');
      if (h.depth !== 8) return fail(`its bit depth is ${h.depth}, not 8`);
      if (!Object.hasOwn(CHANNELS, h.colourType)) return fail(`its colour type is ${h.colourType}, not 0, 2, 3, 4 or 6`);
      if (h.compression !== 0 || h.filter !== 0) return fail('its compression or filter method is not 0');
      if (h.interlace !== 0) return fail('it is interlaced');
      header = h;
    } else if (type === 'PLTE') {
      if (palette !== null) return fail('it holds PLTE twice');
      if (header!.colourType !== 3) return fail(`it holds PLTE with colour type ${header!.colourType} (only type 3 takes one)`);
      if (idat.length > 0) return fail('its PLTE follows IDAT');
      if (len === 0 || len % 3 !== 0 || len > 768) return fail('its PLTE is not 1 to 256 entries of 3 bytes');
      palette = data;
    } else if (type === 'tRNS') {
      if (trns !== null) return fail('it holds tRNS twice');
      if (idat.length > 0) return fail('its tRNS follows IDAT');
      const ct = header!.colourType;
      if (ct === 3) {
        if (palette === null) return fail('its tRNS comes before PLTE');
        if (len > palette.length / 3) return fail('its tRNS holds more entries than its palette');
      } else if (ct === 0 || ct === 2) {
        if (len !== (ct === 0 ? 2 : 6)) return fail(`its tRNS is not ${ct === 0 ? 2 : 6} bytes for colour type ${ct}`);
        for (let i = 0; i < len; i += 2) if (data[i] !== 0) return fail('its tRNS names a sample over 255');
      } else return fail(`it holds tRNS with colour type ${ct}`);
      trns = data;
    } else if (type === 'IDAT') {
      if (idatDone) return fail('its IDAT chunks are not in a row');
      if (header!.colourType === 3 && palette === null) return fail('its IDAT comes before PLTE (colour type 3 needs one)');
      idat.push(data);
    } else {
      if (len !== 0) return fail('its IEND is not empty');
      ended = true;
    }
  }
  if (!ended) return fail('it has no IEND');
  if (idat.length === 0) return fail('it has no IDAT');
  const { width, height, colourType } = header!;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  let raw: Uint8Array;
  try {
    const inflated = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), { maxOutputLength: expected + 1 });
    raw = new Uint8Array(inflated.buffer, inflated.byteOffset, inflated.length);
  } catch (err) {
    return fail(`its IDAT data is not one whole zlib stream of ${expected} bytes (${String(err && (err as Error).message).split('\n')[0]})`);
  }
  if (raw.length !== expected) return fail(`its IDAT data inflates to ${raw.length} bytes, not ${expected}`);
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    if (ft > 4) return fail(`row ${y} has filter type ${ft}`);
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
      }
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette!.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette![e * 3];
      lut[e * 4 + 1] = palette![e * 3 + 1];
      lut[e * 4 + 2] = palette![e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      if (e >= entries) return fail(`pixel (${i % width}, ${Math.floor(i / width)}) names palette entry ${e} of ${entries}`);
      rgba[d] = lut[e * 4];
      rgba[d + 1] = lut[e * 4 + 1];
      rgba[d + 2] = lut[e * 4 + 2];
      rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { ok: true, width, height, colourType, rgba };
}

// ---------------------------------------------------------------- Image analysis

export interface Colour {
  rgba: [number, number, number, number];
  word: number;
  count: number;
}

export interface Analysis {
  opaque: boolean;
  grey: boolean;
  colours: Colour[] | null; // null when more than 256 distinct colours
}

/** What the image holds: whether every pixel is opaque, whether every pixel is grey, its colours when at most 256. */
export function analyseImage(rgba: Uint8Array): Analysis {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map<number, number>();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = rgba[d] | (rgba[d + 1] << 8) | (rgba[d + 2] << 16) | (rgba[d + 3] << 24);
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  if (many) return { opaque, grey, colours: null };
  const colours: Colour[] = [...counts.keys()].map((c) => ({
    rgba: [c & 0xff, (c >>> 8) & 0xff, (c >>> 16) & 0xff, (c >>> 24) & 0xff] as [number, number, number, number],
    word: c,
    count: counts.get(c)!,
  }));
  return { opaque, grey, colours };
}

/**
 * The one fully transparent value (grey or RGB) the image may key by tRNS instead of an alpha channel: every pixel
 * opaque or that exact value at alpha 0, and no opaque pixel of the same value. Null when there is none.
 */
export function transparentKey(rgba: Uint8Array, grey: boolean): number | null {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

/** The image's samples in colour type `ct` (0, 2, 4 or 6) from its RGBA. */
export function samplesOf(rgba: Uint8Array, ct: number): Uint8Array {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

// ---------------------------------------------------------------- Palette forms

function paletteOrder(colours: Colour[], order: string): Colour[] {
  const lum = (c: Colour): number => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  return [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}

function paletteForm(rgba: Uint8Array, colours: Colour[], order: string): { plte: Uint8Array; trns: Uint8Array | null; indices: Uint8Array } {
  const entries = paletteOrder(colours, order);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const w = rgba[d] | (rgba[d + 1] << 8) | (rgba[d + 2] << 16) | (rgba[d + 3] << 24);
    indices[i] = index.get(w)!;
  }
  return { plte, trns, indices };
}

// ---------------------------------------------------------------- Candidate forms

export type FilterChoice = 'none' | 'minsum' | 'entropy' | 'brute';

export interface Form {
  colourType: number;
  bpp: number;
  samples: Uint8Array;
  plte: Uint8Array | null;
  trns: Uint8Array | null;
  filters: FilterChoice[];
}

/** The forms an image can be written in (same form space the scale compressor screens). */
export function formsOf(rgba: Uint8Array): Form[] {
  const { opaque, grey, colours } = analyseImage(rgba);
  const forms: Form[] = [];
  if (colours !== null) {
    for (const [order, filters] of [
      ['count', ['none']],
      ['luminance', ['none', 'brute']],
    ] as Array<[string, FilterChoice[]]>) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct: number;
  let trns: Uint8Array | null = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct]!;
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: ['none', 'brute', 'minsum', 'entropy'] });
  return forms;
}

// ---------------------------------------------------------------- Filter selection

// c * log2(c) for the entropy cost (c = 0 -> 0). Precomputed once; stride <= 5120 here.
const LOG_TAB: Float64Array = (() => {
  const t = new Float64Array(8192);
  for (let c = 1; c < t.length; c++) t[c] = c * Math.log2(c);
  return t;
})();

/** Entropy cost of a filtered row (lower is better): -sum over byte values of count*log2(count). */
function entropyCost(row: Uint8Array, hist: Uint16Array): number {
  hist.fill(0);
  for (let i = 0; i < row.length; i++) hist[row[i]]++;
  let s = 0;
  for (let i = 0; i < 256; i++) s += LOG_TAB[hist[i]];
  return -s;
}

export type FilterHeuristic = 'minsum' | 'entropy';

/**
 * The raw data of an image of `samples` (height rows of width x bpp samples), each row behind its filter byte.
 * `choice`:
 * - 'none': every row unfiltered. Screenshots repeat whole rows (text, flat areas, transparent
 *   background), and unfiltered rows let the compressor match them directly.
 * - 'minsum' / 'entropy': each row takes the filter type with the lowest estimated cost
 *   (least signed-sum / least byte entropy), the lower type on a tie.
 * - 'brute': each row takes the filter type whose row compresses smallest by zlib level 4
 *   with the previous 32 KiB of filtered data as dictionary — the same weighing the kit's
 *   own scale compressor uses. The final encoding is still this file's own DEFLATE;
 *   zlib is only the per-row selection oracle, never the output encoder.
 */
export function chooseFilters(
  samples: Uint8Array,
  width: number,
  height: number,
  bpp: number,
  choice: FilterChoice | FilterHeuristic,
): Uint8Array {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  if (choice === 'none') {
    for (let y = 0; y < height; y++) {
      raw[y * (stride + 1)] = 0;
      raw.set(samples.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
    }
    return raw;
  }
  if (choice === 'brute') return bruteFilters(samples, width, height, bpp);
  const trials: Uint8Array[] = [];
  for (let t = 0; t < 5; t++) trials.push(new Uint8Array(stride));
  const hist = new Uint16Array(256);
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trials[t]);
      const cost = choice === 'minsum' ? signedSum(trials[t]) : entropyCost(trials[t], hist);
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    const at = y * (stride + 1);
    raw[at] = type;
    raw.set(trials[type], at + 1);
  }
  return raw;
}

/** Per-row brute-force filter choice (see chooseFilters). */
function bruteFilters(samples: Uint8Array, width: number, height: number, bpp: number): Uint8Array {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trials: Uint8Array[] = [];
  for (let t = 0; t < 5; t++) {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    trials.push(row);
  }
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    const before = raw.subarray(Math.max(0, at - 32768), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trials[t].subarray(1));
      const comp = deflateSync(
        trials[t],
        before.length === 0 ? { level: 4, memLevel: 9 } : { level: 4, memLevel: 9, dictionary: before },
      );
      if (comp.length < best) {
        best = comp.length;
        type = t;
      }
    }
    raw[at] = type;
    raw.set(trials[type].subarray(1), at + 1);
  }
  return raw;
}

// ---------------------------------------------------------------- DEFLATE encoder (own implementation)

// Length codes 257..285: base length and extra bits, indexed by code-257.
const LENGTH_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LENGTH_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
// Distance codes 0..29: base distance and extra bits.
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
// Order the code-length code's lengths are written in.
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

const LEN_CODE_FOR: Uint8Array = (() => {
  const t = new Uint8Array(259);
  for (let len = 3; len <= 258; len++) {
    let c = 0;
    while (c < 28 && LENGTH_BASE[c + 1] <= len) c++;
    t[len] = c;
  }
  return t;
})();

const DIST_CODE_FOR: Uint8Array = (() => {
  const t = new Uint8Array(32769);
  for (let d = 1; d <= 32768; d++) {
    let c = 0;
    while (c < 29 && DIST_BASE[c + 1] <= d) c++;
    t[d] = c;
  }
  return t;
})();

/** Canonical Huffman codes from code lengths: {codes, rev} (rev = bit-reversed codes, written LSB-first). */
function canonicalCodes(lengths: Uint8Array, maxLen: number): { codes: Uint32Array; rev: Uint32Array } {
  const n = lengths.length;
  const codes = new Uint32Array(n);
  const rev = new Uint32Array(n);
  const blCount = new Uint16Array(maxLen + 1);
  for (let i = 0; i < n; i++) if (lengths[i] > 0) blCount[lengths[i]]++;
  const nextCode = new Uint32Array(maxLen + 1);
  let code = 0;
  for (let bits = 1; bits <= maxLen; bits++) {
    nextCode[bits] = code;
    code = (code + blCount[bits]) << 1;
  }
  for (let s = 0; s < n; s++) {
    const l = lengths[s];
    if (l === 0) continue;
    codes[s] = nextCode[l]++;
    let r = 0;
    let c = codes[s];
    for (let i = 0; i < l; i++) {
      r = (r << 1) | (c & 1);
      c >>>= 1;
    }
    rev[s] = r;
  }
  return { codes, rev };
}

const FIXED_LIT_LEN: Uint8Array = (() => {
  const t = new Uint8Array(288);
  for (let i = 0; i < 144; i++) t[i] = 8;
  for (let i = 144; i < 256; i++) t[i] = 9;
  for (let i = 256; i < 280; i++) t[i] = 7;
  for (let i = 280; i < 288; i++) t[i] = 8;
  return t;
})();
const FIXED_LIT = canonicalCodes(FIXED_LIT_LEN, 9);
const FIXED_DIST_LEN: Uint8Array = new Uint8Array(30).fill(5);
const FIXED_DIST = canonicalCodes(FIXED_DIST_LEN, 5);

/** Huffman tree depths for the symbols in `syms` with frequencies `freq` (heap merge, ties by node id). */
function huffmanDepths(freq: Uint32Array, syms: number[]): Uint8Array {
  const n = freq.length;
  const nodeFreq: number[] = [];
  const nodeSym: number[] = [];
  const nodeLeft: number[] = [];
  const nodeRight: number[] = [];
  for (const s of syms) {
    nodeFreq.push(freq[s]);
    nodeSym.push(s);
    nodeLeft.push(-1);
    nodeRight.push(-1);
  }
  const heap: number[] = [];
  const less = (a: number, b: number): boolean =>
    nodeFreq[a] !== nodeFreq[b] ? nodeFreq[a] < nodeFreq[b] : a < b;
  const push = (id: number): void => {
    heap.push(id);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (!less(heap[i], heap[p])) break;
      const tmp = heap[i];
      heap[i] = heap[p];
      heap[p] = tmp;
      i = p;
    }
  };
  const pop = (): number => {
    const top = heap[0];
    const last = heap.pop()!;
    if (heap.length > 0) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1;
        const r = l + 1;
        let m = i;
        if (l < heap.length && less(heap[l], heap[m])) m = l;
        if (r < heap.length && less(heap[r], heap[m])) m = r;
        if (m === i) break;
        const tmp = heap[i];
        heap[i] = heap[m];
        heap[m] = tmp;
        i = m;
      }
    }
    return top;
  };
  for (let i = 0; i < nodeFreq.length; i++) push(i);
  while (heap.length > 1) {
    const a = pop();
    const b = pop();
    const id = nodeFreq.length;
    nodeFreq.push(nodeFreq[a] + nodeFreq[b]);
    nodeSym.push(-1);
    nodeLeft.push(a);
    nodeRight.push(b);
    push(id);
  }
  const root = heap[0];
  const depths = new Uint8Array(n);
  const stack: number[] = [root];
  const dstack: number[] = [0];
  while (stack.length > 0) {
    const id = stack.pop()!;
    const d = dstack.pop()!;
    if (nodeSym[id] >= 0) depths[nodeSym[id]] = d;
    else {
      stack.push(nodeLeft[id]);
      dstack.push(d + 1);
      stack.push(nodeRight[id]);
      dstack.push(d + 1);
    }
  }
  return depths;
}

/**
 * Build a Huffman code from symbol frequencies, limiting code lengths to `maxLen`.
 * The unconstrained tree's length profile is repaired by tree surgery that preserves
 * Kraft's sum exactly (= 1, a complete code — the DEFLATE decoder rejects incomplete
 * literal/distance codes): while a length exceeds `maxLen`, prune a sibling pair at
 * the deepest level (two codes at L become one at L-1) and split a leaf at the
 * longest length below `maxLen` (one code at m becomes two at m+1). Both moves
 * keep Kraft at 1 and the code count constant; the deepest level strictly shrinks,
 * so this terminates. Lengths are then reassigned to symbols by decreasing frequency.
 */
export function buildHuffman(freq: Uint32Array, maxLen = 15): { lengths: Uint8Array; codes: Uint32Array; rev: Uint32Array } {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  const codes = new Uint32Array(n);
  const rev = new Uint32Array(n);
  const syms: number[] = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
  if (syms.length === 0) return { lengths, codes, rev };
  if (syms.length === 1) {
    lengths[syms[0]] = 1;
    return { lengths, codes, rev };
  }
  const depths = huffmanDepths(freq, syms);
  // Length profile of the unconstrained tree (depths can exceed maxLen).
  const MAXD = 288; // a Huffman tree over <= 288 symbols is at most 287 deep
  const blCount = new Uint32Array(MAXD + 1);
  let maxD = 0;
  for (const s of syms) {
    blCount[depths[s]]++;
    if (depths[s] > maxD) maxD = depths[s];
  }
  while (maxD > maxLen) {
    // Prune a sibling pair at the deepest level (its count there is even).
    blCount[maxD] -= 2;
    blCount[maxD - 1] += 1;
    // Split a leaf at the longest length below maxLen (a least-frequent symbol).
    let m = maxLen - 1;
    while (m > 0 && blCount[m] === 0) m--;
    if (m === 0) break; // unreachable for a complete tree (see analysis), defensive only
    blCount[m] -= 1;
    blCount[m + 1] += 2;
    while (maxD > 0 && blCount[maxD] === 0) maxD--;
  }
  // Reassign lengths to symbols by decreasing frequency (ties by symbol index).
  const ordered = [...syms].sort((a, b) => freq[b] - freq[a] || a - b);
  let oi = 0;
  for (let l = 1; l <= maxLen; l++) {
    for (let k = 0; k < blCount[l]; k++) {
      lengths[ordered[oi++]] = l;
    }
  }
  const canon = canonicalCodes(lengths, maxLen);
  return { lengths, codes: canon.codes, rev: canon.rev };
}

/** LSB-first bit writer over a growable byte buffer. */
class BitWriter {
  out: Uint8Array;
  pos = 0;
  bitBuf = 0;
  bitCnt = 0;

  constructor(capacity: number) {
    this.out = new Uint8Array(capacity);
  }

  grow(): void {
    const next = new Uint8Array(this.out.length * 2);
    next.set(this.out.subarray(0, this.pos));
    this.out = next;
  }

  putByte(b: number): void {
    if (this.pos >= this.out.length) this.grow();
    this.out[this.pos++] = b & 0xff;
  }

  /** Write the low `len` bits of `value`, least-significant bit first (len <= 15). */
  put(value: number, len: number): void {
    if (len === 0) return;
    this.bitBuf |= (value & ((1 << len) - 1)) << this.bitCnt;
    this.bitCnt += len;
    while (this.bitCnt >= 8) {
      if (this.pos >= this.out.length) this.grow();
      this.out[this.pos++] = this.bitBuf & 0xff;
      this.bitBuf >>>= 8;
      this.bitCnt -= 8;
    }
  }

  alignByte(): void {
    if (this.bitCnt > 0) {
      if (this.pos >= this.out.length) this.grow();
      this.out[this.pos++] = this.bitBuf & 0xff;
      this.bitBuf = 0;
      this.bitCnt = 0;
    }
  }

  bytes(): Uint8Array {
    return this.out.subarray(0, this.pos);
  }
}

// LZ77 ----------------------------------------------------------------

const HASH_SIZE = 32768;
const HASH_MASK = HASH_SIZE - 1;
const WSIZE = 32768;
const BLOCK_LEN = 262144;

function hashAt(data: Uint8Array, pos: number): number {
  return ((data[pos] << 10) ^ (data[pos + 1] << 5) ^ data[pos + 2]) & HASH_MASK;
}

/** Longest match at `pos` in the chain headed by `cand` (window 32 KiB, match cap 258). */
function longestMatch(
  data: Uint8Array,
  pos: number,
  cand: number,
  prev: Int32Array,
  maxChain: number,
  maxLen: number,
): { len: number; dist: number } {
  let bestLen = 0;
  let bestDist = 0;
  let chain = maxChain;
  const limit = pos - WSIZE;
  let c = cand;
  while (c >= 0 && c >= limit && chain-- > 0) {
    if (bestLen >= maxLen) break;
    if (bestLen > 0 && data[c + bestLen] !== data[pos + bestLen]) {
      c = prev[c];
      continue;
    }
    let l = 0;
    while (l < maxLen && data[c + l] === data[pos + l]) l++;
    if (l > bestLen) {
      bestLen = l;
      bestDist = pos - c;
      if (l >= maxLen) break;
      // A good match shortens the remaining search (zlib's good_length rule).
      if (l >= 32) chain = Math.min(chain, maxChain >> 2);
    }
    c = prev[c];
  }
  return { len: bestLen, dist: bestDist };
}

// Block emission --------------------------------------------------------

interface RleItem {
  sym: number;
  extra: number;
  extraBits: number;
}

/** RLE-encode a code-length sequence with DEFLATE's repeat codes 16/17/18. */
function rleLengths(seq: Uint8Array): { items: RleItem[]; freq: Uint32Array } {
  const items: RleItem[] = [];
  const freq = new Uint32Array(19);
  const push = (sym: number, extra: number, extraBits: number): void => {
    items.push({ sym, extra, extraBits });
    freq[sym]++;
  };
  let i = 0;
  while (i < seq.length) {
    const v = seq[i];
    const total = (() => {
      let run = 1;
      while (i + run < seq.length && seq[i + run] === v) run++;
      return run;
    })();
    let run = total;
    if (v === 0) {
      while (run >= 11) {
        const take = Math.min(run, 138);
        push(18, take - 11, 7);
        run -= take;
      }
      if (run >= 3) {
        push(17, run - 3, 3);
        run = 0;
      }
      while (run > 0) {
        push(0, 0, 0);
        run--;
      }
    } else {
      push(v, 0, 0);
      run--;
      while (run >= 3) {
        const take = Math.min(run, 6);
        push(16, take - 3, 2);
        run -= take;
      }
      while (run > 0) {
        push(v, 0, 0);
        run--;
      }
    }
    i += total;
  }
  return { items, freq };
}

function emitTokens(
  bw: BitWriter,
  syms: Uint16Array,
  lens: Uint16Array,
  dists: Uint16Array,
  count: number,
  litRev: Uint32Array,
  litLen: Uint8Array,
  distRev: Uint32Array,
  distLen: Uint8Array,
): void {
  for (let i = 0; i < count; i++) {
    const s = syms[i];
    if (s < 256) {
      bw.put(litRev[s], litLen[s]);
    } else {
      const lc = s - 257;
      bw.put(litRev[s], litLen[s]);
      const eb = LENGTH_EXTRA[lc];
      if (eb > 0) bw.put(lens[i] - LENGTH_BASE[lc], eb);
      const d = dists[i];
      const dc = DIST_CODE_FOR[d];
      bw.put(distRev[dc], distLen[dc]);
      const deb = DIST_EXTRA[dc];
      if (deb > 0) bw.put(d - DIST_BASE[dc], deb);
    }
  }
  bw.put(litRev[256], litLen[256]);
}

function emitBlock(
  bw: BitWriter,
  syms: Uint16Array,
  lens: Uint16Array,
  dists: Uint16Array,
  count: number,
  litFreq: Uint32Array,
  distFreq: Uint32Array,
  extraBits: number,
  blockRaw: Uint8Array,
  isLast: boolean,
): void {
  // Fixed-Huffman cost (bits).
  let fixedBits = 3 + extraBits;
  for (let i = 0; i < 288; i++) fixedBits += litFreq[i] * FIXED_LIT_LEN[i];
  for (let i = 0; i < 30; i++) fixedBits += distFreq[i] * 5;

  // Dynamic-Huffman preparation + cost.
  const lit = buildHuffman(litFreq, 15);
  const dist = buildHuffman(distFreq, 15);
  let hlit = 257;
  for (let i = 286; i >= 257; i--) {
    if (lit.lengths[i] > 0) {
      hlit = i + 1;
      break;
    }
  }
  let hdist = 1;
  for (let i = 29; i >= 0; i--) {
    if (dist.lengths[i] > 0) {
      hdist = i + 1;
      break;
    }
  }
  const seq = new Uint8Array(hlit + hdist);
  seq.set(lit.lengths.subarray(0, hlit), 0);
  seq.set(dist.lengths.subarray(0, hdist), hlit);
  const rle = rleLengths(seq);
  const cl = buildHuffman(rle.freq, 7);
  let hclen = 4;
  for (let i = CL_ORDER.length - 1; i >= 4; i--) {
    if (cl.lengths[CL_ORDER[i]] > 0) {
      hclen = i + 1;
      break;
    }
  }
  let dynamicBits = 3 + 5 + 5 + 4 + 3 * hclen + extraBits;
  for (const it of rle.items) dynamicBits += cl.lengths[it.sym];
  for (let i = 0; i < 288; i++) dynamicBits += litFreq[i] * lit.lengths[i];
  for (let i = 0; i < 30; i++) dynamicBits += distFreq[i] * dist.lengths[i];

  // Stored cost (only considered for small blocks; worst-case alignment pad).
  const storedBits = blockRaw.length <= 65535 ? 3 + 7 + 32 + blockRaw.length * 8 : Infinity;

  if (storedBits <= fixedBits && storedBits <= dynamicBits) {
    bw.put(isLast ? 1 : 0, 1);
    bw.put(0, 2);
    bw.alignByte();
    bw.putByte(blockRaw.length & 0xff);
    bw.putByte((blockRaw.length >>> 8) & 0xff);
    bw.putByte(~blockRaw.length & 0xff);
    bw.putByte((~blockRaw.length >>> 8) & 0xff);
    for (let i = 0; i < blockRaw.length; i++) bw.putByte(blockRaw[i]);
    return;
  }
  if (fixedBits <= dynamicBits) {
    bw.put(isLast ? 1 : 0, 1);
    bw.put(1, 2);
    emitTokens(bw, syms, lens, dists, count, FIXED_LIT.rev, FIXED_LIT_LEN, FIXED_DIST.rev, FIXED_DIST_LEN);
    return;
  }
  bw.put(isLast ? 1 : 0, 1);
  bw.put(2, 2);
  bw.put(hlit - 257, 5);
  bw.put(hdist - 1, 5);
  bw.put(hclen - 4, 4);
  for (let i = 0; i < hclen; i++) bw.put(cl.lengths[CL_ORDER[i]], 3);
  for (const it of rle.items) {
    bw.put(cl.rev[it.sym], cl.lengths[it.sym]);
    if (it.extraBits > 0) bw.put(it.extra, it.extraBits);
  }
  emitTokens(bw, syms, lens, dists, count, lit.rev, lit.lengths, dist.rev, dist.lengths);
}

/**
 * Compress `raw` into a zlib stream with the own DEFLATE encoder.
 * Deterministic: fixed work budgets chosen from input size only.
 */
export function deflateEncode(raw: Uint8Array): Uint8Array {
  const n = raw.length;
  if (n === 0) return Uint8Array.of(0x78, 0x9c, 0x03, 0x00, 0x00, 0x00, 0x00, 0x01);
  // Effort ladder (work-based, never clock-based): bigger inputs get shorter chains.
  const maxChain = n <= 1048576 ? 4096 : n <= 2097152 ? 1024 : n <= 3145728 ? 512 : 256;
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n);
  const bw = new BitWriter(n + (n >> 2) + 65536);
  bw.putByte(0x78);
  bw.putByte(0x9c);
  const syms = new Uint16Array(BLOCK_LEN + 300);
  const lens = new Uint16Array(BLOCK_LEN + 300);
  const dists = new Uint16Array(BLOCK_LEN + 300);
  const litFreq = new Uint32Array(288);
  const distFreq = new Uint32Array(30);
  let pos = 0;
  let inserted = 0;
  const insertUpTo = (p: number): void => {
    while (inserted < p && inserted + 3 <= n) {
      const h = hashAt(raw, inserted);
      prev[inserted] = head[h];
      head[h] = inserted;
      inserted++;
    }
    if (inserted < p) inserted = p;
  };
  while (pos < n) {
    const blockStart = pos;
    const blockEnd = Math.min(n, blockStart + BLOCK_LEN);
    let t = 0;
    litFreq.fill(0);
    distFreq.fill(0);
    litFreq[256] = 1;
    let extraBits = 0;
    while (pos < blockEnd) {
      let curLen = 0;
      let curDist = 0;
      if (pos + 3 <= n) {
        insertUpTo(pos);
        const m = longestMatch(raw, pos, head[hashAt(raw, pos)], prev, maxChain, Math.min(258, n - pos));
        curLen = m.len;
        curDist = m.dist;
      }
      if (curLen >= 3) {
        let nextLen = 0;
        if (pos + 1 + 3 <= n) {
          insertUpTo(pos + 1);
          nextLen = longestMatch(raw, pos + 1, head[hashAt(raw, pos + 1)], prev, maxChain, Math.min(258, n - pos - 1)).len;
        }
        if (nextLen > curLen) {
          const v = raw[pos];
          syms[t] = v;
          lens[t] = 0;
          dists[t] = 0;
          t++;
          litFreq[v]++;
          pos++;
          continue;
        }
        const lc = LEN_CODE_FOR[curLen];
        syms[t] = 257 + lc;
        lens[t] = curLen;
        dists[t] = curDist;
        t++;
        litFreq[257 + lc]++;
        const dc = DIST_CODE_FOR[curDist];
        distFreq[dc]++;
        extraBits += LENGTH_EXTRA[lc] + DIST_EXTRA[dc];
        pos += curLen;
      } else {
        const v = raw[pos];
        syms[t] = v;
        lens[t] = 0;
        dists[t] = 0;
        t++;
        litFreq[v]++;
        pos++;
      }
    }
    if (distFreq.every((x) => x === 0)) distFreq[0] = 1; // dynamic header needs >= 1 distance code
    emitBlock(bw, syms, lens, dists, t, litFreq, distFreq, extraBits, raw.subarray(blockStart, pos), pos >= n);
  }
  bw.alignByte();
  const ad = adler32(raw);
  bw.putByte((ad >>> 24) & 0xff);
  bw.putByte((ad >>> 16) & 0xff);
  bw.putByte((ad >>> 8) & 0xff);
  bw.putByte(ad & 0xff);
  return bw.bytes();
}

// ---------------------------------------------------------------- PNG assembly

/** The smallest PNG of an RGBA image, over every candidate form and filter choice. */
export function encodePng(rgba: Uint8Array, width: number, height: number): Uint8Array {
  let bestForm: Form | null = null;
  let bestZlib: Uint8Array | null = null;
  let bestTotal = Infinity;
  for (const form of formsOf(rgba)) {
    const chunks = (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
    for (const fc of form.filters) {
      const raw = chooseFilters(form.samples, width, height, form.bpp, fc);
      const zlib = deflateEncode(raw);
      const total = zlib.length + chunks;
      if (total < bestTotal) {
        bestTotal = total;
        bestForm = form;
        bestZlib = zlib;
      }
    }
  }
  if (bestForm === null || bestZlib === null) throw new Error('no candidate form');
  const form = bestForm;
  const chunks: Array<[string, Uint8Array]> = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', bestZlib]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ---------------------------------------------------------------- Entry point

function main(): void {
  const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
  const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  for (const id of readdirSync(I).sort()) {
    const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
    if (!image.ok) throw new Error(`${id}/image.png: ${image.why}`);
    mkdirSync(join(O, id), { recursive: true });
    writeFileSync(join(O, id, 'image.png'), encodePng(image.rgba, image.width, image.height));
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main();
}
