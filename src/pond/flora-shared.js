// Shared helpers for the floating flora (lily pads, blossoms, drifting petals).
//
// COLOUR AUTHORING
//   Everything in the pond is linear HDR and goes through exposure + a filmic curve, so an albedo
//   never looks like the number you typed. `tint('#rrggbb')` goes the other way round: give it the
//   colour you want to SEE on a sun-lit, upward-facing surface and it returns the linear albedo
//   that produces it. Palettes are therefore written as plain screen colours.
//
// FLOATING
//   FLORA_GLSL.float gives vertex shaders floraFloat(): the mean water height and slope under a
//   floating disc, read from the live ripple simulation. Things ride that plane (bob + tilt) and
//   also slide a little along the slope, which is what a floating particle really does on a wave.

import * as THREE from 'three';
import { CONFIG } from '../core/config.js';

const sunDir = new THREE.Vector3(...CONFIG.sun.dir).normalize();
/** Irradiance on a sun-lit horizontal surface (pondLightAir with N = up). */
const UP_LIGHT = CONFIG.sun.color.map((c, i) => c * sunDir.y + CONFIG.sun.sky[i]);
const EXPOSURE = 0.5;

function invFilmic(y) {
  const a = 2.51 - 2.43 * y;
  const b = 0.03 - 0.59 * y;
  const c = -0.14 * y;
  return (-b + Math.sqrt(b * b - 4 * a * c)) / (2 * a);
}

const _c = new THREE.Color();

/** Linear albedo [r, g, b] that shows up as the sRGB colour `hex` in full sun. */
export function tint(hex, gain = 1) {
  _c.set(hex);
  const out = [_c.r, _c.g, _c.b];
  for (let i = 0; i < 3; i++) {
    out[i] = Math.min(0.92, (invFilmic(Math.min(out[i], 0.9)) / (EXPOSURE * UP_LIGHT[i])) * gain);
  }
  return out;
}

/** GLSL literal for an [r, g, b] triple. */
export const v3 = (rgb) => `vec3(${rgb.map((v) => v.toFixed(4)).join(', ')})`;

/** GLSL literal for a screen colour. */
export const gl = (hex, gain = 1) => v3(tint(hex, gain));

export const mixRgb = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];

export const FLORA_GLSL = {};

FLORA_GLSL.float = /* glsl */ `
const float TAU = 6.28318530718;
// How far a floating thing is carried along the slope of the wave under it (world units per unit
// of slope). A cork on a 1-unit-long wave swings by roughly its amplitude: slope / 6.
const float FLORA_SLIDE = 0.13;

// Mean water height (x) and slope (yz) under a floating disc of radius r centred on c.
vec3 floraFloat(vec2 c, float r) {
  float hc = pondSurface(c).x;
  float hx1 = pondSurface(c + vec2(r, 0.0)).x;
  float hx0 = pondSurface(c - vec2(r, 0.0)).x;
  float hz1 = pondSurface(c + vec2(0.0, r)).x;
  float hz0 = pondSurface(c - vec2(0.0, r)).x;
  return vec3((hc * 2.0 + hx1 + hx0 + hz1 + hz0) / 6.0, (hx1 - hx0) / (2.0 * r), (hz1 - hz0) / (2.0 * r));
}
`;

// Fragment-side lighting shared by blossoms, buds and drifting petals: pondLightAir plus the
// things thin, waxy petals do – light wrapping round the form, sun glowing through from behind,
// and a fresh, slightly wet sheen.
FLORA_GLSL.petalLight = /* glsl */ `
// albedo: surface colour · glow: colour of the light that has travelled through the petal
// occ: 0..1 form occlusion (1 = open) · gloss: strength of the wet highlight
vec3 floraPetalLight(vec3 albedo, vec3 glow, vec3 P, vec3 N, vec3 V, float occ, float gloss) {
  // The shadow mask is looked up well above the petal: a blossom must not shadow itself through
  // the mask (its form shading is analytic), yet a koi leaping overhead still darkens it.
  vec3 Ps = P + vec3(uSunSlope.x, 1.0, uSunSlope.y) * 0.8;
  vec3 light = pondLightAir(Ps, N);
  float vis = pondShadow(Ps);
  float ndl = dot(N, uSunDir);
  float wrap = clamp((ndl + 0.5) / 1.5, 0.0, 1.0) - max(ndl, 0.0);   // extra light wrapping round the form
  float thru = clamp(0.25 - ndl * 0.75, 0.0, 1.0);                    // sun shining through from behind
  vec3 col = albedo * (light + uSunColor * (wrap * vis)) * occ;
  col += glow * uSunColor * (thru * 0.4 * vis) * mix(0.45, 1.0, occ);
  vec3 H = normalize(uSunDir + V);
  float ndh = max(dot(N, H), 0.0);
  float fres = pow(1.0 - clamp(dot(N, V), 0.0, 1.0), 3.0);
  col += uSunColor * ((pow(ndh, 80.0) * 0.6 + pow(ndh, 16.0) * 0.05) * gloss * vis * occ);
  col += uSkyColor * (fres * 0.2 * gloss);
  return col;
}
`;
