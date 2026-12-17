// Shared uniforms + GLSL chunks. Every pond material talks to the water through these.
//
// CONVENTIONS
//   • World space: +Y up, water surface at y = 0, pond floor near y = -CONFIG.pond.depth.
//     The camera looks straight down: screen-right = +X, screen-down = +Z.
//   • "Domain": the world-space XZ rectangle covered by the surface map, the caustic map and the
//     shadow mask (visible water + a margin). pondUV(xz) maps it to 0..1. The ripple simulation
//     itself runs on past it, under the page (view.grid in pond.js).
//   • Light space: caustics and shadows are both stored "as seen from the sun" – a world point P
//     is looked up at the spot where its sun ray crossed the water surface: pondLightXZ(P).
//   • All colour maths is linear, HDR. Typical lit albedo lands around 0–2; highlights go higher.
//     The post pass does exposure, tone mapping and sRGB encoding.
//
// HOW TO USE IN A MATERIAL
//   new THREE.ShaderMaterial({
//     uniforms: pondUniforms({ uMine: { value: 1 } }),
//     vertexShader:   `${GLSL.pond} … void main() { … }`,
//     fragmentShader: `${GLSL.pond} ${GLSL.noise} … void main() { … }`,
//   })
//   Shaders are compiled as GLSL ES 3.00 by three (write `varying`, `texture2D`/`texture`,
//   `gl_FragColor`; `textureLod`, `dFdx`, `texelFetch`, integer maths are all available).
//   Do not redeclare the uniforms that GLSL.pond already declares.

import * as THREE from 'three';
import { CONFIG } from './config.js';

/** Occluder heights are stored in the shadow mask as (y - H_MIN) / H_RANGE. */
export const SHADOW_H_MIN = -4.0;
export const SHADOW_H_RANGE = 14.0;

const sun = new THREE.Vector3(...CONFIG.sun.dir).normalize();
// Snell refraction of the sun direction into the water (direction *toward* the sun).
const sinA = Math.hypot(sun.x, sun.z);
const sinW = sinA / CONFIG.water.ior;
const cosW = Math.sqrt(1 - sinW * sinW);
const sunW = new THREE.Vector3((sun.x / (sinA || 1)) * sinW, cosW, (sun.z / (sinA || 1)) * sinW);

/** Shared uniform objects – pass these *by reference* so one update reaches every material. */
export const U = {
  uTime: { value: 0 },
  uDomain: { value: new THREE.Vector4(-12, -8, 1 / 24, 1 / 16) }, // xy: min corner (x, z); zw: 1 / size
  uSunDir: { value: sun.clone() }, // unit vector toward the sun, in air
  uSunDirW: { value: sunW.clone() }, // unit vector toward the sun, under water (refracted)
  uSunSlope: { value: new THREE.Vector2(sun.x / sun.y, sun.z / sun.y) },
  uSunSlopeW: { value: new THREE.Vector2(sunW.x / sunW.y, sunW.z / sunW.y) },
  uSunColor: { value: new THREE.Color().setRGB(...CONFIG.sun.color) },
  uSkyColor: { value: new THREE.Color().setRGB(...CONFIG.sun.sky) },
  uAmbientW: { value: new THREE.Color().setRGB(...CONFIG.sun.ambientWater) },
  uAbsorb: { value: new THREE.Vector3(...CONFIG.water.absorb) },
  uScatterColor: { value: new THREE.Color().setRGB(...CONFIG.water.scatterColor) },
  uScatter: { value: CONFIG.water.scatter },
  uFloorY: { value: -CONFIG.pond.depth },
  uCausticGain: { value: 0.9 },
  uCausticDepth: { value: CONFIG.water.causticDepth },
  uShadowGain: { value: 0.92 },
  uShadowTexel: { value: new THREE.Vector2(1 / 512, 1 / 512) },
  tSurface: { value: null }, // RGBA16F: r = height, g = dH/dx, b = dH/dz, a = ripple-only height
  tCaustics: { value: null }, // R: light focusing, 1 = neutral (mip-mapped)
  tShadow: { value: null }, // r = occlusion, g = occlusion × height code (mip-mapped)
};

