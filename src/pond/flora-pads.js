// Lily pads: one instanced polar mesh, shaped entirely in the vertex shader (notch, rounded lobes,
// wavy cupped rim, the odd rolled-up edge showing the maroon underside) and draped over the live
// water surface, so every ripple and splash bobs and tilts them.
//
//   pads.main     opaque, ctx.scenes.above
//   pads.shadow   shadow caster, ctx.scenes.shadow
//   pads.halo     transparent contact decal (dark meniscus / water-body shadow + bright sunward
//                 meniscus line) that makes pads – and blossoms – sit ON the water
//
// Instance layout (all vec4, see flora.js for who writes them):
//   iA  x, z, radius, rotation (direction of the notch)
//   iB  lift, seed, wetness, roll amount
//   iC  notch half-angle, ellipticity, roll angle, lobe fillet radius
//   iD  blossom x, z, radius (analytic shadow of the nearest blossom), bead amount
//   iE  inner colour rgb, yellowing
//   iF  outer colour rgb, red rim

import * as THREE from 'three';
import { GLSL, pondUniforms, shadowCasterParams } from '../core/shared.js';
import { FLORA_GLSL, gl } from './flora-shared.js';

const COLS_EDGE = [0, 0.006, 0.014, 0.025, 0.039]; // extra columns hugging the notch walls (lobe fillets)
const COLS_BODY = 28;
const RINGS = [0, 0.25, 0.52, 0.7, 0.8, 0.9, 1.0]; // dense where the rim cups and rolls

function buildPadGeometry() {
  const cols = [];
  for (const t of COLS_EDGE) cols.push(t);
  const a = COLS_EDGE[COLS_EDGE.length - 1];
  for (let i = 1; i < COLS_BODY; i++) cols.push(a + ((1 - 2 * a) * i) / COLS_BODY);
  for (let i = COLS_EDGE.length - 1; i >= 0; i--) cols.push(1 - COLS_EDGE[i]);

  const pos = [];
  const idx = [];
  const nc = cols.length;
  for (let r = 0; r < RINGS.length; r++) {
    for (let c = 0; c < nc; c++) pos.push(RINGS[r], cols[c], 0);
  }
  for (let r = 0; r < RINGS.length - 1; r++) {
    for (let c = 0; c < nc - 1; c++) {
      const i0 = r * nc + c;
      const i1 = i0 + 1;
      const i2 = i0 + nc;
      const i3 = i2 + 1;
      if (r > 0) idx.push(i0, i2, i1); // (the innermost ring is a fan – skip its degenerate half)
      idx.push(i1, i2, i3);
    }
  }
  const g = new THREE.InstancedBufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setIndex(idx);
  return g;
}

