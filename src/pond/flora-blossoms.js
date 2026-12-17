// Water-lily blossoms and buds.
//
// A blossom is ONE instanced mesh: four sepals, four whorls of spoon-shaped petals, a crown of
// golden stamens and the receptacle. Every petal is a small (u, v) grid; its real shape – width
// profile, cupping, the arc it follows from the heart outward, how far the flower has opened – is
// evaluated in the vertex shader, so one geometry gives full stars, half-open cups, gentle
// "breathing", and normals that are exact (finite differences of the same function).
// Buds are a separate, tiny lathe mesh with painted sepals.
//
// Blossom instances
//   iA  x, z, lift, radius
//   iB  yaw, openness (0.4 cup … 1 star), seed, wetness
//   iC  petal colour at the claw (rgb)
//   iD  petal colour at the tip (rgb)
// Bud instances
//   iA  x, z, lift, length
//   iB  lean direction, lean angle from vertical, seed, plumpness (radius / length)
//   iC  petal colour low (rgb)
//   iD  petal colour at the tip (rgb)

import * as THREE from 'three';
import { GLSL, pondUniforms, shadowCasterParams } from '../core/shared.js';
import { FLORA_GLSL, gl } from './flora-shared.js';

const DEG = Math.PI / 180;

// n petals · L length · W half-width · e0 elevation at the claw · K upward curl along the petal ·
// r0 radius of the ring they grow from · cup depth · cover: radius inside which the next whorl
// shades this one · nu × nv grid · off: rotation of the whorl in petal spacings
const WHORLS = [
  { n: 4, L: 0.97, W: 0.25, e0: 6, K: 9, r0: 0.085, cup: 0.22, cover: 1.02, nu: 4, nv: 5, off: 0.5, tip: 0.8 },
  { n: 8, L: 1.0, W: 0.215, e0: 13, K: 16, r0: 0.07, cup: 0.34, cover: 0.78, nu: 4, nv: 5, off: 0.0, tip: 0.72 },
  { n: 8, L: 0.9, W: 0.2, e0: 30, K: 18, r0: 0.058, cup: 0.46, cover: 0.52, nu: 4, nv: 5, off: 0.5, tip: 0.7 },
  { n: 8, L: 0.76, W: 0.178, e0: 44, K: 20, r0: 0.048, cup: 0.56, cover: 0.31, nu: 2, nv: 4, off: 0.0, tip: 0.68 },
  { n: 5, L: 0.46, W: 0.15, e0: 49, K: 20, r0: 0.052, cup: 0.66, cover: 0.2, nu: 2, nv: 4, off: 0.3, tip: 0.66 },
];
// the golden crown: three rings of club-tipped stamens, steeper than the petals round them
const STAMENS = [
  { n: 18, L: 0.31, W: 0.027, e0: 60, K: -10, r0: 0.046 },
  { n: 13, L: 0.27, W: 0.027, e0: 70, K: -4, r0: 0.032 },
  { n: 9, L: 0.23, W: 0.025, e0: 80, K: 6, r0: 0.016 },
];

