// Pond floor – the one-off texture bakes.
//
//   makeNoiseTextures()          two small tiling noise atlases, built on the CPU
//   FloorBaker.bake(job)         the world-space floor albedo: sand, ripple marks, pebbles in four
//                                sizes, moss, and the contact shading around every 3D rock
//
// The floor is baked in layers that are simply stacked with blending inside one render call:
//
//   field   (¼ res)  where things are: pebble density, moss, ripple strength (noise), then every
//                    rock / plant stamps its neighbourhood into it (max blend)
//   sand             base tone, ripple marks, grain, specks
//   pebbles × 2      grit and gravel                    ─┐ each pebble: jittered cell, random ellipse,
//   moss             fuzzy carpet where the field asks   │ paraboloid dome lit from the sun side,
//   pebbles × 2      pebbles and hand-sized stones      ─┘ soft contact shadow on whatever is below
//   contact          darkening around the 3D rocks
//
// The result is stored gamma-2 encoded (rgb = √albedo) in RGBA8, mip-mapped. One bake costs about
// as much as a handful of full-screen passes; it is repeated only when the pond is resized.
//
// All smooth noise in these shaders is looked up in the atlases rather than computed. Procedural
// fbm is cheap to run but very slow to *compile* (the HLSL back end on Windows needed over a
// second for the bake programs alone); with lookups they compile in a few milliseconds each.

import * as THREE from 'three';
import { GLSL, dummyCamera } from '../core/shared.js';
import { Rng } from '../core/rng.js';

// Colours shared with the rock / plant shaders (linear albedo).
export const SAND_LIGHT = [0.64, 0.55, 0.385];
export const SAND_DARK = [0.47, 0.4, 0.28];
export const MOSS_DARK = [0.105, 0.21, 0.05];
export const MOSS_LIGHT = [0.27, 0.42, 0.1];

const vec3 = (c) => `vec3(${c.map((v) => v.toFixed(4)).join(', ')})`;

const tri = new THREE.BufferGeometry();
tri.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3));
tri.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 2, 0, 0, 2], 2));

const fsVert = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

// ---------------------------------------------------------------------------------------------
// Tiling noise atlases (CPU)
//   grain  r: fine sand grain   g: soft mottling   b: speckles   a: clumpy fuzz (moss)
//          used by the bake and, at run time, by the floor / rock / plant shaders
//   fbm    four independent 4-octave gradient-noise fields; bake only
// ---------------------------------------------------------------------------------------------
const NOISE_SIZE = 256;
const FBM_GAIN = 2.2; // the fbm atlas is stored with this much extra contrast (decoded in the shaders)

/** out += amp × value noise with `period` cells per tile (smoothstep interpolation, wraps). */
function addValueNoise(out, size, period, amp, offset, rnd) {
  const lat = new Float32Array(period * period);
  for (let i = 0; i < lat.length; i++) lat[i] = rnd.float();
  const i0 = new Int32Array(size);
  const i1 = new Int32Array(size);
  const w = new Float32Array(size);
  for (let x = 0; x < size; x++) {
    const p = ((x + 0.5) / size) * period + offset;
    const i = Math.floor(p);
    const f = p - i;
    i0[x] = ((i % period) + period) % period;
    i1[x] = (i0[x] + 1) % period;
    w[x] = f * f * (3 - 2 * f);
  }
  for (let y = 0, k = 0; y < size; y++) {
    const r0 = i0[y] * period;
    const r1 = i1[y] * period;
    const wy = w[y];
    for (let x = 0; x < size; x++, k++) {
      const wx = w[x];
      const top = lat[r0 + i0[x]] + (lat[r0 + i1[x]] - lat[r0 + i0[x]]) * wx;
      const bot = lat[r1 + i0[x]] + (lat[r1 + i1[x]] - lat[r1 + i0[x]]) * wx;
      out[k] += amp * (top + (bot - top) * wy);
    }
  }
}

/** out += amp × gradient noise (≈ ±1) with `period` cells per tile (quintic interpolation, wraps). */
function addGradientNoise(out, size, period, amp, rnd) {
  const n = period * period;
  const gx = new Float32Array(n);
  const gy = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    gx[i] = rnd.float() * 2 - 1;
    gy[i] = rnd.float() * 2 - 1;
  }
  const i0 = new Int32Array(size);
  const i1 = new Int32Array(size);
  const fr = new Float32Array(size);
  const w = new Float32Array(size);
  for (let x = 0; x < size; x++) {
    const p = ((x + 0.5) / size) * period;
    const i = Math.floor(p);
    const f = p - i;
    i0[x] = i % period;
    i1[x] = (i + 1) % period;
    fr[x] = f;
    w[x] = f * f * f * (f * (f * 6 - 15) + 10);
  }
  const a16 = amp * 1.6;
  for (let y = 0, k = 0; y < size; y++) {
    const r0 = i0[y] * period;
    const r1 = i1[y] * period;
    const fy = fr[y];
    const wy = w[y];
    for (let x = 0; x < size; x++, k++) {
      const fx = fr[x];
      const wx = w[x];
      const c00 = r0 + i0[x];
      const c10 = r0 + i1[x];
      const c01 = r1 + i0[x];
      const c11 = r1 + i1[x];
      const a = gx[c00] * fx + gy[c00] * fy;
      const b = gx[c10] * (fx - 1) + gy[c10] * fy;
      const c = gx[c01] * fx + gy[c01] * (fy - 1);
      const d = gx[c11] * (fx - 1) + gy[c11] * (fy - 1);
      const top = a + (b - a) * wx;
      const bot = c + (d - c) * wx;
      out[k] += a16 * (top + (bot - top) * wy);
    }
  }
}