// ---------------------------------------------------------------------------------------------
// Vertex: shape + float
// ---------------------------------------------------------------------------------------------
const padVertexCommon = /* glsl */ `
attribute vec4 iA;
attribute vec4 iB;
attribute vec4 iC;

// Unit-disc shape of a pad. rr: 0 centre → 1 rim, tt: 0 → 1 round the pad from one notch wall to
// the other. Returns (x, height, z) with the notch pointing along +x; ang = angle from the notch.
vec3 padShape(float rr, float tt, out float ang) {
  float seed = iB.y;
  float notch = iC.x * (0.3 + 0.7 * rr);                 // the slit opens toward the rim
  float a = notch + (TAU - 2.0 * notch) * tt;
  ang = a;
  float da = min(a - notch, TAU - notch - a);              // angular distance to the nearest wall
  float body = smoothstep(0.0, 0.7, da);
  float edge = 1.0 + iC.y * cos(2.0 * a + seed * 40.0)
             + 0.020 * sin(3.0 * a + seed * 91.0)
             + 0.011 * sin(8.0 * a + seed * 17.0) * body;
  // round the lobes where the notch walls meet the rim (a fillet of radius rf)
  float rf = iC.w;
  float delta = asin(rf / (1.0 - rf));
  if (da < delta) {
    float t = delta - da;
    float s = (1.0 - rf) * sin(t);
    edge *= (1.0 - rf) * cos(t) + sqrt(max(rf * rf - s * s, 0.0));
  }
  float r = rr * edge;
  float lip = smoothstep(0.62, 1.0, rr);
  float y = 0.024 * lip * lip                                              // cupped rim
          - 0.010 * (1.0 - smoothstep(0.0, 0.3, rr))                       // dimple over the stalk
          + 0.015 * rr * rr * rr * sin(5.0 * a + seed * 53.0) * body       // lazy ruffle
          + 0.005 * rr * rr * sin(11.0 * a + seed * 29.0) * body;
  // a stretch of rim rolled up and over, showing the underside
  float w = iB.w * pow(max(1.0 - abs(a - iC.z) / 0.6, 0.0), 1.5);
  float rc = 1.0 - 0.32 * w;
  if (rr > rc) {
    const float rho = 0.07;
    float phi = (rr - rc) * edge / rho;
    r = rc * edge + rho * sin(phi);
    y += rho * (1.0 - cos(phi));
  }
  return vec3(cos(a) * r, y, sin(a) * r);
}

// World position of a pad vertex; also returns the pad-local shape point and the water sample.
vec3 padWorld(vec3 p, out vec3 fl, out vec4 surf) {
  float R = iA.z;
  float cr = cos(iA.w), sn = sin(iA.w);
  fl = floraFloat(iA.xy, R * 0.6);
  vec2 xz = iA.xy + vec2(cr * p.x - sn * p.z, sn * p.x + cr * p.z) * R + fl.yz * FLORA_SLIDE;
  surf = pondSurface(xz);
  return vec3(xz.x, surf.x + iB.x + p.y * R, xz.y);
}
`;

const padVert = /* glsl */ `
${GLSL.pond}
${FLORA_GLSL.float}
${padVertexCommon}
attribute vec4 iD;
attribute vec4 iE;
attribute vec4 iF;
varying vec3 vWorld;
varying vec3 vNormal;
varying vec4 vPad;      // rr, tt, angle, radius
varying vec4 vLook;     // seed, wetness, notch half-angle, bead amount
varying vec2 vDir;      // radial direction in world xz
varying vec2 vQ;        // pad-local position, world units
varying vec3 vBl;       // to the nearest blossom (xz), its radius
varying vec2 vSlope;
varying vec4 vInner;
varying vec4 vOuter;

void main() {
  float rr = position.x, tt = position.y;
  float ang, tmp;
  vec3 p0 = padShape(rr, tt, ang);
  // normal from finite differences of the shape function
  const float e = 0.014;
  float sr = rr > 0.5 ? -1.0 : 1.0;
  float st = tt > 0.5 ? -1.0 : 1.0;
  float r2 = max(rr, 0.06);
  vec3 dR = (padShape(rr + sr * e, tt, tmp) - p0) * sr;
  vec3 q0 = padShape(r2, tt, tmp);
  vec3 dT = (padShape(r2, tt + st * e * 0.5, tmp) - q0) * st;
  vec3 n = normalize(cross(dT, dR));
  n = normalize(vec3(n.x * 2.0, n.y, n.z * 2.0));          // shade the shallow dish as if it were deeper

  vec3 fl; vec4 surf;
  vec3 P = padWorld(p0, fl, surf);
  float cr = cos(iA.w), sn = sin(iA.w);
  vec2 nxz = vec2(cr * n.x - sn * n.z, sn * n.x + cr * n.z);
  // the leaf is stiff: it mostly tilts as a whole, and drapes a little over each ripple
  vec2 slope = mix(surf.yz, fl.yz, 0.55);
  vNormal = normalize(vec3(nxz.x, n.y, nxz.y) + vec3(-slope.x, 0.0, -slope.y) * (n.y > 0.0 ? 1.7 : -1.7));
  vWorld = P;
  vPad = vec4(rr, tt, ang, iA.z);
  vLook = vec4(iB.y, iB.z, iC.x, iD.w);
  vDir = vec2(cr * cos(ang) - sn * sin(ang), sn * cos(ang) + cr * sin(ang));
  vQ = vec2(cos(ang), sin(ang)) * (rr * iA.z);
  vBl = vec3(iD.xy - P.xz, iD.z);
  vSlope = slope;
  vInner = iE;
  vOuter = iF;
  gl_Position = projectionMatrix * viewMatrix * vec4(P, 1.0);
}
`;