function buildBlossomGeometry() {
  const pos = [];
  const petal = [];
  const shape = [];
  const shape2 = [];
  const idx = [];
  // Small deterministic jitter so no two petals are identical (same for every blossom; instances
  // differ through yaw, size, openness and colour).
  let s = 12345;
  const rnd = () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };

  const grid = (nu, nv, kind, theta, whorl, r, P) => {
    const base = pos.length / 3;
    for (let j = 0; j <= nv; j++) {
      const t = j / nv;
      const v = kind === 0 ? 1 - Math.pow(1 - t, 1.45) : t; // petals: denser toward the tip
      for (let i = 0; i <= nu; i++) {
        pos.push((i / nu) * 2 - 1, v, kind);
        petal.push(theta, whorl, r, P.r0);
        shape.push(P.L, P.W, P.e0, P.K);
        shape2.push(P.cup, P.cover, P.twist, P.tip);
      }
    }
    for (let j = 0; j < nv; j++) {
      for (let i = 0; i < nu; i++) {
        const a = base + j * (nu + 1) + i;
        const b = a + 1;
        const c = a + nu + 1;
        const d = c + 1;
        idx.push(a, c, b);
        if (j < nv - 1 || kind !== 0) idx.push(b, c, d); // (the last petal row collapses to the tip)
      }
    }
  };

  WHORLS.forEach((w, wi) => {
    for (let k = 0; k < w.n; k++) {
      const r = rnd();
      const theta = ((k + w.off) / w.n) * Math.PI * 2 + (rnd() - 0.5) * 0.09;
      grid(w.nu, w.nv, 0, theta, wi, r, {
        L: w.L * (0.97 + 0.06 * rnd()),
        W: w.W * (0.95 + 0.1 * rnd()),
        e0: (w.e0 + (rnd() - 0.5) * 4) * DEG,
        K: (w.K + (rnd() - 0.5) * 5) * DEG,
        r0: w.r0,
        cup: w.cup,
        cover: w.cover,
        twist: 0.13 + 0.05 * rnd(), // pinwheel overlap: one edge rides over the neighbour
        tip: w.tip,
      });
    }
  });
  STAMENS.forEach((w, wi) => {
    for (let k = 0; k < w.n; k++) {
      const r = rnd();
      const theta = ((k + rnd() * 0.5 + wi * 0.37) / w.n) * Math.PI * 2;
      grid(1, 4, 1, theta, 5 + wi, r, {
        L: w.L * (0.88 + 0.24 * rnd()),
        W: w.W,
        e0: (w.e0 + (rnd() - 0.5) * 12) * DEG,
        K: (w.K + (rnd() - 0.5) * 12) * DEG,
        r0: w.r0,
        cup: 0,
        cover: 0,
        twist: 0,
        tip: 1,
      });
    }
  });
  // receptacle dome: u = angle 0..1, v = radius 0..1
  {
    const base = pos.length / 3;
    const SEG = 8;
    const RAD = [0, 0.55, 1];
    for (let j = 0; j < RAD.length; j++) {
      for (let i = 0; i <= SEG; i++) {
        pos.push(i / SEG, RAD[j], 2);
        petal.push(0, 8, 0.5, 0);
        shape.push(0, 0, 0, 0);
        shape2.push(0, 0, 0, 1);
      }
    }
    for (let j = 0; j < RAD.length - 1; j++) {
      for (let i = 0; i < SEG; i++) {
        const a = base + j * (SEG + 1) + i;
        const c = a + SEG + 1;
        if (j > 0) idx.push(a, c, a + 1);
        idx.push(a + 1, c, c + 1);
      }
    }
  }

  const g = new THREE.InstancedBufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('aPetal', new THREE.Float32BufferAttribute(petal, 4));
  g.setAttribute('aShape', new THREE.Float32BufferAttribute(shape, 4));
  g.setAttribute('aShape2', new THREE.Float32BufferAttribute(shape2, 4));
  g.setIndex(idx);
  return g;
}

const BUD_RINGS = [0, 0.035, 0.11, 0.24, 0.4, 0.57, 0.73, 0.87, 0.96, 1];
const BUD_SEG = 10;

function buildBudGeometry() {
  const pos = [];
  const idx = [];
  for (let j = 0; j < BUD_RINGS.length; j++) {
    for (let i = 0; i <= BUD_SEG; i++) pos.push(BUD_RINGS[j], i / BUD_SEG, 0);
  }
  for (let j = 0; j < BUD_RINGS.length - 1; j++) {
    for (let i = 0; i < BUD_SEG; i++) {
      const a = j * (BUD_SEG + 1) + i;
      const c = a + BUD_SEG + 1;
      if (j > 0) idx.push(a, c, a + 1);
      if (j < BUD_RINGS.length - 2) idx.push(a + 1, c, c + 1);
    }
  }
  const g = new THREE.InstancedBufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setIndex(idx);
  return g;
}