/** out = max(out, gain × one soft jittered dot per cell), `period` cells per tile, wraps. */
function addDots(out, size, period, gain, rnd) {
  const cell = size / period;
  for (let cy = 0; cy < period; cy++) {
    for (let cx = 0; cx < period; cx++) {
      const px = (cx + 0.5 + (rnd.float() - 0.5) * 0.7) * cell;
      const py = (cy + 0.5 + (rnd.float() - 0.5) * 0.7) * cell;
      const h = rnd.float();
      const r = (0.1 + 0.23 * h * h) * cell;
      const x0 = Math.floor(px - r);
      const x1 = Math.ceil(px + r);
      const y0 = Math.floor(py - r);
      const y1 = Math.ceil(py + r);
      for (let y = y0; y <= y1; y++) {
        const row = (((y % size) + size) % size) * size;
        for (let x = x0; x <= x1; x++) {
          const d = Math.hypot(x + 0.5 - px, y + 0.5 - py);
          let t = (r - d) / (0.45 * r);
          if (t <= 0) continue;
          if (t > 1) t = 1;
          const v = gain * t * t * (3 - 2 * t);
          const k = row + (((x % size) + size) % size);
          if (v > out[k]) out[k] = v;
        }
      }
    }
  }
}

function noiseTexture(data) {
  const t = new THREE.DataTexture(data, NOISE_SIZE, NOISE_SIZE, THREE.RGBAFormat, THREE.UnsignedByteType);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.minFilter = THREE.LinearMipmapLinearFilter;
  t.magFilter = THREE.LinearFilter;
  t.generateMipmaps = true;
  t.needsUpdate = true;
  return t;
}

/** Builds both atlases (about 20 ms of CPU, once). Returns { grain, fbm, dispose() }. */
export function makeNoiseTextures(seed = 90210) {
  const rnd = new Rng(seed);
  const S = NOISE_SIZE;
  const N = S * S;
  const byte = (v) => (v <= 0 ? 0 : v >= 1 ? 255 : Math.round(v * 255));

  const grain = new Float32Array(N);
  addValueNoise(grain, S, 128, 0.42, 0, rnd);
  addValueNoise(grain, S, 64, 0.33, 0.37, rnd);
  addValueNoise(grain, S, 256, 0.25, 0.61, rnd);
  const mottle = new Float32Array(N);
  addValueNoise(mottle, S, 8, 0.5, 0.2, rnd);
  addValueNoise(mottle, S, 16, 0.3, 0.7, rnd);
  addValueNoise(mottle, S, 32, 0.2, 0.4, rnd);
  const speck = new Float32Array(N);
  addDots(speck, S, 40, 1.0, rnd);
  addDots(speck, S, 72, 0.7, rnd);
  const fuzz = new Float32Array(N);
  addValueNoise(fuzz, S, 48, 0.55, 0.9, rnd);
  addValueNoise(fuzz, S, 96, 0.3, 0.1, rnd);
  addValueNoise(fuzz, S, 20, 0.15, 0.5, rnd);
  const g = new Uint8Array(N * 4);
  for (let i = 0, k = 0; i < N; i++, k += 4) {
    g[k] = byte(grain[i]);
    g[k + 1] = byte(mottle[i]);
    g[k + 2] = byte(speck[i]);
    g[k + 3] = byte(fuzz[i]);
  }

  const f = new Uint8Array(N * 4);
  const field = new Float32Array(N);
  for (let c = 0; c < 4; c++) {
    field.fill(0);
    for (let o = 0; o < 4; o++) addGradientNoise(field, S, 8 << o, 0.5 / (1 << o), rnd);
    for (let i = 0; i < N; i++) f[i * 4 + c] = byte(0.5 + 0.55 * FBM_GAIN * field[i]);
  }

  const out = { grain: noiseTexture(g), fbm: noiseTexture(f) };
  out.dispose = () => {
    out.grain.dispose();
    out.fbm.dispose();
  };
  return out;
}

// Texture-based stand-ins for the procedural noise functions.
const noiseLookups = /* glsl */ `
uniform sampler2D tFbm;      // four independent tiling fbm fields
uniform sampler2D tGrain;    // r: fine grain   g: soft mottling   b: speckles   a: clumpy fuzz
const mat2 ROT = mat2(0.8, 0.6, -0.6, 0.8);
// Four independent fields with the statistics of fbm(p * k): 0..1, centred on 0.5.
// Two taps at unrelated scales and angles, so the tile never shows.
vec4 fbm4(vec2 p, float k) {
  vec4 a = texture2D(tFbm, p * (k * 0.125));
  vec4 b = texture2D(tFbm, (ROT * p) * (k * 0.1037) + 0.37).gbar;
  return 0.5 + (a + b - 1.0) * ${(0.7071 / FBM_GAIN).toFixed(4)};
}
`;

