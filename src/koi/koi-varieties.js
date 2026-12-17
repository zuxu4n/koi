// Koi varieties: who a fish is, derived deterministically from fish.seed (0..1).
//
// For every koi this module produces
//   • genes  – palette and skin parameters (a row of the gene texture), plus body-plan genes
//              (fin length, girth, tail splay) that the vertex shader uses
//   • a pattern tile – a small texture of smooth *fields* in (q, v) body coordinates:
//        r  hi field    (> 0.5 → red / gold patch)
//        g  sumi field  (> 0.5 → ink)
//        b  tone        (gentle variation inside every colour)
//        a  net mask    (where the scale reticulation shows)
//     The fragment shader thresholds the fields per scale, so patch edges stay crisp at any zoom and
//     follow the scale edges, while the tile itself can be tiny.

import { uOfQ, BODY_LEN } from './koi-geometry.js';
import { mulberry32, clamp, lerp, smoothstep } from '../core/rng.js';

// (About two texels per scale each way: the shader reads the fields once per scale, so more would be wasted.)
export const TILE_W = 64;
export const TILE_H = 32;
export const GENE_TEXELS = 8;

// ---------------------------------------------------------------------------------------------
// Colour. The pond is lit in linear HDR and tone-mapped, which washes out timid albedos, so the
// palette is authored as "how it should look in the sun just under the surface" (sRGB hex) and
// converted to the albedo that produces it.
// ---------------------------------------------------------------------------------------------
const KEY_LIGHT = 1.22; // irradiance on a sun-facing surface × exposure
function inverseFilmic(y) {
  y = Math.min(y, 0.95);
  const A = 2.43 * y - 2.51;
  const B = 0.59 * y - 0.03;
  const C = 0.14 * y;
  return (-B - Math.sqrt(Math.max(B * B - 4 * A * C, 0))) / (2 * A);
}
const toLinear = (c) => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
function paint(hex, gain = 1) {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((c) => Math.min(1.05, (inverseFilmic(toLinear(c / 255)) / KEY_LIGHT) * gain));
}
const mix3 = (a, b, t) => [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)];
const mul3 = (a, k) => [a[0] * k, a[1] * k, a[2] * k];

const C = {
  white: [0.78, 0.765, 0.725], // shiroji: snow white with a breath of warmth
  cream: [0.86, 0.8, 0.66],
  hi: paint('#e2401b'), // beni: vermilion
  hiDeep: paint('#d42a18'),
  hiOrange: paint('#ee6d1c'),
  sumi: [0.02, 0.021, 0.03], // lacquer black with a blue undertone
  gold: paint('#f2b52a'),
  goldDeep: paint('#e8961c'),
  platinum: [0.76, 0.78, 0.79],
  asagiNet: paint('#3d6f9c'),
  asagiSkin: paint('#cfe2ee'),
  tea: paint('#a97436'),
  teaDark: paint('#603a17'),
  slate: paint('#93abc0'),
  slateDark: paint('#52687c'),
  bronze: paint('#bd7624'),
  indigo: paint('#27364f'),
  pinkFin: [0.8, 0.73, 0.69],
};