// ---------------------------------------------------------------------------------------------
// Blossom shaders
// ---------------------------------------------------------------------------------------------
const blossomVertexCommon = /* glsl */ `
attribute vec4 aPetal;    // angle round the flower, whorl index, random, ring radius
attribute vec4 aShape;    // length, half-width, base elevation, curl
attribute vec4 aShape2;   // cup, cover radius, twist, tip sharpness
attribute vec4 iA;
attribute vec4 iB;

// Point on a petal / stamen / the receptacle, in flower space (y = up, unit = petal reach).
vec3 bloomPoint(float u, float v) {
  float kind = position.z;
  if (kind > 1.5) {
    float a = u * TAU;
    float r = 0.12 * v;
    return vec3(cos(a) * r, 0.06 + 0.05 * (1.0 - v * v), sin(a) * r);
  }
  float L = aShape.x;
  float open = clamp(iB.y + 0.02 * sin(uTime * 0.55 + iB.z * 31.0 + aPetal.y * 0.9), 0.0, 1.0);   // breathing
  float e0, K, w, rise;
  if (kind > 0.5) {
    // stamen: a thin ribbon with a club tip, splaying out as the flower opens
    e0 = mix(1.42, aShape.z, open);
    K = aShape.w * open;
    w = aShape.y * (0.5 + 0.8 * smoothstep(0.5, 0.8, v)) * (1.0 - 0.5 * smoothstep(0.8, 1.0, v));
    rise = 0.0;
  } else {
    // inner whorls open last
    float o = pow(open, 1.0 + 0.16 * aPetal.y);
    e0 = mix(1.36, aShape.z, o);
    K = mix(0.5, aShape.w, o);
    float cup = mix(0.95, aShape2.x, o);
    w = aShape.y * pow(max(sin(3.14159265 * mix(0.13, 1.0, v)), 0.0), aShape2.w);
    // spoon cross-section + pinwheel twist + a little flick at the tip
    rise = (cup * u * u + aShape2.z * u) * w + 0.05 * L * v * v * v * v;
  }
  float ang = e0 + K * v;
  vec2 c = abs(K) < 0.002
    ? v * L * vec2(cos(e0), sin(e0))
    : (L / K) * vec2(sin(ang) - sin(e0), cos(e0) - cos(ang));
  vec2 rc = vec2(aPetal.w, 0.0) + c + vec2(-sin(ang), cos(ang)) * rise;
  float x = u * w;
  float ct = cos(aPetal.x), st = sin(aPetal.x);
  return vec3(ct * rc.x - st * x, rc.y, st * rc.x + ct * x);
}

// Flower space → world: rides the water (height + tilt + slide) and sways lazily.
vec3 bloomWorld(vec3 p, out mat3 basis) {
  float S = iA.w;
  vec3 fl = floraFloat(iA.xy, S * 0.55);
  float ph = iB.z * 40.0;
  vec2 lean = 0.04 * vec2(sin(uTime * 0.6 + ph), cos(uTime * 0.47 + ph * 1.3));
  vec3 up = normalize(vec3(-fl.y * 1.3 + lean.x, 1.0, -fl.z * 1.3 + lean.y));
  vec3 ax = normalize(vec3(1.0, 0.0, 0.0) - up * up.x);
  vec3 az = cross(ax, up);
  float cy = cos(iB.x), sy = sin(iB.x);
  basis = mat3(ax * cy + az * sy, up, az * cy - ax * sy);
  return vec3(iA.x + fl.y * FLORA_SLIDE, fl.x + iA.z, iA.y + fl.z * FLORA_SLIDE) + basis * (p * S);
}
`;