// ---------------------------------------------------------------------------------------------
// Field pass
//   r: closeness to a 3D rock (1 at its rim)   g: pebble density   b: moss / plant bed   a: ripple-mark strength
// ---------------------------------------------------------------------------------------------
const bakeHead = /* glsl */ `
uniform vec4 uRect;      // world rectangle of the bake: x0, z0, width, height
uniform vec2 uSeed;      // pattern offset (per pond seed)
varying vec2 vUv;
`;

const fieldFrag = /* glsl */ `
${bakeHead}
uniform vec2 uFrame;     // half size of the floor rectangle the camera sees
${noiseLookups}
void main() {
  vec2 p = uRect.xy + vUv * uRect.zw;
  vec2 ps = p + uSeed;
  // 0 in the open middle → 1 at the rim of the picture (rounded rectangle)
  vec2 f = abs(p) / uFrame;
  float rim = clamp(length(max(f - 0.42, 0.0)) / 0.58, 0.0, 1.4);
  float edge = smoothstep(0.25, 1.0, rim);

  vec4 n = fbm4(ps, 0.3);                  // r: gravel drifts   b: moss   a: ripple-mark patches
  float streak = fbm4(vec2(ps.x * 0.85 + ps.y * 0.22, ps.y * 0.36 - ps.x * 0.12) + 40.0, 1.0).g;   // long, wind-blown drifts
  float dens = 0.05 + 0.68 * smoothstep(0.5, 0.72, n.r * 0.55 + streak * 0.45) + 0.36 * edge;
  float moss = smoothstep(0.52, 0.78, n.b) * (0.25 + 0.4 * edge);
  float rip = smoothstep(0.3, 0.62, n.a) * (1.0 - 0.75 * smoothstep(0.35, 0.75, dens));

  gl_FragColor = vec4(0.0, dens, moss, rip);
}
`;

const stampVert = /* glsl */ `
uniform vec4 uRect;
attribute vec4 iFoot;    // x, z, radius x, radius z (local axes)
attribute vec4 iFoot2;   // yaw, reach, moss, kind (0 rock, 1 plant bed)
varying vec2 vLocal;
varying vec4 vFoot;
varying vec4 vFoot2;
void main() {
  float ext = max(iFoot.z, iFoot.w) + iFoot2.y;
  vec2 off = position.xy * ext;
  float c = cos(iFoot2.x), s = sin(iFoot2.x);
  vLocal = vec2(c * off.x + s * off.y, c * off.y - s * off.x);
  vFoot = iFoot;
  vFoot2 = iFoot2;
  vec2 uv = (iFoot.xy + off - uRect.xy) / uRect.zw;
  gl_Position = vec4(uv * 2.0 - 1.0, 0.0, 1.0);
}
`;

const stampFrag = /* glsl */ `
varying vec2 vLocal;
varying vec4 vFoot;
varying vec4 vFoot2;
void main() {
  float d = length(vLocal / vFoot.zw);                 // 1 on the rim of the footprint
  float rAvg = 0.5 * (vFoot.z + vFoot.w);
  float dist = max(d - 1.0, 0.0) * rAvg;               // ≈ world distance outside the rim
  float reach = vFoot2.y;
  if (vFoot2.w < 0.5) {
    float prox = 1.0 - clamp(dist / (0.16 + 0.42 * rAvg), 0.0, 1.0);
    float dens = 0.85 * (1.0 - smoothstep(0.0, reach, dist));
    float moss = vFoot2.z * (1.0 - smoothstep(0.0, reach * 0.8, dist));
    gl_FragColor = vec4(prox * prox, dens, moss, 0.0);
  } else {
    float bed = 1.0 - smoothstep(0.2, 1.0, d);
    gl_FragColor = vec4(0.0, 0.3 * bed, 0.85 * bed, 0.0);
  }
}
`;