// ---------------------------------------------------------------------------------------------
// Variety table. Fields:
//   base / belly / hi / sumi / fin / net   colours (linear albedo)
//   metal      0..1 metallic lustre (ogon)
//   net        reticulation: > 0 tints the scale centres with `netCol`, < 0 tints the rims
//   relief     strength of the per-scale normal
//   bleed      how far the body pattern runs into the fins
//   motoguro   ink blot at the pectoral base · stripes: ink stripes along fin rays
//   finAlpha   opacity of the fin membrane
// ---------------------------------------------------------------------------------------------
const V = {
  kohaku: { base: C.white, hi: C.hi, fin: C.white, finAlpha: 0.78, bleed: 0.55, blush: 0.55, recipe: 'kohaku' },
  sanke: { base: C.white, hi: C.hi, sumi: C.sumi, fin: C.white, finAlpha: 0.78, bleed: 0.45, stripes: 0.9, blush: 0.45, recipe: 'sanke' },
  showa: { base: C.white, hi: C.hiDeep, sumi: C.sumi, fin: C.white, finAlpha: 0.82, bleed: 0.5, motoguro: 1, recipe: 'showa' },
  tancho: { base: C.white, hi: C.hiDeep, fin: C.white, finAlpha: 0.74, bleed: 0.2, blush: 0.35, recipe: 'tancho' },
  yamabuki: { base: C.gold, belly: mix3(C.gold, C.cream, 0.45), fin: mix3(C.gold, C.cream, 0.35), finAlpha: 0.9, metal: 1, net: -0.4, netCol: C.goldDeep, relief: 1.25, bleed: 0.9, recipe: 'plain' },
  platinum: { base: C.platinum, fin: C.platinum, finAlpha: 0.88, metal: 1, net: -0.22, netCol: [0.6, 0.66, 0.72], relief: 1.25, bleed: 0.9, recipe: 'plain' },
  asagi: { base: C.asagiSkin, belly: C.white, hi: C.hiOrange, fin: C.pinkFin, finAlpha: 0.78, net: 0.92, netCol: C.asagiNet, bleed: 0.75, relief: 1.1, recipe: 'asagi' },
  utsuri: { base: C.white, sumi: C.sumi, fin: C.white, finAlpha: 0.84, bleed: 0.5, motoguro: 1, recipe: 'utsuri' },
  bekko: { base: C.white, sumi: C.sumi, fin: C.white, finAlpha: 0.78, bleed: 0.3, stripes: 0.7, blush: 0.4, recipe: 'bekko' },
  chagoi: { base: C.tea, belly: mix3(C.tea, C.cream, 0.5), fin: mix3(C.tea, C.cream, 0.25), finAlpha: 0.84, net: -0.75, netCol: C.teaDark, bleed: 0.9, relief: 1.1, recipe: 'plain' },
  kumonryu: { base: C.white, sumi: C.sumi, fin: [0.5, 0.52, 0.56], finAlpha: 0.84, bleed: 0.8, doitsu: 1, recipe: 'kumonryu' },
  benigoi: { base: C.hi, belly: mix3(C.hi, C.cream, 0.35), fin: mix3(C.hi, C.white, 0.55), finAlpha: 0.84, net: -0.35, netCol: C.hiDeep, bleed: 0.8, recipe: 'plain' },
  ochiba: { base: C.slate, belly: mix3(C.slate, C.white, 0.5), hi: C.bronze, fin: mix3(C.slate, C.white, 0.4), finAlpha: 0.82, net: -0.6, netCol: C.slateDark, bleed: 0.7, recipe: 'ochiba' },
  goshiki: { base: C.white, hi: C.hiDeep, fin: C.white, finAlpha: 0.8, net: 0.85, netCol: C.indigo, bleed: 0.5, recipe: 'goshiki' },
  kujaku: { base: C.platinum, hi: C.hiOrange, fin: C.platinum, finAlpha: 0.86, metal: 0.85, net: 0.7, netCol: [0.07, 0.075, 0.09], bleed: 0.6, relief: 1.2, recipe: 'kujaku' },
  hariwake: { base: C.platinum, hi: C.gold, fin: C.platinum, finAlpha: 0.86, metal: 0.9, net: -0.2, netCol: [0.62, 0.66, 0.7], bleed: 0.7, relief: 1.2, recipe: 'kohaku' },
};