const blossomVert = /* glsl */ `
${GLSL.pond}
${FLORA_GLSL.float}
${blossomVertexCommon}
attribute vec4 iC;
attribute vec4 iD;
varying vec3 vWorld;
varying vec3 vNormal;
varying vec4 vUV;      // u, v, kind, whorl
varying vec4 vInfo;    // random, distance from the flower axis, cover radius, wetness
varying vec3 vBase;
varying vec3 vTip;
varying vec4 vFl;      // flower-space x, z · openness · seed
varying vec3 vSunF;    // direction to the sun in flower space
void main() {
  float u = position.x, v = position.y, kind = position.z;
  vec3 p0 = bloomPoint(u, v);
  const float e = 0.03;
  float sv = v > 0.5 ? -1.0 : 1.0;
  float su = u > 0.0 ? -1.0 : 1.0;
  float vq = kind > 1.5 ? max(v, 0.3) : min(v, 0.93);
  vec3 dV = (bloomPoint(u, v + sv * e) - p0) * sv;
  vec3 dU = (bloomPoint(u + su * e, vq) - bloomPoint(u, vq)) * su;
  vec3 n = normalize(cross(dU, dV));
  mat3 basis;
  vWorld = bloomWorld(p0, basis);
  vNormal = basis * n;
  vUV = vec4(u, v, kind, aPetal.y);
  vInfo = vec4(aPetal.z, length(p0.xz), aShape2.y, iB.w);
  vFl = vec4(p0.xz, iB.y, iB.z);
  vSunF = uSunDir * basis;
  vBase = iC.rgb;
  vTip = iD.rgb;
  gl_Position = projectionMatrix * viewMatrix * vec4(vWorld, 1.0);
}
`;