// ---------------------------------------------------------------------------------------------
// Sand
// ---------------------------------------------------------------------------------------------
const sandFrag = /* glsl */ `
${bakeHead}
uniform sampler2D tField;
uniform vec2 uSunXZ;     // unit vector on the floor pointing toward the sun
uniform float uTexel;    // world size of one texel
${GLSL.noise}
${noiseLookups}

const vec3 SAND_LIGHT = ${vec3(SAND_LIGHT)};
const vec3 SAND_DARK = ${vec3(SAND_DARK)};

// One family of ripple marks: returns (light, trough) for wave direction D.
vec2 ripples(vec2 q, vec2 D, float k) {
  float ph = dot(q, D) * k;
  ph += 0.4 * sin(ph);                                   // sharper crests, wider troughs
  float lit = -cos(ph) * dot(D, uSunXZ);                 // slopes facing the sun
  return vec2(lit, 0.5 - 0.5 * sin(ph));
}

void main() {
  vec2 p = uRect.xy + vUv * uRect.zw;
  vec2 ps = p + uSeed;
  vec4 fld = texture2D(tField, vUv);

  // --- tone: broad damp / dry patches and a slow warm-cool drift ---
  vec4 nLow = fbm4(ps, 0.27);              // r: broad tone   g, b: ripple meander   a: which ripple family
  vec4 nMid = fbm4(ps + 13.0, 1.0);        // r: mid tone   g: warm / cool   b, a: fine meander
  float broad = nLow.r;
  float tone = smoothstep(0.28, 0.72, broad * 0.62 + nMid.r * 0.38);
  vec3 sand = mix(SAND_DARK, SAND_LIGHT, tone);
  sand *= mix(vec3(0.95, 1.0, 1.06), vec3(1.07, 0.99, 0.87), nMid.g);

  // --- ripple marks ---
  // Fine marks: two crossing families, meandering, strongest in the open patches.
  vec2 warp = (nLow.gb - 0.5) * 2.4 + (nMid.ba - 0.5) * 0.4;
  vec2 q = p + warp;
  float which = smoothstep(0.4, 0.6, nLow.a);
  vec2 r1 = ripples(q, vec2(0.875, 0.485), 27.0);
  vec2 r2 = ripples(q, vec2(0.93, -0.37), 22.0);
  vec2 rp = mix(r1, r2, which);
  float open = 1.0 - 0.8 * fld.r;
  float rAmp = fld.a * open;
  sand *= 1.0 + rAmp * (0.1 * rp.x - 0.06 * rp.y);
  // Broad sand waves: the structure that still reads through dancing caustics.
  vec2 rb = ripples(p + warp * 1.5, vec2(0.45, 0.893), 8.2);
  float bAmp = smoothstep(0.3, 0.6, broad) * open * (1.0 - 0.65 * smoothstep(0.3, 0.75, fld.g));
  sand *= 1.0 + bAmp * (0.085 * rb.x - 0.05 * rb.y);

  // --- grain: two taps of the grain atlas plus a per-texel sparkle ---
  float gr = texture2D(tGrain, ps * 0.343).r + texture2D(tGrain, (ROT * ps) * 0.211 + 0.5).r - 1.0;
  float g3 = hash21(floor(p / uTexel) + 0.5);
  sand *= 1.0 + 0.62 * gr + 0.1 * (g3 - 0.5);

  // --- specks: shell crumbs, dark grains, a few rusty ones ---
  vec2 sc = p / 0.047;
  vec2 cell = floor(sc);
  vec3 h = hash33(vec3(cell, 4.2));
  vec3 h2 = hash33(vec3(cell, 8.6));
  float rr = mix(0.14, 0.3, h2.x);
  float dot_ = (1.0 - smoothstep(rr * 0.45, rr, length(fract(sc) - 0.5 - (h.xy - 0.5) * 0.4)));
  float present = step(h.z, 0.11);
  vec3 speckCol = h2.y < 0.45 ? vec3(0.24, 0.2, 0.15) : (h2.y < 0.88 ? vec3(0.82, 0.8, 0.72) : vec3(0.6, 0.32, 0.16));
  sand = mix(sand, speckCol, dot_ * present * 0.6);

  // --- damp, darker sand where plants root and right against the stones ---
  sand *= 1.0 - 0.2 * smoothstep(0.1, 0.8, fld.b);
  sand *= 1.0 - 0.1 * fld.r;

  // alpha: how much bare sand shows here (pebble layers multiply it down)
  gl_FragColor = vec4(sqrt(max(sand, 0.0)), 1.0);
}
`;