/** Uniform block for a pond material: shared uniforms by reference + your own. */
export function pondUniforms(extra = {}) {
  return { ...U, ...extra };
}

export const GLSL = {};

// ---------------------------------------------------------------------------------------------
// Noise / hash helpers (stage agnostic)
// ---------------------------------------------------------------------------------------------
GLSL.noise = /* glsl */ `
float hash11(float p) { p = fract(p * 0.1031); p *= p + 33.33; p *= p + p; return fract(p); }
float hash21(vec2 p) { vec3 p3 = fract(vec3(p.xyx) * 0.1031); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.x + p3.y) * p3.z); }
vec2 hash22(vec2 p) { vec3 p3 = fract(vec3(p.xyx) * vec3(0.1031, 0.1030, 0.0973)); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.xx + p3.yz) * p3.zy); }
float hash31(vec3 p3) { p3 = fract(p3 * 0.1031); p3 += dot(p3, p3.zyx + 31.32); return fract((p3.x + p3.y) * p3.z); }
vec3 hash33(vec3 p3) { p3 = fract(p3 * vec3(0.1031, 0.1030, 0.0973)); p3 += dot(p3, p3.yxz + 33.33); return fract((p3.xxy + p3.yxx) * p3.zyx); }

// Smooth value noise, 0..1
float vnoise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  vec2 u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  return mix(mix(hash21(i), hash21(i + vec2(1.0, 0.0)), u.x),
             mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), u.x), u.y);
}
float vnoise(vec3 p) {
  vec3 i = floor(p), f = fract(p);
  vec3 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(mix(hash31(i), hash31(i + vec3(1, 0, 0)), u.x), mix(hash31(i + vec3(0, 1, 0)), hash31(i + vec3(1, 1, 0)), u.x), u.y),
             mix(mix(hash31(i + vec3(0, 0, 1)), hash31(i + vec3(1, 0, 1)), u.x), mix(hash31(i + vec3(0, 1, 1)), hash31(i + vec3(1, 1, 1)), u.x), u.y), u.z);
}
// Gradient noise, roughly -1..1 (no grid-aligned blockiness, unlike value noise)
float gnoise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  vec2 u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  float a = dot(hash22(i) * 2.0 - 1.0, f);
  float b = dot(hash22(i + vec2(1.0, 0.0)) * 2.0 - 1.0, f - vec2(1.0, 0.0));
  float c = dot(hash22(i + vec2(0.0, 1.0)) * 2.0 - 1.0, f - vec2(0.0, 1.0));
  float d = dot(hash22(i + vec2(1.0, 1.0)) * 2.0 - 1.0, f - vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y) * 1.6;
}
// 4-octave fractal gradient noise, 0..1 (centred on 0.5)
float fbm(vec2 p) {
  float a = 0.5, s = 0.0;
  for (int i = 0; i < 4; i++) { s += a * gnoise(p); p = mat2(1.6, 1.2, -1.2, 1.6) * p + 7.3; a *= 0.5; }
  return clamp(0.5 + 0.55 * s, 0.0, 1.0);
}

// 3D simplex noise, -1..1  (Ian McEwan / Stefan Gustavson, MIT)
vec3 _mod289(vec3 x) { return x - floor(x * (1.0 / 289.0)) * 289.0; }
vec4 _mod289(vec4 x) { return x - floor(x * (1.0 / 289.0)) * 289.0; }
vec4 _permute(vec4 x) { return _mod289(((x * 34.0) + 10.0) * x); }
float snoise(vec3 v) {
  const vec2 C = vec2(1.0 / 6.0, 1.0 / 3.0);
  const vec4 D = vec4(0.0, 0.5, 1.0, 2.0);
  vec3 i = floor(v + dot(v, C.yyy));
  vec3 x0 = v - i + dot(i, C.xxx);
  vec3 g = step(x0.yzx, x0.xyz);
  vec3 l = 1.0 - g;
  vec3 i1 = min(g.xyz, l.zxy);
  vec3 i2 = max(g.xyz, l.zxy);
  vec3 x1 = x0 - i1 + C.xxx;
  vec3 x2 = x0 - i2 + C.yyy;
  vec3 x3 = x0 - D.yyy;
  i = _mod289(i);
  vec4 p = _permute(_permute(_permute(i.z + vec4(0.0, i1.z, i2.z, 1.0)) + i.y + vec4(0.0, i1.y, i2.y, 1.0)) + i.x + vec4(0.0, i1.x, i2.x, 1.0));
  float n_ = 0.142857142857;
  vec3 ns = n_ * D.wyz - D.xzx;
  vec4 j = p - 49.0 * floor(p * ns.z * ns.z);
  vec4 x_ = floor(j * ns.z);
  vec4 y_ = floor(j - 7.0 * x_);
  vec4 x = x_ * ns.x + ns.yyyy;
  vec4 y = y_ * ns.x + ns.yyyy;
  vec4 h = 1.0 - abs(x) - abs(y);
  vec4 b0 = vec4(x.xy, y.xy);
  vec4 b1 = vec4(x.zw, y.zw);
  vec4 s0 = floor(b0) * 2.0 + 1.0;
  vec4 s1 = floor(b1) * 2.0 + 1.0;
  vec4 sh = -step(h, vec4(0.0));
  vec4 a0 = b0.xzyw + s0.xzyw * sh.xxyy;
  vec4 a1 = b1.xzyw + s1.xzyw * sh.zzww;
  vec3 p0 = vec3(a0.xy, h.x);
  vec3 p1 = vec3(a0.zw, h.y);
  vec3 p2 = vec3(a1.xy, h.z);
  vec3 p3 = vec3(a1.zw, h.w);
  vec4 norm = 1.79284291400159 - 0.85373472095314 * vec4(dot(p0, p0), dot(p1, p1), dot(p2, p2), dot(p3, p3));
  p0 *= norm.x; p1 *= norm.y; p2 *= norm.z; p3 *= norm.w;
  vec4 m = max(0.5 - vec4(dot(x0, x0), dot(x1, x1), dot(x2, x2), dot(x3, x3)), 0.0);
  m = m * m;
  return 105.0 * dot(m * m, vec4(dot(p0, x0), dot(p1, x1), dot(p2, x2), dot(p3, x3)));
}
// 3-octave fractal simplex noise, 0..1 (centred on 0.5)
float fbm(vec3 p) {
  float s = 0.5 * snoise(p) + 0.25 * snoise(p * 2.03 + vec3(7.3, 1.7, 4.1)) + 0.125 * snoise(p * 4.1 + vec3(2.9, 8.3, 5.5));
  return clamp(0.5 + 0.55 * s, 0.0, 1.0);
}
`;