// ---------------------------------------------------------------------------------------------
// Fragment
// ---------------------------------------------------------------------------------------------
const padFrag = /* glsl */ `
${GLSL.pond}
${GLSL.noise}
const float TAU = 6.28318530718;
varying vec3 vWorld;
varying vec3 vNormal;
varying vec4 vPad;
varying vec4 vLook;
varying vec2 vDir;
varying vec2 vQ;
varying vec3 vBl;
varying vec2 vSlope;
varying vec4 vInner;
varying vec4 vOuter;

const vec3 C_YELLOW = ${gl('#e2d24c')};
const vec3 C_OCHRE = ${gl('#d39c33')};
const vec3 C_BROWN = ${gl('#8a5a2a')};
const vec3 C_RIM = ${gl('#a2463a')};
const vec3 C_UNDER = ${gl('#8c3a4e')};
const vec3 C_UNDER_VEIN = ${gl('#c9837a')};

// Sparse grid of water beads. Returns: x = coverage, y = specular sparkle, z = colour multiplier.
// zone: (r0, r1, R) – beads thin out between r0 and r1 (fractions of the pad radius R), judged at
// each bead's own centre so that none is ever cut in half.
vec3 beads(vec2 q, vec2 shift, float px, float cell, float seed, float amount, vec3 zone, float rmin, float rmax, vec2 sunAz, vec2 slope) {
  vec2 g = (q + shift) / cell;
  vec2 id = floor(g);
  vec2 f = g - id;
  vec2 rnd = hash22(id + seed * 113.0 + 0.7);
  float br = mix(rmin, rmax, rnd.x * rnd.x) / cell;
  vec2 c = vec2(0.5) + (hash22(id * 2.1 + 7.1 + seed * 31.0) - 0.5) * max(1.0 - 2.4 * br, 0.0);
  float rc = length((id + c) * cell - shift) / zone.z + br * cell / zone.z;
  float pick = hash21(id * 1.73 + seed * 57.0 + 3.3);
  if (pick > amount * (1.0 - smoothstep(zone.x, zone.y, rc))) return vec3(0.0, 0.0, 1.0);
  vec2 d = (f - c) / br;
  float r = length(d);
  float aa = px / (cell * br) * 0.75;
  float cover = 1.0 - smoothstep(1.0 - aa, 1.0 + aa, r);
  // a bead is a little lens: dark where the sun enters, a bright caustic on the far side
  float along = dot(d, -sunAz);
  float caustic = smoothstep(-0.1, 0.95, along) * (1.0 - smoothstep(0.72, 1.0, r));
  float rim = smoothstep(0.55, 1.0, r);
  float shade = mix(1.0, (0.62 + 1.25 * caustic * caustic) * (1.0 - 0.38 * rim), cover);
  // contact shadow leaking out on the side away from the sun
  shade *= 1.0 - 0.3 * (1.0 - cover) * (1.0 - smoothstep(1.0, 1.7, length(d + sunAz * 0.35)));
  // the sun's pin-point reflection slides about as the pad tilts
  vec2 hot = d - sunAz * 0.42 - slope * 6.0;
  float spark = exp(-dot(hot, hot) * 16.0) * cover;
  spark *= 0.7 + 0.3 * sin(uTime * (1.3 + rnd.y * 2.0) + rnd.x * 40.0);
  return vec3(cover, spark, shade);
}

void main() {
  float rr = vPad.x, tt = vPad.y, R = vPad.w;
  float seed = vLook.x, wet = vLook.y;
  vec3 V = normalize(cameraPosition - vWorld);
  vec3 N = normalize(vNormal);
  bool under = dot(N, V) < 0.0;
  if (under) N = -N;
  vec2 sunAz = normalize(uSunDir.xz);
  vec2 radial = normalize(vDir);
  vec2 tang = vec2(-radial.y, radial.x);

  // --- veins: a fan of ribs from the stalk that fork twice on their way to the rim --------------
  float nv = 12.0 + floor(seed * 4.99);
  float x1 = tt * nv + 0.17 * sin(tt * 19.0 + seed * 61.0);
  float o = fract(x1) - 0.5;
  float arc = rr * (TAU - 2.0 * vLook.z) / nv * R;          // world width of one rib cell here
  float fork1 = smoothstep(0.34, 0.86, rr);
  float fork2 = smoothstep(0.68, 1.0, rr);
  float o1 = abs(abs(o) - 0.25 * fork1);
  float o2 = abs(o1 - 0.125 * fork2);
  float dv = o2 * arc;
  float wv = mix(0.0085, 0.0032, rr) * (0.55 + 0.8 * R);
  float aa = fwidth(dv) * 0.8 + 1e-5;
  float vein = (1.0 - smoothstep(wv - aa, wv + aa, dv)) * smoothstep(0.03, 0.16, rr);
  float hub = 1.0 - smoothstep(0.0, 0.11, rr);

  // the blade pillows up between the ribs
  float quilt = smoothstep(0.1, 0.34, rr) * (1.0 - smoothstep(0.9, 1.0, rr));
  float sT = 0.05 * mix(sin(TAU * o), -sin(2.0 * TAU * o), fork1) * quilt;
  vec3 Ng = N;                                              // smooth normal: the clean, glossy highlight
  N = normalize(N - vec3(tang.x, 0.0, tang.y) * sT);

  // --- colour ---------------------------------------------------------------------------------
  float n1 = fbm(vQ * 2.4 + seed * 37.0);
  float n2 = vnoise(vQ * 36.0 + seed * 11.0);
  vec3 col = mix(vInner.rgb, vOuter.rgb, smoothstep(0.0, 1.0, rr * 1.08 + (n1 - 0.5) * 0.3));
  col *= 0.9 + 0.2 * n1;
  col *= 0.93 + 0.14 * n2;
  col *= 1.0 + 0.07 * mix(-cos(TAU * o), cos(2.0 * TAU * o), fork1) * quilt;    // lighter pillows
  vec3 veinCol = mix(col, vInner.rgb * 1.45 + vec3(0.02, 0.035, 0.0), 0.75);
  col = mix(col, veinCol, max(vein * 0.62, hub * 0.8));

  // yellowing creeps in from the rim and between the ribs (the heart and the veins stay green
  // longest), going lemon, then ochre at the edge, with a few freckles
  float yel = vInner.a;
  if (yel > 0.001) {
    float lo = 1.05 - yel * 0.95;
    float ym = smoothstep(lo, lo + 0.45, rr + (n1 - 0.5) * 0.6);
    ym *= 1.0 - 0.6 * (1.0 - smoothstep(wv, wv * 7.0, dv)) * (1.0 - 0.6 * smoothstep(0.6, 1.0, rr));
    vec3 yc = mix(C_YELLOW, C_OCHRE, smoothstep(0.55, 1.05, rr + (n1 - 0.5) * 0.5)) * (0.9 + 0.2 * n2);
    yc = mix(yc, C_BROWN, smoothstep(0.93, 1.0, rr + (n1 - 0.5) * 0.12) * 0.45);
    col = mix(col, yc, ym * 0.92);
    float spots = smoothstep(0.8, 0.86, vnoise(vQ * 27.0 + seed * 71.0)) * smoothstep(0.25, 0.8, rr + n1 * 0.4) * yel;
    col = mix(col, C_BROWN, spots * 0.45);
  }
  // rim: a thin darker lip, wine-red on young leaves
  float de = (1.0 - rr) * R;
  col *= 1.0 - 0.24 * (1.0 - smoothstep(0.0, 0.026, de));
  col = mix(col, C_RIM, vOuter.a * (1.0 - smoothstep(0.004, 0.06 + 0.05 * n1, de)));

  float gloss = (0.75 + 0.5 * smoothstep(0.3, 0.75, n1)) * (1.0 + 1.6 * wet);
  float px = length(fwidth(vQ)) * 0.7071;                    // size of a pixel on the leaf, world units
  float sparkle = 0.0;

  if (under) {
    col = mix(C_UNDER * (0.8 + 0.4 * n1), C_UNDER_VEIN, vein * 0.8);
    gloss *= 0.5;
  } else {
    // --- water beads: pearls pooled in the dish, a dusting of fine droplets ------------------
    float amount = vLook.w;
    vec3 b1 = beads(vQ, vec2(seed * 9.0), px, 0.21, seed, amount * 0.55, vec3(0.45, 0.8, R), 0.022, 0.05, sunAz, vSlope);
    vec3 b2 = beads(vQ, vec2(-seed * 5.0), px, 0.074, seed + 0.37, amount * 0.34 + wet * 0.3, vec3(0.84, 0.95, R), 0.008, 0.02, sunAz, vSlope);
    col *= b1.z * b2.z;
    sparkle = b1.y * 1.6 + b2.y;
    gloss *= 1.0 - max(b1.x, b2.x);
  }

  // --- light ------------------------------------------------------------------------------------
  vec3 light = pondLightAir(vWorld, N);
  // the blossom resting on / beside this pad shades it (analytic: crisp, never flickers)
  float sh = 1.0;
  if (vBl.z > 0.0) {
    float dS = length(vBl.xy - uSunSlope * (0.75 * vBl.z));
    sh = 1.0 - 0.72 * (1.0 - smoothstep(vBl.z * 0.62, vBl.z * 1.06, dS));
    sh *= 1.0 - 0.3 * (1.0 - smoothstep(vBl.z * 0.5, vBl.z * 1.15, length(vBl.xy)));
  }
  light *= mix(vec3(0.3, 0.4, 0.5), vec3(1.0), sh);

  // the shallow dish reads as a form: its far wall faces the sun, its near wall turns away
  float form = dot(Ng.xz, sunAz);
  light *= 1.0 + clamp(form * 1.1, -0.2, 0.25);

  vec3 outc = col * light;
  // sun through the thin, lifted rim
  outc += vInner.rgb * uSunColor * (0.12 * sh * (under ? 2.0 : smoothstep(0.8, 1.0, rr)));
  // waxy sheen: flat leaf stays matte-ish, anything leaning toward the sun flashes
  vec3 Hs = normalize(uSunDir + vec3(0.0, 0.5, 0.0));
  float ndh = max(dot(Ng, Hs), 0.0);
  // a soft crescent of sheen in the dished rim; it slides and stretches as ripples tilt the leaf
  float spec = pow(ndh, 120.0) * 0.13 * (1.0 - 0.5 * vein) + pow(max(dot(N, Hs), 0.0), 30.0) * 0.02;
  outc += uSunColor * (spec * gloss * sh);
  outc += uSkyColor * (0.03 * gloss);
  outc += uSunColor * (sparkle * 4.5 * sh);

  gl_FragColor = vec4(outc, 1.0);
}
`;