// ---------------------------------------------------------------------------------------------
// Pebbles (one program, drawn four times with different cell sizes)
// ---------------------------------------------------------------------------------------------
const pebbleFrag = /* glsl */ `
${bakeHead}
uniform sampler2D tField;
uniform vec2 uSunXZ;
uniform float uTexel;
uniform float uCell;     // cell size, world units
uniform float uLayer;    // hash salt
uniform vec2 uRad;       // min / max radius as a fraction of the cell
uniform vec2 uDens;      // bias, gain on the density field
uniform float uRelief;   // dome height relative to the radius
uniform float uDetail;   // 0: tiny grit (flat colour), 1: full surface detail
uniform float uShadow;   // strength of the contact shadow
uniform float uSandMix;  // how far the colours lean toward the sand (grit is mostly sand-coloured)
${GLSL.noise}
${noiseLookups}

// Palette, picked by a hash (written as a chain of selects: no branches, quick to compile).
vec3 pebbleColor(float h) {
  vec3 c = vec3(0.22, 0.29, 0.4);                           // blue slate
  c = mix(c, vec3(0.44, 0.45, 0.45), step(0.17, h));        // grey granite
  c = mix(c, vec3(0.58, 0.45, 0.27), step(0.32, h));        // tan
  c = mix(c, vec3(0.66, 0.55, 0.38), step(0.5, h));         // sandstone
  c = mix(c, vec3(0.6, 0.28, 0.14), step(0.62, h));         // terracotta
  c = mix(c, vec3(0.15, 0.16, 0.19), step(0.75, h));        // basalt
  c = mix(c, vec3(0.8, 0.79, 0.73), step(0.82, h));         // white quartz
  c = mix(c, vec3(0.64, 0.5, 0.16), step(0.91, h));         // ochre
  c = mix(c, vec3(0.27, 0.42, 0.3), step(0.96, h));         // green serpentine
  return c;
}

const vec3 SAND_MID = ${vec3(SAND_LIGHT.map((v, i) => 0.6 * v + 0.4 * SAND_DARK[i]))};

// The winning pebble so far at this pixel.
struct Pebble {
  float h;      // dome height here (-1: none)
  float own;    // its own contact shadow term
  float r;      // radius
  vec2 q;       // position inside it, unit disc
  vec2 cs;      // orientation
  vec2 rr;      // radii along its axes
  vec2 g;       // cell
  vec3 h2;      // its random numbers
};

// One cell holds at most one pebble. Deliberately free of branches: early-outs here made the
// program markedly slower to compile, and the bake runs once, so the wasted arithmetic is free.
void pebbleCell(vec2 g, vec2 p, inout Pebble best, inout float shadowAll) {
  vec3 h1 = hash33(vec3(g, uLayer));
  vec2 c = (g + 0.5 + (h1.xy - 0.5) * 0.8) * uCell;
  vec4 fl = textureLod(tField, (c - uRect.xy) / uRect.zw, 0.0);
  float act = smoothstep(0.0, 0.28, uDens.x + uDens.y * fl.g - h1.z);
  act *= 1.0 - smoothstep(0.75, 1.0, fl.r) * 0.6;           // fewer right under the 3D stones
  float on = step(0.004, act);                               // is there a pebble in this cell at all?
  vec3 h2 = hash33(vec3(g, uLayer + 5.3));
  float r = uCell * mix(uRad.x, uRad.y, h2.x * h2.x) * (0.45 + 0.55 * act);
  float ang = h2.y * 6.2831853;
  vec2 cs = vec2(cos(ang), sin(ang));
  vec2 rr = r * vec2(1.0, mix(0.58, 1.0, h2.z));
  vec2 d = p - c;
  vec2 qn = vec2(dot(d, cs), dot(d, vec2(-cs.y, cs.x))) / rr;
  float d2 = dot(qn, qn);
  // soft contact shadow, pushed away from the sun
  vec2 ds = d + uSunXZ * (r * 0.3);
  vec2 qs = vec2(dot(ds, cs), dot(ds, vec2(-cs.y, cs.x))) / rr;
  float own = 1.0 - on * uShadow * (1.0 - smoothstep(0.8, 1.55, length(qs)));
  shadowAll *= own;
  float hgt = (1.0 - d2) * r;                                // bigger pebbles lie on top
  float take = on * step(d2, 1.0) * step(best.h, hgt);
  best.h = mix(best.h, hgt, take);
  best.own = mix(best.own, own, take);
  best.r = mix(best.r, r, take);
  best.q = mix(best.q, qn, take);
  best.cs = mix(best.cs, cs, take);
  best.rr = mix(best.rr, rr, take);
  best.g = mix(best.g, g, take);
  best.h2 = mix(best.h2, h2, take);
}

void main() {
  vec2 p = uRect.xy + vUv * uRect.zw;
  vec2 g0 = floor(p / uCell - 0.5);

  Pebble best = Pebble(-1.0, 1.0, 1.0, vec2(0.0), vec2(1.0, 0.0), vec2(1.0), vec2(0.0), vec3(0.0));
  float shadowAll = 1.0;
  for (int k = 0; k < 4; k++) pebbleCell(g0 + vec2(float(k & 1), float(k >> 1)), p, best, shadowAll);
  float bestH = best.h, bestOwn = best.own, br = best.r;
  vec2 bq = best.q, bcs = best.cs, brr = best.rr, bg = best.g;
  vec3 bh2 = best.h2;

  // Surface detail lookups. They sit outside the branch below: screen-space derivatives (and
  // with them the mip level) are undefined inside non-uniform control flow.
  vec3 h3 = hash33(vec3(bg, uLayer + 11.9));
  float grainTap = texture2D(tGrain, p * 0.23 + h3.xy).r;
  float speckTap = texture2D(tGrain, p * 1.25 + h3.yx).b;
  float mottleTap = texture2D(tGrain, p * (0.112 / br) + h3.yz * 7.0).g;

  float cov = 0.0;
  vec3 col = vec3(0.0);
  if (bestH >= 0.0) {
    float d2 = dot(bq, bq);
    cov = clamp((1.0 - sqrt(d2)) * br / (uTexel * 1.25), 0.0, 1.0);
    vec3 base = pebbleColor(h3.x) * (0.8 + 0.4 * h3.y);
    base = mix(base, SAND_MID * (0.78 + 0.5 * h3.y), uSandMix);

    if (uDetail > 0.5) {
      float n2 = (mottleTap - 0.5) * 2.1;                    // pebble-sized blotches, about ±0.5
      base *= 0.9 + 0.2 * grainTap + 0.1 * n2;               // mottling
      if (h3.z > 0.62) base *= 1.0 - 0.32 * speckTap;        // speckled granite
      float band = sin((bq.x * (1.5 + 3.0 * bh2.z) + bq.y * 0.8) * 3.6 + n2 * 2.5);
      base *= 1.0 + 0.1 * band * step(0.55, h3.y);           // strata
      float vy = bq.y - (bh2.x - 0.5) * 1.1 - 0.22 * sin(bq.x * 2.8 + h3.x * 6.0);
      float vein = (1.0 - smoothstep(0.03, 0.11, abs(vy))) * step(0.84, fract(h3.x * 7.31 + h3.z));
      base = mix(base, vec3(0.8, 0.79, 0.74), vein * 0.85);   // quartz vein
    }

    // paraboloid dome → normal → light from the sun side (exaggerated tilt so the form reads)
    vec2 slope = -2.0 * uRelief * (0.6 + 0.8 * h3.z) * bq * (br / brr);
    vec2 gw = bcs * slope.x + vec2(-bcs.y, bcs.x) * slope.y;
    vec3 N = normalize(vec3(-gw.x, 1.0, -gw.y));
    vec3 L = normalize(vec3(uSunXZ.x * 0.62, 1.0, uSunXZ.y * 0.62));
    float dif = max(dot(N, L), 0.0) / L.y;
    float shade = mix(1.0, dif, 0.85);
    shade *= mix(0.7, 1.0, (1.0 - smoothstep(0.4, 1.0, d2)));        // the rim sinks into the sand
    float spec = pow(max(dot(N, normalize(L + vec3(0.0, 1.0, 0.0))), 0.0), 40.0);
    col = base * shade + spec * 0.13 * uDetail;
    col *= shadowAll / bestOwn;                              // neighbours shade it, it does not shade itself
  }
  gl_FragColor = vec4(sqrt(max(col, 0.0)) * cov, sqrt(shadowAll) * (1.0 - cov));
}
`;