const blossomFrag = /* glsl */ `
${GLSL.pond}
${GLSL.noise}
${FLORA_GLSL.petalLight}
varying vec3 vWorld;
varying vec3 vNormal;
varying vec4 vUV;
varying vec4 vInfo;
varying vec3 vBase;
varying vec3 vTip;
varying vec4 vFl;
varying vec3 vSunF;
const float TAU = 6.28318530718;

// The whorls again, for shadows: (petals, rotation, ring radius, length) / (half-width, elevation, curl, tip)
const vec4 WA[5] = vec4[5](${WHORLS.map((w) => `vec4(${w.n.toFixed(1)}, ${w.off.toFixed(3)}, ${w.r0.toFixed(4)}, ${w.L.toFixed(4)})`).join(', ')});
const vec4 WB[5] = vec4[5](${WHORLS.map((w) => `vec4(${w.W.toFixed(4)}, ${(w.e0 * DEG).toFixed(4)}, ${(w.K * DEG).toFixed(4)}, ${w.tip.toFixed(3)})`).join(', ')});

// How much of flower-space point q lies under the petals of whorl wi (seen from straight above).
// The same shape function the vertex shader builds the petals with, inverted.
float whorlCover(vec2 q, int wi, float open, float soft) {
  vec4 A = WA[wi];
  vec4 B = WB[wi];
  float o = pow(open, 1.0 + 0.16 * float(wi));
  float e0 = mix(1.36, B.y, o);
  float K = mix(0.5, B.z, o);
  float rho = length(q);
  float seg = TAU / A.x;
  float dphi = (fract(atan(q.y, q.x) / seg - A.y + 0.5) - 0.5) * seg;
  float sv = (rho - A.z) * K / A.w + sin(e0);
  float v = (asin(clamp(sv, -1.0, 1.0)) - e0) / K;
  float w = B.x * pow(max(sin(3.14159265 * mix(0.13, 1.0, clamp(v, 0.0, 1.0))), 0.0), B.w);
  float c = 1.0 - smoothstep(w - soft, w + soft, abs(sin(dphi)) * rho);
  c *= 1.0 - smoothstep(0.9, 1.02, v + step(1.0, sv));
  return max(c, 1.0 - smoothstep(A.z - soft, A.z + soft, rho));
}

const vec3 C_SEPAL = ${gl('#7fae45')};
const vec3 C_SEPAL_EDGE = ${gl('#d9a8a0')};
const vec3 C_STAMEN = ${gl('#ffe37a')};
const vec3 C_ANTHER = ${gl('#ffc62e')};
const vec3 C_DOME = ${gl('#f7b92a')};
const vec3 C_HEART = vec3(1.12, 0.9, 0.42);

void main() {
  vec3 V = normalize(cameraPosition - vWorld);
  vec3 N = normalize(vNormal);
  bool back = dot(N, V) < 0.0;
  if (back) N = -N;
  float u = vUV.x, v = vUV.y, kind = vUV.z, whorl = vUV.w;
  vec3 albedo;
  vec3 glow;
  float occ = 1.0;
  float gloss = 1.0 + vInfo.w;
  if (kind < 0.5) {
    // --- petal: claw colour → tip colour, running up the edges first ---------------------------
    float t = smoothstep(0.22, 1.0, v + 0.06 * u * u);
    t = pow(t, 1.35);
    albedo = mix(vBase, vTip, t);
    float streak = 0.5 + 0.5 * sin(u * 30.0 + sin(v * 6.0 + vInfo.x * 30.0) * 1.3);
    albedo *= 1.0 - 0.07 * streak * smoothstep(0.03, 0.45, v);          // fine veins
    albedo *= 1.0 - 0.10 * exp(-u * u * 34.0) * (1.0 - v);              // the crease down the middle
    float heart = (1.0 - smoothstep(0.0, 0.5, v)) * smoothstep(0.5, 3.5, whorl);
    albedo = mix(albedo, albedo * C_HEART, heart * 0.7);                // warm bounce from the stamens
    glow = albedo * vec3(1.0, 0.9, 0.86);
    if (back) {
      // sepals are green outside with a blushing margin; petals a shade deeper
      vec3 sep = mix(C_SEPAL, C_SEPAL_EDGE, smoothstep(0.55, 0.98, abs(u)) * 0.7 + 0.25 * v);
      albedo = whorl < 0.5 ? sep : albedo * vec3(0.94, 0.84, 0.88);
    }
    // Each whorl lies in the shadow of the one above it: petal-shaped, cast away from the sun.
    vec2 sunXZ = vSunF.xz / max(vSunF.y, 0.35);
    float shade;
    if (whorl < 3.5) {
      int up = int(whorl + 1.5);
      float openUp = clamp(vFl.z + 0.02 * sin(uTime * 0.55 + vFl.w * 31.0 + float(up) * 0.9), 0.0, 1.0);
      shade = whorlCover(vFl.xy + sunXZ * 0.15, up, openUp, 0.035);
    } else {
      shade = 1.0 - smoothstep(0.1, 0.25, length(vFl.xy + sunXZ * 0.1));  // the crown of stamens
    }
    // ... and deep in the cup it is dimmer still
    float covered = 1.0 - smoothstep(vInfo.z - 0.24, vInfo.z + 0.05, vInfo.y);
    occ = (0.52 + 0.48 * smoothstep(0.0, 0.6, v)) * (1.0 - 0.18 * covered);
    // (the shadow is full of light that came through the petals above: it takes their colour)
    vec3 through = 0.5 + 0.5 * vTip / max(max(vTip.r, vTip.g), max(vTip.b, 1e-3));
    albedo *= mix(vec3(1.0), through * 0.64, shade);
    // pinwheel: one edge is tucked under the neighbour
    occ *= 1.0 - 0.16 * smoothstep(0.25, 1.0, -u) * (1.0 - smoothstep(0.5, 0.95, v));
  } else if (kind < 1.5) {
    albedo = mix(C_STAMEN, C_ANTHER, smoothstep(0.45, 0.75, v));
    albedo *= (0.8 + 0.25 * v) * (1.0 - 0.32 * u * u);                  // round filaments
    glow = C_STAMEN * 1.5;
    occ = 0.7 + 0.3 * smoothstep(0.0, 0.5, v);
    gloss *= 0.35;
  } else {
    float dots = 0.5 + 0.5 * sin(u * 6.28318 * 14.0) * sin(v * 9.0);
    albedo = C_DOME * (0.72 + 0.2 * dots + 0.2 * (1.0 - v));
    glow = C_STAMEN;
    occ = 0.8;
    gloss *= 0.5;
  }
  gl_FragColor = vec4(floraPetalLight(albedo, glow, vWorld, N, V, occ, gloss), 1.0);
}
`;

const blossomShadowVert = /* glsl */ `
${GLSL.pond}
${FLORA_GLSL.float}
${blossomVertexCommon}
varying float vHeight;
void main() {
  mat3 basis;
  vec3 worldPos = bloomWorld(bloomPoint(position.x, position.y), basis);
  vHeight = pondHeightCode(worldPos.y);
  gl_Position = pondShadowClip(worldPos);
}
`;

const shadowFrag = (alpha) => /* glsl */ `
varying float vHeight;
void main() {
  gl_FragColor = vec4(${alpha.toFixed(2)}, ${alpha.toFixed(2)} * vHeight, 0.0, 1.0);
}
`;