// Seed → variety. 48 equal bins; Kohaku, Sanke and Showa own half of them so a random pond reads
// as classic koi, and evenly spread seeds (the specimen grid) walk through every variety.
const BINS = (
  'kohaku showa kohaku sanke sanke kohaku sanke tancho kohaku hariwake asagi showa ' +
  'kohaku bekko benigoi kohaku sanke utsuri tancho showa yamabuki kohaku yamabuki chagoi ' +
  'kohaku platinum kujaku sanke asagi kohaku ochiba showa goshiki kohaku showa yamabuki ' +
  'showa sanke platinum kumonryu kohaku asagi utsuri chagoi tancho utsuri kumonryu benigoi'
).split(' ');

export function varietyOf(seed) {
  const s = clamp(seed, 0, 0.999999);
  return BINS[Math.floor(s * BINS.length)];
}

// ---------------------------------------------------------------------------------------------
// Noise (CPU): gradient noise over a small repeating lattice of precomputed gradients, sampled on
// a cylinder so patterns wrap around the body. A koi's seed only picks *where* in the lattice its
// fields are read, so the inner loop is table lookups and a handful of multiplies: painting a koi
// takes well under a millisecond, and dropping a new one into the pond never costs a frame.
// ---------------------------------------------------------------------------------------------
const LATTICE = 32 * 32 * 32;
const GX = new Float32Array(LATTICE);
const GY = new Float32Array(LATTICE);
const GZ = new Float32Array(LATTICE);
{
  // the twelve edge directions of a cube, as in classic Perlin noise
  const E = [1, 1, 0, -1, 1, 0, 1, -1, 0, -1, -1, 0, 1, 0, 1, -1, 0, 1, 1, 0, -1, -1, 0, -1, 0, 1, 1, 0, -1, 1, 0, 1, -1, 0, -1, -1];
  const r = mulberry32(0x9e3779b9);
  for (let i = 0; i < LATTICE; i++) {
    const g = Math.floor(r() * 12) * 3;
    GX[i] = E[g];
    GY[i] = E[g + 1];
    GZ[i] = E[g + 2];
  }
}

function perlin(x, y, z) {
  const xf = Math.floor(x);
  const yf = Math.floor(y);
  const zf = Math.floor(z);
  const fx = x - xf;
  const fy = y - yf;
  const fz = z - zf;
  const x0 = xf & 31;
  const x1 = (x0 + 1) & 31;
  const y0 = (yf & 31) << 5;
  const y1 = ((yf + 1) & 31) << 5;
  const z0 = (zf & 31) << 10;
  const z1 = ((zf + 1) & 31) << 10;
  const u = fx * fx * fx * (fx * (fx * 6 - 15) + 10);
  const v = fy * fy * fy * (fy * (fy * 6 - 15) + 10);
  const w = fz * fz * fz * (fz * (fz * 6 - 15) + 10);
  const gx = fx - 1;
  const gy = fy - 1;
  const gz = fz - 1;
  let i = z0 | y0 | x0;
  const a = GX[i] * fx + GY[i] * fy + GZ[i] * fz;
  i = z0 | y0 | x1;
  const b = GX[i] * gx + GY[i] * fy + GZ[i] * fz;
  i = z0 | y1 | x0;
  const c = GX[i] * fx + GY[i] * gy + GZ[i] * fz;
  i = z0 | y1 | x1;
  const d = GX[i] * gx + GY[i] * gy + GZ[i] * fz;
  i = z1 | y0 | x0;
  const e = GX[i] * fx + GY[i] * fy + GZ[i] * gz;
  i = z1 | y0 | x1;
  const f = GX[i] * gx + GY[i] * fy + GZ[i] * gz;
  i = z1 | y1 | x0;
  const h = GX[i] * fx + GY[i] * gy + GZ[i] * gz;
  i = z1 | y1 | x1;
  const k = GX[i] * gx + GY[i] * gy + GZ[i] * gz;
  const ab = a + (b - a) * u;
  const cd = c + (d - c) * u;
  const ef = e + (f - e) * u;
  const hk = h + (k - h) * u;
  const lo = ab + (cd - ab) * v;
  const hi = ef + (hk - ef) * v;
  return lo + (hi - lo) * w;
}
/** Fractal noise, roughly -1..1 (σ ≈ 0.3). */
function fbm(x, y, z, octaves) {
  let s = 0.62 * perlin(x, y, z);
  if (octaves > 1) s += 0.31 * perlin(x * 2.03 + 11.7, y * 2.03 + 5.3, z * 2.03 + 3.1);
  if (octaves > 2) s += 0.155 * perlin(x * 4.12 + 7.9, y * 4.12 + 20.4, z * 4.12 + 13.6);
  return s * 1.5;
}