// ---------------------------------------------------------------------------------------------
// Moss carpet
// ---------------------------------------------------------------------------------------------
const mossFrag = /* glsl */ `
${bakeHead}
uniform sampler2D tField;
${noiseLookups}
const vec3 MOSS_DARK = ${vec3(MOSS_DARK)};
const vec3 MOSS_LIGHT = ${vec3(MOSS_LIGHT)};
void main() {
  vec2 p = uRect.xy + vUv * uRect.zw;
  vec2 ps = p + uSeed;
  vec4 fld = texture2D(tField, vUv);
  float clump = fbm4(ps + 23.0, 2.3).r;
  float fuzz = 0.5 + (texture2D(tGrain, ps * 0.96).a + texture2D(tGrain, (ROT * ps) * 0.71 + 0.2).a - 1.0) * 1.06;
  float fine = 0.5 + (texture2D(tGrain, (ROT * ps) * 2.3 + 0.3).a - 0.5) * 1.5;
  float m = fld.b * 1.15 + (clump - 0.5) * 0.7;
  float a = smoothstep(0.42, 0.62, m + (fuzz - 0.5) * 0.28);     // stippled, creeping edge
  a *= 0.92;
  vec3 col = mix(MOSS_DARK, MOSS_LIGHT, clamp(0.25 + 0.5 * fuzz + 0.35 * fine + 0.3 * (clump - 0.5), 0.0, 1.0));
  col *= 0.82 + 0.3 * smoothstep(0.5, 0.9, m);                   // thicker cushions are brighter on top
  col *= 1.0 - 0.25 * fld.r;
  gl_FragColor = vec4(sqrt(col) * a, 1.0 - a);
}
`;

// ---------------------------------------------------------------------------------------------
// Contact shading around the 3D rocks (multiplied over everything)
// ---------------------------------------------------------------------------------------------
const contactFrag = /* glsl */ `
${bakeHead}
uniform sampler2D tField;
void main() {
  float prox = texture2D(tField, vUv).r;
  float ao = 1.0 - 0.68 * prox;
  gl_FragColor = vec4(vec3(sqrt(ao)), 1.0);
}
`;

const LAYERS = [
  // cell, radius range, density bias / gain, relief, detail, shadow, lean toward sand colour
  { cell: 0.062, rad: [0.15, 0.37], dens: [0.1, 0.62], relief: 0.5, detail: 0, shadow: 0.2, sandMix: 0.55, order: 1 }, // grit
  { cell: 0.137, rad: [0.16, 0.4], dens: [0.05, 0.95], relief: 0.55, detail: 1, shadow: 0.4, sandMix: 0.2, order: 2 }, // gravel
  { cell: 0.31, rad: [0.17, 0.41], dens: [-0.04, 1.0], relief: 0.6, detail: 1, shadow: 0.5, sandMix: 0.0, order: 4 }, // pebbles
  { cell: 0.71, rad: [0.2, 0.4], dens: [-0.2, 0.95], relief: 0.52, detail: 1, shadow: 0.55, sandMix: 0.0, order: 5 }, // stones
];

const overBlend = {
  transparent: true,
  depthTest: false,
  depthWrite: false,
  blending: THREE.CustomBlending,
  blendEquation: THREE.AddEquation,
  blendSrc: THREE.OneFactor,
  blendDst: THREE.SrcAlphaFactor,
  blendEquationAlpha: THREE.AddEquation,
  blendSrcAlpha: THREE.ZeroFactor,
  blendDstAlpha: THREE.SrcAlphaFactor,
};