// ---------------------------------------------------------------------------------------------
// Bud shaders
// ---------------------------------------------------------------------------------------------
const budVertexCommon = /* glsl */ `
attribute vec4 iA;
attribute vec4 iB;

float budProfile(float t) { return 2.32 * sqrt(max(t, 0.0)) * pow(max(1.0 - t, 0.0), 0.78); }

vec3 budWorld(float t, float phi, out vec3 n) {
  float len = iA.w;
  float Rb = len * iB.w;
  float r = Rb * budProfile(t);
  float t1 = min(t + 0.02, 1.0), t0 = max(t - 0.02, 0.0);
  float dr = Rb * (budProfile(t1) - budProfile(t0)) / (t1 - t0);
  vec3 l = vec3(cos(phi) * r, t * len, sin(phi) * r);
  vec3 ln = normalize(vec3(cos(phi), -dr / len, sin(phi)));
  // the bud leans out of the water on its stalk and nods with the waves
  vec3 fl = floraFloat(iA.xy, len * 0.4);
  float ph = iB.z * 40.0;
  float tilt = iB.y + 0.05 * sin(uTime * 0.7 + ph);
  float yaw = iB.x + 0.08 * sin(uTime * 0.43 + ph * 1.7);
  vec3 Y = normalize(vec3(sin(tilt) * cos(yaw) - fl.y, cos(tilt), sin(tilt) * sin(yaw) - fl.z));
  vec3 X = normalize(cross(vec3(0.0, 1.0, 0.0), Y));
  vec3 Z = cross(X, Y);
  n = X * ln.x + Y * ln.y + Z * ln.z;
  return vec3(iA.x + fl.y * FLORA_SLIDE, fl.x + iA.z, iA.y + fl.z * FLORA_SLIDE) + X * l.x + Y * l.y + Z * l.z;
}
`;

const budVert = /* glsl */ `
${GLSL.pond}
${FLORA_GLSL.float}
${budVertexCommon}
attribute vec4 iC;
attribute vec4 iD;
varying vec3 vWorld;
varying vec3 vNormal;
varying vec3 vBud;     // t along the bud, angle fraction, seed
varying vec3 vBase;
varying vec3 vTip;
void main() {
  vec3 n;
  vWorld = budWorld(position.x, position.y * TAU, n);
  vNormal = n;
  vBud = vec3(position.x, position.y, iB.z);
  vBase = iC.rgb;
  vTip = iD.rgb;
  gl_Position = projectionMatrix * viewMatrix * vec4(vWorld, 1.0);
}
`;

const budFrag = /* glsl */ `
${GLSL.pond}
${FLORA_GLSL.petalLight}
varying vec3 vWorld;
varying vec3 vNormal;
varying vec3 vBud;
varying vec3 vBase;
varying vec3 vTip;
const vec3 C_SEPAL = ${gl('#86b548')};
const vec3 C_SEPAL_DARK = ${gl('#4f8a36')};
const vec3 C_SEPAL_EDGE = ${gl('#e2b9a4')};
void main() {
  vec3 V = normalize(cameraPosition - vWorld);
  vec3 N = normalize(vNormal);
  if (dot(N, V) < 0.0) N = -N;
  float t = vBud.x;
  float ph = vBud.y * 6.28318530718 + vBud.z * 20.0;
  // four pointed sepals clasp the furled petals
  float between = abs(sin(2.0 * ph));
  float hs = mix(0.9, 0.4, pow(between, 1.3));
  float aa = fwidth(t) + 0.004;
  float sep = 1.0 - smoothstep(hs - aa, hs + aa, t);
  vec3 petal = mix(vBase, vTip, smoothstep(0.35, 1.0, t));
  float seam = smoothstep(0.4, 0.5, abs(fract(vBud.y * 3.0 + t * 1.1) - 0.5));
  petal *= 1.0 - 0.14 * seam;
  petal *= 0.8 + 0.2 * smoothstep(hs, hs + 0.12, t);                 // tucked under the sepal tips
  vec3 sepal = mix(C_SEPAL_DARK, C_SEPAL, smoothstep(0.0, 0.6, t));
  sepal = mix(sepal, C_SEPAL_EDGE, smoothstep(hs - 0.2, hs, t) * 0.55);
  sepal *= 0.88 + 0.12 * cos(2.0 * ph * 2.0);                        // a soft keel down each sepal
  vec3 albedo = mix(petal, sepal, sep);
  vec3 glow = mix(vTip, C_SEPAL, sep);
  float occ = 0.72 + 0.28 * smoothstep(0.0, 0.3, t);
  gl_FragColor = vec4(floraPetalLight(albedo, glow, vWorld, N, V, occ, 1.2), 1.0);
}
`;