// ---------------------------------------------------------------------------------------------
// Pattern recipes. Each fills, for a point on the body, the hi field, the sumi field and the net
// mask (fields are signed: > 0 means "inside the patch"). `w` says how much of the later coverage
// balancing applies at that point (0 where a feature is placed by hand, like the head cap).
// ---------------------------------------------------------------------------------------------
const TWO_PI = Math.PI * 2;

function makeRecipe(kind, rnd) {
  const R = (a, b) => a + (b - a) * rnd();
  const O = () => ({ x: R(0, 32), y: R(0, 32), z: R(0, 32) }); // where in the noise this koi lives
  // shared ingredients
  const f1 = R(0.85, 1.25); // patch frequency
  const nSteps = Math.floor(R(0.4, 3.3));
  const cuts = [];
  for (let i = 0; i < nSteps; i++) cuts.push({ u: R(0.36, 0.86), w: R(0.03, 0.06), d: R(0.9, 1.7) });
  const headStyle = rnd(); // < 0.72 cap · < 0.86 clean white head · else cap + lipstick
  const headShift = R(-0.25, 0.25);
  const headSize = R(0.85, 1.15);
  const sumiFreq = R(1.7, 2.4);
  const oA = O();
  const oB = O();
  const oC = O();

  // Kohaku-style hi: islands along the back, stepped, with a clean nose, clean eyes and a white tail stop.
  const kohakuHi = (p, o, dorsalPull) => {
    const n = fbm(p.X * f1 + oA.x, p.Y * f1 + oA.y, p.Z * f1 + oA.z, 3);
    let f = n * 2.3 + (p.dorsal - 0.55) * dorsalPull + 0.3;
    let ragged = 0;
    for (let i = 0; i < cuts.length; i++) {
      const c = cuts[i];
      const t = (p.u - c.u) / c.w;
      if (t > -2.6 && t < 2.6) {
        // the white steps between the islands have ragged, organic sides
        if (ragged === 0) ragged = 0.7 + 0.6 * fbm(p.X * 2.1 + oB.x, p.Y * 2.1 + oB.y, p.Z * 2.1 + oB.z, 2);
        f -= c.d * Math.exp(-t * t) * ragged;
      }
    }
    f -= 1.5 * smoothstep(-0.15, -0.7, p.dorsal); // the belly stays white
    f -= 1.8 * smoothstep(0.86, 0.97, p.u); // ojime: a white gap before the tail
    // head: a rounded cap that stops short of the nose and never runs into the eyes
    const hw = 1 - smoothstep(0.215, 0.3, p.u);
    if (hw > 0) {
      const dx = (p.u - 0.19) / (0.09 * headSize);
      const dy = (p.th - headShift) / (0.74 * headSize);
      let cap = 1.0 - dx * dx - dy * dy + 0.9 * n;
      if (headStyle > 0.72 && headStyle < 0.86) cap = -1;
      if (headStyle >= 0.86) {
        const lx = (p.u - 0.03) / 0.028;
        const ly = p.th / 1.2;
        cap = Math.max(cap, 1 - lx * lx - ly * ly); // kuchibeni: a lipstick dot
      }
      // keep the eyes clear
      const ex = (p.u - 0.156) * BODY_LEN;
      const ey = (p.ath - 1.1) * 0.11;
      cap -= 1.6 * Math.exp(-(ex * ex + ey * ey) / (0.052 * 0.052));
      f = lerp(f, cap, hw);
      o.w = 1 - hw;
    }
    o.hi = f;
  };
  // Sanke / Bekko ink: a few crisp blots high on the back, never on the head.
  const spots = (p, freq) => {
    const n = fbm(p.X * freq + oC.x, p.Y * freq + oC.y, p.Z * freq + oC.z, 2);
    return n * 2.6 - 1.3 * (1 - smoothstep(0.1, 0.55, p.dorsal)) - 3 * (1 - smoothstep(0.27, 0.34, p.u));
  };
  // Showa / Utsuri ink: broad bands that wrap around the body, and across the head.
  const bands = (p) => {
    const n = fbm(p.X * f1 * 0.9 + oC.x, p.Y * f1 * 0.55 + oC.y, p.Z * f1 * 0.55 + oC.z, 3);
    return n * 2.6 - 0.5 * smoothstep(0.9, 1.0, p.u);
  };

  switch (kind) {
    case 'kohaku':
      return (p, o) => kohakuHi(p, o, 0.7);
    case 'sanke':
      return (p, o) => {
        kohakuHi(p, o, 0.7);
        o.sumi = spots(p, sumiFreq);
      };
    case 'bekko':
      return (p, o) => {
        o.sumi = spots(p, sumiFreq * 0.8);
      };
    case 'showa':
      return (p, o) => {
        const n = fbm(p.X * f1 * 1.1 + oA.x, p.Y * f1 + oA.y, p.Z * f1 + oA.z, 3);
        o.hi = n * 2.4 - 0.9 * smoothstep(-0.3, -0.85, p.dorsal) - 1.2 * smoothstep(0.02, 0.0, p.u - 0.05);
        o.sumi = bands(p);
      };
    case 'utsuri':
      return (p, o) => {
        o.sumi = bands(p);
      };
    case 'tancho': {
      const r0 = R(0.056, 0.07);
      const cu = R(0.168, 0.192);
      const wob = R(0, 10);
      return (p, o) => {
        const dx = (p.u - cu) * BODY_LEN;
        const dy = p.th * 0.11;
        const ang = Math.atan2(dy, dx);
        const rr = r0 * (1 + 0.07 * Math.sin(ang * 3 + wob) + 0.04 * Math.sin(ang * 5 - wob));
        o.hi = (rr - Math.hypot(dx, dy)) * 14;
      };
    }
    case 'asagi':
      return (p, o) => {
        const n = fbm(p.X * 1.6 + oA.x, p.Y * 1.6 + oA.y, p.Z * 1.6 + oA.z, 2);
        // red runs along the lower flanks and belly, over the cheeks and into the fin bases
        let hi = (p.ath - 1.72) * 2.6 + 0.7 * n - 2.2 * (1 - smoothstep(0.15, 0.27, p.u));
        const cx = (p.u - 0.236) / 0.058;
        const cy = (p.ath - 1.85) / 0.75;
        hi = Math.max(hi, (1 - cx * cx - cy * cy) * 1.4 + 0.3 * n);
        hi -= 1.2 * smoothstep(2.75, 3.1, p.ath) * (1 - smoothstep(0.3, 0.45, p.u));
        o.hi = hi;
        o.net = 1 - smoothstep(1.35, 1.85, p.ath);
      };
    case 'kumonryu':
      return (p, o) => {
        const n = fbm(p.X * 0.95 + oA.x, p.Y * 0.8 + oA.y, p.Z * 0.8 + oA.z, 3);
        const hx = (p.u - 0.15) / 0.11;
        o.sumi = p.dorsal * 0.75 + n * 2.4 - 1.3 * Math.exp(-hx * hx) * (0.4 + headStyle); // most have a pale, marbled head
      };
    case 'ochiba':
      return (p, o) => kohakuHi(p, o, 0.5);
    case 'goshiki':
      return (p, o) => kohakuHi(p, o, 0.7);
    case 'kujaku':
      return (p, o) => kohakuHi(p, o, 0.6);
    default:
      return () => {};
  }
}