// ---------------------------------------------------------------------------------------------
// Pond uniforms + coordinate / lighting helpers (usable in vertex and fragment shaders)
// ---------------------------------------------------------------------------------------------
GLSL.pond = /* glsl */ `
uniform float uTime;
uniform vec4 uDomain;        // xy: min corner of the domain (world x, z); zw: 1 / size
uniform vec3 uSunDir;        // toward the sun, in air (unit)
uniform vec3 uSunDirW;       // toward the sun, under water (refracted, unit)
uniform vec2 uSunSlope;      // uSunDir.xz / uSunDir.y
uniform vec2 uSunSlopeW;     // uSunDirW.xz / uSunDirW.y
uniform vec3 uSunColor;      // linear HDR sun radiance
uniform vec3 uSkyColor;      // ambient sky light above water
uniform vec3 uAmbientW;      // ambient light under water
uniform vec3 uAbsorb;        // water absorption per unit path
uniform vec3 uScatterColor;  // colour the water body scatters back
uniform float uScatter;      // scattering per unit path
uniform float uFloorY;       // nominal floor height (negative)
uniform float uCausticGain;
uniform float uCausticDepth;
uniform float uShadowGain;
uniform vec2 uShadowTexel;
uniform sampler2D tSurface;  // r: surface height, g: dH/dx, b: dH/dz, a: ripple-only height
uniform sampler2D tCaustics; // r: light focusing factor (1 = neutral)
uniform sampler2D tShadow;   // r: occlusion, g: occlusion * height code

const float POND_H_MIN = ${SHADOW_H_MIN.toFixed(1)};
const float POND_H_RANGE = ${SHADOW_H_RANGE.toFixed(1)};

// World xz -> 0..1 texture coordinate of the surface / caustic / shadow textures.
vec2 pondUV(vec2 xz) { return (xz - uDomain.xy) * uDomain.zw; }

// Where the sun ray through world point P crosses the water surface (y = 0).
vec2 pondLightXZ(vec3 P) { return P.xz - P.y * (P.y < 0.0 ? uSunSlopeW : uSunSlope); }

// Height encoding used by the shadow mask.
float pondHeightCode(float y) { return clamp((y - POND_H_MIN) / POND_H_RANGE, 0.0, 1.0); }

// Clip-space position that draws world point P into the shadow mask (use in shadow-caster vertex shaders).
vec4 pondShadowClip(vec3 P) { return vec4(pondUV(pondLightXZ(P)) * 2.0 - 1.0, 0.0, 1.0); }

// Water surface (height, dH/dx, dH/dz, rippleHeight) above/below a world xz position.
vec4 pondSurface(vec2 xz) { return textureLod(tSurface, pondUV(xz), 0.0); }

// Sunlight focusing at world point P as RGB (slight dispersion); mean ≈ 1.
// Sharp near the floor, soft and faint just below the surface.
vec3 pondCaustics(vec3 P) {
  float depth = max(-P.y, 0.0);
  float focus = clamp(depth / uCausticDepth, 0.0, 1.0);
  vec2 uv = pondUV(pondLightXZ(P));
  float lod = (1.0 - focus) * 3.2;
  vec2 spread = uDomain.zw * (0.007 * depth);
  vec3 c = vec3(
    textureLod(tCaustics, uv + spread * vec2(0.8, 0.6), lod).r,
    textureLod(tCaustics, uv, lod).r,
    textureLod(tCaustics, uv - spread * vec2(0.8, 0.6), lod).r);
  c = mix(c, c * c / (0.35 + 0.65 * c), 0.6);   // contrast: thinner, brighter filaments; deeper cells (1 stays 1)
  // A deep dent in the surface (a koi landing) is a diverging lens: it throws ALL the light out of a
  // disc on the floor. True, but a pitch-dark disc reads as a hole, so the darkest cells keep a
  // little light (0 -> 0.2, 0.5 -> 0.52, 1 -> 1).
  c += 0.2 * exp(-5.0 * c);
  return mix(vec3(1.0), c, smoothstep(0.0, 0.85, focus) * uCausticGain);
}

// Direct-sun visibility at world point P: 1 = lit, 0 = fully shadowed.
// Casters further above the receiver give softer, lighter shadows.
float pondShadow(vec3 P) {
  vec2 uv = pondUV(pondLightXZ(P));
  vec4 wide = textureLod(tShadow, uv, 3.0);
  if (wide.r < 0.004) return 1.0;
  float casterY = (wide.g / wide.r) * POND_H_RANGE + POND_H_MIN;
  float gap = casterY - P.y;
  if (gap < 0.03) return 1.0;
  float lod = clamp(gap * 0.5 + 0.25, 0.0, 2.3);   // capped: a koi falling from the sky still casts a readable shadow
  vec2 o = uShadowTexel * exp2(lod) * 0.6;
  float occ = 0.25 * (textureLod(tShadow, uv + o, lod).r + textureLod(tShadow, uv - o, lod).r +
                      textureLod(tShadow, uv + vec2(o.x, -o.y), lod).r + textureLod(tShadow, uv + vec2(-o.x, o.y), lod).r);
  float strength = smoothstep(0.03, 0.25, gap) * mix(1.0, 0.85, clamp(gap / 9.0, 0.0, 1.0));
  return 1.0 - clamp(occ * 1.15, 0.0, 1.0) * strength * uShadowGain;
}

// Irradiance arriving at an underwater surface point (multiply by albedo).
vec3 pondLight(vec3 P, vec3 N) {
  float ndl = dot(N, uSunDirW);
  float wrap = clamp(ndl * 0.62 + 0.38, 0.0, 1.0);   // water scatters light around forms
  float vis = pondShadow(P);
  vec3 sunLight = uSunColor * (0.92 * wrap * vis) * pondCaustics(P);
  vec3 amb = uAmbientW * mix(0.45, 1.0, N.y * 0.5 + 0.5) * mix(0.72, 1.0, vis);
  return sunLight + amb;
}

// Irradiance for things above the water (lily pads, airborne koi, droplets).
vec3 pondLightAir(vec3 P, vec3 N) {
  float ndl = max(dot(N, uSunDir), 0.0);
  vec3 amb = mix(vec3(0.16, 0.42, 0.44), uSkyColor, N.y * 0.5 + 0.5);   // turquoise bounce from the water below
  return uSunColor * ndl * pondShadow(P) + amb;
}

// Absorption + in-scattering of the water column for a point depth units below the surface.
// Light goes down to the point and back up to the camera. The path grows faster than linearly
// with depth (a stylisation): koi near the surface keep their colours, deep ones sink into
// turquoise, and the floor reads as properly far away.
vec3 pondFog(vec3 col, float depth) {
  float d = max(depth, 0.0);
  float path = d * (1.2 + 0.54 * d);
  return col * exp(-uAbsorb * path) + uScatterColor * (1.0 - exp(-uScatter * path));
}
`;