const budShadowVert = /* glsl */ `
${GLSL.pond}
${FLORA_GLSL.float}
${budVertexCommon}
varying float vHeight;
void main() {
  vec3 n;
  vec3 worldPos = budWorld(position.x, position.y * TAU, n);
  vHeight = pondHeightCode(worldPos.y);
  gl_Position = pondShadowClip(worldPos);
}
`;

function instanced(geometry, names, max) {
  const attrs = {};
  for (const name of names) {
    const a = new THREE.InstancedBufferAttribute(new Float32Array(max * 4), 4);
    a.setUsage(THREE.DynamicDrawUsage);
    geometry.setAttribute(name, a);
    attrs[name] = a;
  }
  geometry.instanceCount = 0;
  return attrs;
}

export function createBlossoms(ctx, maxBlossoms, maxBuds) {
  const geometry = buildBlossomGeometry();
  const attrs = instanced(geometry, ['iA', 'iB', 'iC', 'iD'], maxBlossoms);
  const budGeometry = buildBudGeometry();
  const budAttrs = instanced(budGeometry, ['iA', 'iB', 'iC', 'iD'], maxBuds);

  const main = new THREE.Mesh(
    geometry,
    new THREE.ShaderMaterial({ uniforms: pondUniforms(), vertexShader: blossomVert, fragmentShader: blossomFrag, side: THREE.DoubleSide }),
  );
  const shadow = new THREE.Mesh(
    geometry,
    new THREE.ShaderMaterial({ uniforms: pondUniforms(), vertexShader: blossomShadowVert, fragmentShader: shadowFrag(0.88), ...shadowCasterParams() }),
  );
  const bud = new THREE.Mesh(
    budGeometry,
    new THREE.ShaderMaterial({ uniforms: pondUniforms(), vertexShader: budVert, fragmentShader: budFrag, side: THREE.DoubleSide }),
  );
  const budShadow = new THREE.Mesh(
    budGeometry,
    new THREE.ShaderMaterial({ uniforms: pondUniforms(), vertexShader: budShadowVert, fragmentShader: shadowFrag(0.95), ...shadowCasterParams() }),
  );
  const meshes = [main, shadow, bud, budShadow];
  for (const m of meshes) m.frustumCulled = false;
  ctx.scenes.above.add(main, bud);
  ctx.scenes.shadow.add(shadow, budShadow);

  return {
    main,
    bud,
    attrs,
    budAttrs,
    triangles: geometry.index.count / 3,
    budTriangles: budGeometry.index.count / 3,
    setCount(n, nb) {
      geometry.instanceCount = n;
      budGeometry.instanceCount = nb;
      main.visible = shadow.visible = n > 0;
      bud.visible = budShadow.visible = nb > 0;
    },
    /** Upload instance data: everything after a new layout, otherwise only what the simulation moves. */
    commit(all) {
      attrs.iA.needsUpdate = attrs.iB.needsUpdate = true;
      budAttrs.iA.needsUpdate = budAttrs.iB.needsUpdate = true;
      if (all) attrs.iC.needsUpdate = attrs.iD.needsUpdate = budAttrs.iC.needsUpdate = budAttrs.iD.needsUpdate = true;
    },
    dispose() {
      ctx.scenes.above.remove(main, bud);
      ctx.scenes.shadow.remove(shadow, budShadow);
      geometry.dispose();
      budGeometry.dispose();
      for (const m of meshes) m.material.dispose();
    },
  };
}