const padShadowVert = /* glsl */ `
${GLSL.pond}
${FLORA_GLSL.float}
${padVertexCommon}
varying float vHeight;
void main() {
  float ang; vec3 fl; vec4 surf;
  vec3 worldPos = padWorld(padShape(position.x, position.y, ang), fl, surf);
  vHeight = pondHeightCode(worldPos.y);
  gl_Position = pondShadowClip(worldPos);
}
`;

const padShadowFrag = /* glsl */ `
varying float vHeight;
void main() {
  gl_FragColor = vec4(1.0, vHeight, 0.0, 1.0);
}
`;

// ---------------------------------------------------------------------------------------------
// Contact decal (pads + blossoms + buds)
//   hA  x, z, radius, rotation
//   hB  lift, seed, kind (0 pad · 1 blossom / bud), strength
//   hC  notch half-angle, ellipticity, float radius, lobe fillet radius
//   hD  roll amount, roll angle, –, –
// The pad outline is re-derived per pixel from the same numbers the vertex shader shapes the leaf
// with, so the waterline hugs it exactly – round the lobes and past a rolled-up rim too.
// ---------------------------------------------------------------------------------------------
const haloVert = /* glsl */ `
${GLSL.pond}
${FLORA_GLSL.float}
attribute vec4 hA;
attribute vec4 hB;
attribute vec4 hC;
attribute vec4 hD;
varying vec2 vOff;
varying vec4 vA;
varying vec4 vB;
varying vec4 vC;
varying vec2 vD;
void main() {
  float R = hA.z;
  float ext = R * 1.14 + 0.26;
  vec3 fl = floraFloat(hA.xy, hC.z);
  vec2 c = hA.xy + fl.yz * FLORA_SLIDE;
  vOff = position.xy * ext;
  vec3 P = vec3(c.x + vOff.x, fl.x + dot(fl.yz, vOff) + hB.x, c.y + vOff.y);
  vA = hA; vB = hB; vC = hC; vD = hD.xy;
  vec4 clip = projectionMatrix * viewMatrix * vec4(P, 1.0);
  // Drawn where the water is, but tested as if it lay well below: everything floating hides it.
  vec4 sunk = projectionMatrix * viewMatrix * vec4(P.x, P.y - 0.45, P.z, 1.0);
  clip.z = sunk.z / sunk.w * clip.w;
  gl_Position = clip;
}
`;