// How much of the back each pigment should cover, [min, max] per individual. Noise alone would
// now and then produce an all-red Kohaku or a Showa with no white; instead every koi's fields are
// shifted so that its coverage lands on a value drawn from these ranges.
const BALANCE = {
  kohaku: { hi: [0.42, 0.7] },
  sanke: { hi: [0.4, 0.62], sumi: [0.06, 0.13] },
  bekko: { sumi: [0.1, 0.2] },
  showa: { hi: [0.42, 0.62], sumi: [0.3, 0.44] },
  utsuri: { sumi: [0.4, 0.55] },
  kumonryu: { sumi: [0.35, 0.6] },
  ochiba: { hi: [0.35, 0.55] },
  goshiki: { hi: [0.4, 0.62] },
  kujaku: { hi: [0.4, 0.6] },
};

const TEXELS = TILE_W * TILE_H;
const fHi = new Float32Array(TEXELS);
const fSumi = new Float32Array(TEXELS);
const fW = new Float32Array(TEXELS);
const fNet = new Float32Array(TEXELS);
let uCache = null;
let backIdx = null; // texels of the back as seen from above: the region the coverage is measured on
let backVal = null;

/** The value above which `share` of the back lies. */
function levelFor(field, share) {
  for (let i = 0; i < backIdx.length; i++) backVal[i] = field[backIdx[i]];
  backVal.sort();
  return backVal[Math.min(backVal.length - 1, Math.max(0, Math.round((1 - share) * (backVal.length - 1))))];
}