GLSL.fullscreenVert = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

// Bicubic (B-spline) texture filtering with 4 bilinear taps – smooth normals from a low-res sim.
GLSL.bicubic = /* glsl */ `
vec4 textureBicubic(sampler2D tex, vec2 uv, vec2 res) {
  vec2 st = uv * res - 0.5;
  vec2 i = floor(st), f = st - i;
  vec2 f2 = f * f, f3 = f2 * f;
  vec2 w0 = (1.0 - 3.0 * f + 3.0 * f2 - f3) / 6.0;
  vec2 w1 = (4.0 - 6.0 * f2 + 3.0 * f3) / 6.0;
  vec2 w2 = (1.0 + 3.0 * f + 3.0 * f2 - 3.0 * f3) / 6.0;
  vec2 w3 = f3 / 6.0;
  vec2 g0 = w0 + w1, g1 = w2 + w3;
  vec2 h0 = (i - 0.5 + w1 / g0) / res;
  vec2 h1 = (i + 1.5 + w3 / g1) / res;
  return g0.y * (g0.x * textureLod(tex, vec2(h0.x, h0.y), 0.0) + g1.x * textureLod(tex, vec2(h1.x, h0.y), 0.0)) +
         g1.y * (g0.x * textureLod(tex, vec2(h0.x, h1.y), 0.0) + g1.x * textureLod(tex, vec2(h1.x, h1.y), 0.0));
}
`;