const haloFrag = /* glsl */ `
${GLSL.pond}
const float TAU = 6.28318530718;
varying vec2 vOff;
varying vec4 vA;
varying vec4 vB;
varying vec4 vC;
varying vec2 vD;
// Distance outside a pad's outline (0 inside). off: world offset from the pad centre.
float padOutside(vec2 off) {
  float R = vA.z, seed = vB.y, n0 = vC.x, rf = vC.w;
  float cr = cos(vA.w), sn = sin(vA.w);
  vec2 p = vec2(cr * off.x + sn * off.y, -sn * off.x + cr * off.y) / R;
  float r = length(p);
  float a = atan(p.y, p.x);
  if (a < 0.0) a += TAU;
  float aw = min(a, TAU - a);
  float da = aw - n0;                                       // angle past the notch wall, at the rim
  float e = 1.0 + vC.y * cos(2.0 * a + seed * 40.0) + 0.020 * sin(3.0 * a + seed * 91.0);
  float wEnd = sqrt(max(1.0 - 2.0 * rf, 0.0)) * e;          // where the wall hands over to the lobe's fillet
  float delta = asin(rf / (1.0 - rf));
  float d = 0.0;
  if (da >= 0.0) {
    float edge = e + 0.011 * sin(8.0 * a + seed * 17.0) * smoothstep(0.0, 0.7, da);
    float t = max(delta - da, 0.0);
    float s = (1.0 - rf) * sin(t);
    edge *= mix(1.0, (1.0 - rf) * cos(t) + sqrt(max(rf * rf - s * s, 0.0)), step(da, delta));
    // a stretch of rim rolled back on itself
    float w = vD.x * pow(max(1.0 - abs(a - vD.y) / 0.6, 0.0), 1.5);
    float rc = 1.0 - 0.32 * w;
    edge = mix(edge, rc * edge + 0.07 * sin(min((1.0 - rc) * edge / 0.07, 1.5708)), step(1e-4, w));
    d = max(r - edge, 0.0);
  } else {
    // between the notch walls, or in the sliver the flaring wall leaves beside the lobe
    vec2 c = (1.0 - rf) * e * vec2(cos(n0 + delta), sin(n0 + delta));
    float dF = max(length(vec2(cos(aw), sin(aw)) * r - c) - rf * e, 0.0);
    float notch = n0 * (0.3 + 0.7 * min(r / wEnd, 1.0));
    float inside = step(notch, aw);                         // in the sliver → 0 until past the wall's end
    d = r <= wEnd ? (1.0 - inside) * r * sin(max(notch - aw, 0.0)) : dF;
  }
  return d * R;
}

void main() {
  float R = vA.z;
  vec2 sunAz = normalize(uSunDir.xz);
  float dist;        // distance outside the floating thing, world units
  float drop;        // its soft shadow in the water body, pushed away from the sun
  if (vB.z < 0.5) {
    dist = padOutside(vOff);
    float dS = padOutside(vOff + sunAz * (0.05 + 0.07 * R));
    drop = exp(-dS / 0.05) * 0.34;
  } else {
    dist = max(length(vOff) - R * 0.8, 0.0);
    float dS = length(vOff + sunAz * (0.16 * R)) - R * 0.86;
    drop = (1.0 - smoothstep(-0.10, 0.12, dS)) * 0.36;
  }
  float contact = exp(-dist / 0.03) * 0.34 + exp(-dist / 0.11) * 0.16;
  float dark = max(contact, drop) * vB.w;
  // the meniscus climbing the rim catches the sky on the sunward side
  float toward = dot(normalize(vOff + 1e-4), sunAz);
  float men = exp(-dist / 0.011) * smoothstep(-0.35, 0.75, toward) * (1.0 - step(0.5, vB.z)) * vB.w;
  float fade = 1.0 - smoothstep(0.75, 1.0, max(abs(vOff.x), abs(vOff.y)) / (R * 1.14 + 0.26));
  dark *= fade;
  // Blending is dst * alpha + rgb: alpha darkens the water, rgb adds the meniscus glint.
  gl_FragColor = vec4((uSkyColor * 0.55 + uSunColor * 0.16) * men * fade, 1.0 - dark * 0.92);
}
`;