/** Paint the pattern tile of one koi into `data` (RGBA8, TILE_W × TILE_H) at byte `offset`. */
export function paintTile(data, offset, seed) {
  const variety = varietyOf(seed);
  const kind = V[variety].recipe;
  const seedInt = Math.floor(seed * 4294967295) >>> 0;
  const rnd = mulberry32(seedInt ^ 0x5bd1e995);
  const recipe = makeRecipe(kind, rnd);
  const tx = rnd() * 32;
  const ty = rnd() * 32;
  const tz = rnd() * 32;
  if (!uCache) {
    uCache = new Float32Array(TILE_W);
    for (let i = 0; i < TILE_W; i++) uCache[i] = uOfQ((i + 0.5) / TILE_W);
    const idx = [];
    for (let j = 0; j < TILE_H; j++) {
      const ath = Math.abs(((j + 0.5) / TILE_H - 0.5) * TWO_PI);
      for (let i = 0; i < TILE_W; i++) if (ath < 1.3 && uCache[i] > 0.32 && uCache[i] < 0.92) idx.push(j * TILE_W + i);
    }
    backIdx = Int32Array.from(idx);
    backVal = new Float32Array(idx.length);
  }

  // 1. raw fields
  const p = { u: 0, th: 0, ath: 0, dorsal: 0, X: 0, Y: 0, Z: 0 };
  const o = { hi: -1, sumi: -1, net: 1, w: 1 };
  for (let j = 0, k = 0; j < TILE_H; j++) {
    const th = ((j + 0.5) / TILE_H - 0.5) * TWO_PI;
    p.th = th;
    p.ath = Math.abs(th);
    p.dorsal = Math.cos(th);
    p.Y = Math.cos(th) * 0.52;
    p.Z = Math.sin(th) * 0.52;
    for (let i = 0; i < TILE_W; i++, k++) {
      p.u = uCache[i];
      p.X = p.u * 3.0;
      o.hi = -1;
      o.sumi = -1;
      o.net = 1;
      o.w = 1;
      recipe(p, o);
      fHi[k] = o.hi;
      fSumi[k] = o.sumi;
      fNet[k] = o.net;
      fW[k] = o.w;
      data[offset + k * 4 + 2] = clamp(Math.round((0.5 + 0.9 * perlin(p.X * 2.6 + tx, p.Y * 2.6 + ty, p.Z * 2.6 + tz)) * 255), 0, 255);
    }
  }

  // 2. balance the coverage, 3. encode
  const bal = BALANCE[kind];
  const hiShift = bal && bal.hi ? levelFor(fHi, lerp(bal.hi[0], bal.hi[1], rnd())) : 0;
  const sumiShift = bal && bal.sumi ? levelFor(fSumi, lerp(bal.sumi[0], bal.sumi[1], rnd())) : 0;
  const netFromHi = variety === 'goshiki'; // the indigo net only shows on the white ground
  for (let k = 0; k < TEXELS; k++) {
    const hi = fHi[k] - hiShift * fW[k];
    const sumi = fSumi[k] - sumiShift;
    const net = netFromHi ? 1 - smoothstep(-0.25, 0.1, hi) : fNet[k];
    const d = offset + k * 4;
    // (clamped by hand: the target is a plain Uint8Array)
    data[d] = clamp(Math.round((0.5 + hi * 0.55) * 255), 0, 255);
    data[d + 1] = clamp(Math.round((0.5 + sumi * 0.55) * 255), 0, 255);
    data[d + 3] = clamp(Math.round(net * 255), 0, 255);
  }
}