export class FloorBaker {
  constructor(renderer, seedRng, noise) {
    this.renderer = renderer;
    this.target = null; // final albedo
    this.fieldTarget = null;
    this.maxStamps = 0;

    const shared = {
      uRect: { value: new THREE.Vector4() },
      uSeed: { value: new THREE.Vector2(seedRng.range(-40, 40), seedRng.range(-40, 40)) },
      uSunXZ: { value: new THREE.Vector2(-0.79, -0.61) },
      uTexel: { value: 0.01 },
      uFrame: { value: new THREE.Vector2(8, 5) },
      tField: { value: null },
      tFbm: { value: noise.fbm },
      tGrain: { value: noise.grain },
    };
    this.shared = shared;

    const quad = (material, order) => {
      const mesh = new THREE.Mesh(tri, material);
      mesh.frustumCulled = false;
      mesh.renderOrder = order;
      return mesh;
    };

    // --- field scene ---
    this.fieldScene = new THREE.Scene();
    this.fieldMaterial = new THREE.ShaderMaterial({
      uniforms: { uRect: shared.uRect, uSeed: shared.uSeed, uFrame: shared.uFrame, tFbm: shared.tFbm, tGrain: shared.tGrain },
      vertexShader: fsVert,
      fragmentShader: fieldFrag,
      depthTest: false,
      depthWrite: false,
      transparent: true,
      blending: THREE.NoBlending,
    });
    this.fieldScene.add(quad(this.fieldMaterial, 0));

    this.stampGeometry = new THREE.InstancedBufferGeometry();
    this.stampGeometry.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], 3));
    this.stampGeometry.setIndex([0, 1, 2, 0, 2, 3]);
    this.stampMaterial = new THREE.ShaderMaterial({
      uniforms: { uRect: shared.uRect },
      vertexShader: stampVert,
      fragmentShader: stampFrag,
      depthTest: false,
      depthWrite: false,
      transparent: true,
      side: THREE.DoubleSide,
      forceSinglePass: true,
      blending: THREE.CustomBlending,
      blendEquation: THREE.MaxEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneFactor,
    });
    this.stampMesh = quad(this.stampMaterial, 1);
    this.stampMesh.geometry = this.stampGeometry;
    this.fieldScene.add(this.stampMesh);

    // --- bake scene: every layer is a full-screen triangle, stacked by renderOrder ---
    this.scene = new THREE.Scene();
    this.materials = [this.fieldMaterial, this.stampMaterial];

    const sand = new THREE.ShaderMaterial({
      uniforms: {
        uRect: shared.uRect, uSeed: shared.uSeed, uSunXZ: shared.uSunXZ, uTexel: shared.uTexel,
        tField: shared.tField, tFbm: shared.tFbm, tGrain: shared.tGrain,
      },
      vertexShader: fsVert,
      fragmentShader: sandFrag,
      depthTest: false,
      depthWrite: false,
      transparent: true,
      blending: THREE.NoBlending,
    });
    this.scene.add(quad(sand, 0));
    this.materials.push(sand);

    for (const L of LAYERS) {
      const m = new THREE.ShaderMaterial({
        uniforms: {
          uRect: shared.uRect, uSeed: shared.uSeed, uSunXZ: shared.uSunXZ, uTexel: shared.uTexel,
          tField: shared.tField, tFbm: shared.tFbm, tGrain: shared.tGrain,
          uCell: { value: L.cell },
          uLayer: { value: 17.0 + L.order * 31.7 },
          uRad: { value: new THREE.Vector2(L.rad[0], L.rad[1]) },
          uDens: { value: new THREE.Vector2(L.dens[0], L.dens[1]) },
          uRelief: { value: L.relief },
          uDetail: { value: L.detail },
          uShadow: { value: L.shadow },
          uSandMix: { value: L.sandMix },
        },
        vertexShader: fsVert,
        fragmentShader: pebbleFrag,
        ...overBlend,
      });
      this.scene.add(quad(m, L.order));
      this.materials.push(m);
    }

    const moss = new THREE.ShaderMaterial({
      uniforms: { uRect: shared.uRect, uSeed: shared.uSeed, tField: shared.tField, tFbm: shared.tFbm, tGrain: shared.tGrain },
      vertexShader: fsVert,
      fragmentShader: mossFrag,
      ...overBlend,
    });
    this.scene.add(quad(moss, 3));
    this.materials.push(moss);

    const contact = new THREE.ShaderMaterial({
      uniforms: { uRect: shared.uRect, uSeed: shared.uSeed, tField: shared.tField },
      vertexShader: fsVert,
      fragmentShader: contactFrag,
      transparent: true,
      depthTest: false,
      depthWrite: false,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.ZeroFactor,
      blendDst: THREE.SrcColorFactor,
      blendSrcAlpha: THREE.ZeroFactor,
      blendDstAlpha: THREE.OneFactor,
    });
    this.scene.add(quad(contact, 9));
    this.materials.push(contact);
  }

  get texture() {
    return this.target ? this.target.texture : null;
  }

  /**
   * Starts compiling the bake programs in the background (KHR_parallel_shader_compile) and
   * resolves once a bake will no longer stall on them. Without the extension it resolves at once
   * and the first bake simply compiles them on the spot.
   */
  prepare() {
    const renderer = this.renderer;
    // Programs are keyed on "is a render target bound", so compile with one bound, like the bake.
    const probe = new THREE.WebGLRenderTarget(1, 1, { depthBuffer: false, stencilBuffer: false });
    const prev = renderer.getRenderTarget();
    renderer.setRenderTarget(probe);
    const done = Promise.all([
      renderer.compileAsync(this.fieldScene, dummyCamera),
      renderer.compileAsync(this.scene, dummyCamera),
    ]);
    renderer.setRenderTarget(prev);
    probe.dispose();
    return done;
  }

  /**
   * job: { rect: {x0, z0, w, h}, width, height, frame: {FW, FH}, sunXZ: [x, z], rocks: [...], beds: [...] }
   * Returns the baked texture (owned by the baker; replaced by the next bake).
   */
  bake(job) {
    const renderer = this.renderer;
    const { rect, width, height } = job;
    const S = this.shared;
    S.uRect.value.set(rect.x0, rect.z0, rect.w, rect.h);
    S.uFrame.value.set(job.frame.FW, job.frame.FH);
    S.uSunXZ.value.set(job.sunXZ[0], job.sunXZ[1]).normalize();
    S.uTexel.value = rect.w / width;

    // --- targets ---
    if (!this.target || this.target.width !== width || this.target.height !== height) {
      if (this.target) this.target.dispose();
      this.target = new THREE.WebGLRenderTarget(width, height, {
        type: THREE.UnsignedByteType,
        format: THREE.RGBAFormat,
        minFilter: THREE.LinearMipmapLinearFilter,
        magFilter: THREE.LinearFilter,
        wrapS: THREE.ClampToEdgeWrapping,
        wrapT: THREE.ClampToEdgeWrapping,
        generateMipmaps: true,
        depthBuffer: false,
        stencilBuffer: false,
      });
      this.target.texture.anisotropy = 2;
    }
    const fw = Math.max(128, Math.round(width / 4));
    const fh = Math.max(128, Math.round(height / 4));
    if (!this.fieldTarget || this.fieldTarget.width !== fw || this.fieldTarget.height !== fh) {
      if (this.fieldTarget) this.fieldTarget.dispose();
      this.fieldTarget = new THREE.WebGLRenderTarget(fw, fh, {
        type: THREE.UnsignedByteType,
        format: THREE.RGBAFormat,
        minFilter: THREE.LinearFilter,
        magFilter: THREE.LinearFilter,
        wrapS: THREE.ClampToEdgeWrapping,
        wrapT: THREE.ClampToEdgeWrapping,
        generateMipmaps: false,
        depthBuffer: false,
        stencilBuffer: false,
      });
    }
    S.tField.value = this.fieldTarget.texture;

    // --- stamps: every rock and plant bed marks its surroundings ---
    const n = job.rocks.length + job.beds.length;
    if (n > this.maxStamps) {
      this.maxStamps = Math.ceil(n * 1.5) + 16;
      this.footA = new THREE.InstancedBufferAttribute(new Float32Array(this.maxStamps * 4), 4);
      this.footB = new THREE.InstancedBufferAttribute(new Float32Array(this.maxStamps * 4), 4);
      this.stampGeometry.setAttribute('iFoot', this.footA);
      this.stampGeometry.setAttribute('iFoot2', this.footB);
      // three remembers how many instances the first set of attributes could hold and never draws
      // more than that; make it measure the new, larger ones.
      delete this.stampGeometry._maxInstanceCount;
    }
    let i = 0;
    for (const r of job.rocks) {
      const reach = 0.3 + 0.75 * r.r;
      this.footA.setXYZW(i, r.x, r.z, r.sx, r.sz);
      this.footB.setXYZW(i, r.yaw, reach, r.moss, 0);
      i++;
    }
    for (const b of job.beds) {
      this.footA.setXYZW(i, b.x, b.z, b.r, b.r);
      this.footB.setXYZW(i, 0, 0, 0, 1);
      i++;
    }
    this.footA.needsUpdate = true;
    this.footB.needsUpdate = true;
    this.stampGeometry.instanceCount = n;
    this.stampMesh.visible = n > 0;

    // --- render ---
    const prevTarget = renderer.getRenderTarget();
    renderer.setRenderTarget(this.fieldTarget);
    renderer.render(this.fieldScene, dummyCamera);
    renderer.setRenderTarget(this.target);
    renderer.render(this.scene, dummyCamera);
    renderer.setRenderTarget(prevTarget);
    return this.target.texture;
  }

  /** Free the working memory that is only needed while baking. */
  releaseScratch() {
    if (this.fieldTarget) {
      this.fieldTarget.dispose();
      this.fieldTarget = null;
    }
  }

  dispose() {
    if (this.target) this.target.dispose();
    if (this.fieldTarget) this.fieldTarget.dispose();
    for (const m of this.materials) m.dispose();
    this.stampGeometry.dispose();
  }
}