export function createPads(ctx, max, maxHalo) {
  const geometry = buildPadGeometry();
  const attrs = {};
  for (const name of ['iA', 'iB', 'iC', 'iD', 'iE', 'iF']) {
    const a = new THREE.InstancedBufferAttribute(new Float32Array(max * 4), 4);
    a.setUsage(THREE.DynamicDrawUsage);
    geometry.setAttribute(name, a);
    attrs[name] = a;
  }
  geometry.instanceCount = 0;

  const main = new THREE.Mesh(
    geometry,
    new THREE.ShaderMaterial({
      uniforms: pondUniforms(),
      vertexShader: padVert,
      fragmentShader: padFrag,
      side: THREE.DoubleSide,
    }),
  );
  const shadow = new THREE.Mesh(
    geometry,
    new THREE.ShaderMaterial({
      uniforms: pondUniforms(),
      vertexShader: padShadowVert,
      fragmentShader: padShadowFrag,
      ...shadowCasterParams(),
    }),
  );

  // --- contact decals ---
  const haloGeometry = new THREE.InstancedBufferGeometry();
  haloGeometry.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], 3));
  haloGeometry.setIndex([0, 2, 1, 0, 3, 2]);
  const hattrs = {};
  for (const name of ['hA', 'hB', 'hC', 'hD']) {
    const a = new THREE.InstancedBufferAttribute(new Float32Array(maxHalo * 4), 4);
    a.setUsage(THREE.DynamicDrawUsage);
    haloGeometry.setAttribute(name, a);
    hattrs[name] = a;
  }
  main.name = 'flora:pads';
  shadow.name = 'flora:pads:shadow';
  haloGeometry.instanceCount = 0;
  const halo = new THREE.Mesh(
    haloGeometry,
    new THREE.ShaderMaterial({
      uniforms: pondUniforms(),
      vertexShader: haloVert,
      fragmentShader: haloFrag,
      side: THREE.DoubleSide,
      transparent: true,
      depthWrite: false,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.SrcAlphaFactor,
      blendSrcAlpha: THREE.ZeroFactor,
      blendDstAlpha: THREE.OneFactor,
    }),
  );
  halo.renderOrder = 0.5; // right after the opaque things, under foam / rings / petals

  for (const m of [main, shadow, halo]) m.frustumCulled = false;
  ctx.scenes.above.add(main);
  ctx.scenes.above.add(halo);
  ctx.scenes.shadow.add(shadow);

  return {
    main,
    shadow,
    halo,
    attrs,
    hattrs,
    triangles: geometry.index.count / 3,
    setCount(n) {
      geometry.instanceCount = n;
      main.visible = shadow.visible = n > 0;
    },
    setHaloCount(n) {
      haloGeometry.instanceCount = n;
      halo.visible = n > 0;
    },
    /** Upload instance data: everything after a new layout, otherwise only what the simulation moves. */
    commit(all) {
      if (all) {
        for (const k in attrs) attrs[k].needsUpdate = true;
        for (const k in hattrs) hattrs[k].needsUpdate = true;
      } else {
        attrs.iA.needsUpdate = attrs.iB.needsUpdate = attrs.iD.needsUpdate = true;
        hattrs.hA.needsUpdate = true;
      }
    },
    dispose() {
      ctx.scenes.above.remove(main);
      ctx.scenes.above.remove(halo);
      ctx.scenes.shadow.remove(shadow);
      geometry.dispose();
      haloGeometry.dispose();
      main.material.dispose();
      shadow.material.dispose();
      halo.material.dispose();
    },
  };
}