/**
 * Genes of one koi.
 *   out   Float32Array row of GENE_TEXELS RGBA texels (palette + skin parameters), written at `offset`
 *   returns the body-plan genes [finLength, girth, tailSplay (signed), phaseOffset]
 */
export function writeGenes(out, offset, seed, plan) {
  const name = varietyOf(seed);
  const v = V[name];
  const seedInt = Math.floor(seed * 4294967295) >>> 0;
  const rnd = mulberry32(seedInt ^ 0x1b873593);
  const R = (a, b) => a + (b - a) * rnd();

  // individual shades: no two reds are quite the same
  const warm = R(-1, 1);
  let hi = v.hi || C.hi;
  if (v.hi === C.hi || v.hi === C.hiDeep) hi = warm > 0 ? mix3(hi, C.hiOrange, warm * 0.4) : mix3(hi, C.hiDeep, -warm * 0.6);
  const value = R(0.95, 1.04);
  const base = mul3(v.base, value);
  const belly = v.belly ? mul3(v.belly, value) : mix3(base, C.white, 0.5);
  const sumi = v.sumi || C.sumi;
  const fin = v.fin || base;
  const netCol = v.netCol || [0, 0, 0];
  const ginrin = rnd() < 0.12 && !v.metal ? 1 : 0; // a few carry diamond scales

  const set = (i, r, g, b, a) => {
    const o = offset + i * 4;
    out[o] = r;
    out[o + 1] = g;
    out[o + 2] = b;
    out[o + 3] = a;
  };
  set(0, base[0], base[1], base[2], v.metal || 0);
  set(1, hi[0], hi[1], hi[2], v.hi ? 1 : 0);
  set(2, sumi[0], sumi[1], sumi[2], v.sumi ? 1 : 0);
  set(3, fin[0], fin[1], fin[2], v.finAlpha || 0.8);
  set(4, netCol[0], netCol[1], netCol[2], v.net || 0);
  set(5, ginrin, (v.relief || 1) * R(0.9, 1.1), v.blush || 0, v.doitsu || 0);
  set(6, v.bleed === undefined ? 0.5 : v.bleed, v.motoguro || 0, v.stripes || 0, 0);
  set(7, belly[0], belly[1], belly[2], 1);

  // body plan: a third of the pond are long-finned "butterfly" koi
  const butterfly = rnd() < 0.38;
  plan[0] = butterfly ? R(1.2, 1.4) : R(0.95, 1.12);
  plan[1] = R(0.95, 1.06);
  plan[2] = (rnd() < 0.5 ? -1 : 1) * R(0.8, 1.1);
  plan[3] = R(0, TWO_PI);
  return name;
}