/**
 * Base parameters for a shadow-caster material (drawn into the shadow mask).
 * Your vertex shader must end with:
 *     vHeight = pondHeightCode(worldPos.y);
 *     gl_Position = pondShadowClip(worldPos);
 * and your fragment shader with:
 *     gl_FragColor = vec4(alpha, alpha * vHeight, 0.0, 1.0);     // alpha = how opaque the caster is
 */
export function shadowCasterParams() {
  return {
    blending: THREE.CustomBlending,
    blendEquation: THREE.MaxEquation,
    blendSrc: THREE.OneFactor,
    blendDst: THREE.OneFactor,
    depthTest: false,
    depthWrite: false,
    side: THREE.DoubleSide,
    transparent: true,
  };
}

// ---------------------------------------------------------------------------------------------
// Fullscreen pass helper
// ---------------------------------------------------------------------------------------------
const fsCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
const fsGeometry = new THREE.BufferGeometry();
fsGeometry.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3));
fsGeometry.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 2, 0, 0, 2], 2));

export class FullscreenPass {
  constructor(material) {
    this.material = material;
    this.mesh = new THREE.Mesh(fsGeometry, material);
    this.mesh.frustumCulled = false;
    this.scene = new THREE.Scene();
    this.scene.add(this.mesh);
  }

  /** Draw the material over the whole target (null = canvas). Does not clear. */
  render(renderer, target = null) {
    renderer.setRenderTarget(target);
    renderer.render(this.scene, fsCamera);
  }

  dispose() {
    this.material.dispose();
  }
}

/** A camera for scenes whose vertex shaders compute gl_Position themselves. */
export const dummyCamera = fsCamera;
