// Airborne splash droplets: glossy water beads on ballistic arcs.
//
// Each droplet is one instanced quad. The vertex shader integrates the throw (origin + velocity,
// gravity), stretches the bead along its apparent velocity (a cheap motion blur), lets fat blobs
// wobble like jelly and makes rising droplets swell a little more than perspective alone would –
// with a camera that looks straight down, growing is the main cue for "coming toward you".
// The fragment shader draws a sphere impostor that behaves like a tiny lens: it shows the pond
// below upside-down and minified, with a dark refractive rim on the sun side, a lit crescent on
// the far side and a crisp sun catch-light.
//
// A second mesh re-uses the same instances to draw each bead's shadow on the water: right under
// it at take-off, sliding away and softening as it climbs, meeting it again when it lands. That
// "bouncing ball" shadow is the other height cue.

import * as THREE from 'three';
import { GLSL, pondUniforms } from '../core/shared.js';
import { FXU, FX_GLSL, GRAVITY, InstancePool, makeQuadGeometry, showWhileAlive, warmUp } from './fx-core.js';

const STRIDE = 12; // origin.xyz, birth | velocity.xyz, life | radius, seed, fat, glint

const motion = /* glsl */ `
attribute vec4 aOrigin;   // x, y, z, birth time
attribute vec4 aVel;      // vx, vy, vz, flight time
attribute vec4 aMisc;     // radius, seed, fatness 0..1, glint boost
uniform float uGravity;

// Returns false when the droplet is not in the air right now.
bool dropletState(out vec3 P, out vec3 V, out float age) {
  age = uFxTime - aOrigin.w;
  if (age < 0.0 || age >= aVel.w) return false;
  P = aOrigin.xyz + aVel.xyz * age;
  P.y -= 0.5 * uGravity * age * age;
  V = vec3(aVel.x, aVel.y - uGravity * age, aVel.z);
  return true;
}

float dropletRadius(float age) {
  float r = aMisc.x;
  r *= 0.45 + 0.55 * smoothstep(0.0, 0.07, age);              // pinches off the crown
  r *= 0.35 + 0.65 * smoothstep(0.0, 0.035, aVel.w - age);    // merges back into the water
  return r;
}
`;

const vert = /* glsl */ `
${GLSL.pond}
${FX_GLSL}
${motion}
uniform float uGrow;        // extra swelling per unit of height (stylised perspective)
uniform float uShutter;     // motion-blur exposure, seconds
uniform float uMaxStretch;
uniform float uMinPx;
varying vec2 vQ;            // unit-disc coordinate, world oriented (x → +X, y → +Z)
varying vec2 vLens;         // screen-uv offset per unit of vQ
varying vec4 vInfo;         // x: radius in pixels, y: opacity, z: fatness, w: glint boost

void main() {
  vec3 P, V;
  float age;
  if (!dropletState(P, V, age)) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }
  float fat = aMisc.z;
  float R0 = dropletRadius(age);
  float R = R0 * (1.0 + uGrow * max(P.y, 0.0));

  float gap = max(cameraPosition.y - P.y, 0.5);
  float persp = cameraPosition.y / gap;

  // Apparent velocity in the droplet's own plane (sideways motion + rushing at the camera).
  vec2 W = V.xz + (P.xz - cameraPosition.xz) * (V.y / gap);
  float speed = length(W);
  vec2 dir = speed > 1e-4 ? W / speed : vec2(1.0, 0.0);
  float stretch = min(speed * uShutter / R, uMaxStretch);
  float wob = fat * 0.24 * sin(age * 31.0 + aMisc.y * 50.0) * exp(-age * 2.6);
  float sl = (1.0 + stretch) * (1.0 + wob);
  float sw = (1.0 - 0.16 * stretch / uMaxStretch) * (1.0 - 0.75 * wob);

  // Never thinner than about a pixel: tiny beads keep their size and lose opacity instead.
  float px = R * sw * persp * uFxView.x;
  float boost = max(1.0, uMinPx / px);
  R *= boost;
  px *= boost;
  float pad = 1.0 + 1.25 / px;                                 // room for the anti-aliased edge

  vec2 c = position.xy * pad;
  vec2 side = vec2(-dir.y, dir.x);
  vQ = dir * c.x + side * c.y;
  vec2 off = (dir * (c.x * sl) + side * (c.y * sw)) * R;
  vec3 world = P + vec3(off.x, 0.0, off.y);

  // Ball lens: a bead resting on the water magnifies what is under it, a bead in the air shows
  // the pond upside-down and minified (m < 0).
  float m = clamp(1.0 - P.y / (2.0 * R0), -2.6, 1.0);
  float Ra = R * persp;
  vLens = vec2(Ra * uFxView.y, -Ra * uFxView.z) * (m - 1.0);
  vInfo = vec4(px, 1.0 / (boost * boost), fat, aMisc.w);
  gl_Position = projectionMatrix * viewMatrix * vec4(world, 1.0);
}
`;

const frag = /* glsl */ `
${GLSL.pond}
${FX_GLSL}
varying vec2 vQ;
varying vec2 vLens;
varying vec4 vInfo;

void main() {
  float r2 = dot(vQ, vQ);
  float r = sqrt(r2);
  float px = vInfo.x;
  float cover = clamp((1.0 - r) * px + 0.5, 0.0, 1.0);
  if (cover <= 0.0) discard;
  float c2 = min(r2, 1.0);
  float nz = sqrt(1.0 - c2);
  float speck = 1.0 - smoothstep(2.0, 6.0, px);                  // 1 for beads of a few pixels

  // --- what the lens shows -------------------------------------------------------------------
  vec2 scr = gl_FragCoord.xy / uFxRes;
  vec2 q = vQ * (0.55 + 0.75 * c2);                              // the rim bends much more
  vec3 bg = textureLod(tFxUnder, clamp(scr + q * vLens, 0.003, 0.997), 0.0).rgb;
  bg = mix(vec3(0.16, 0.82, 0.86), bg, uFxUnder);
  // Clear water in full sun: a touch brighter and more turquoise than what is behind it.
  vec3 col = bg * vec3(0.95, 1.1, 1.12) + vec3(0.015, 0.075, 0.085);

  // --- body shading --------------------------------------------------------------------------
  float sunSide = dot(vQ, uFxSunXZ);                              // +1 on the flank facing the sun
  // Dark refractive rim, heaviest on the sun side, lighter on beads too small to show it.
  float rim = smoothstep(0.5, 1.0, c2);
  float dark = rim * (0.3 + 0.34 * smoothstep(-0.8, 0.6, sunSide)) * (1.0 - 0.55 * speck);
  col *= 1.0 - dark;
  col = mix(col, col * vec3(0.5, 0.92, 1.0), dark * 0.7);         // …and it stays turquoise

  // The light the bead gathers pools on the flank away from the sun.
  float cres = smoothstep(-0.3, 0.7, -sunSide) * (1.0 - smoothstep(0.8, 1.0, c2)) * smoothstep(0.0, 0.5, c2);
  col += uSunColor * vec3(0.52, 0.95, 1.0) * cres * (0.78 + 0.5 * speck);

  // A hair of sky on the very edge keeps beads readable over dark water.
  col += uSkyColor * pow(1.0 - nz, 4.0) * 0.6;

  // --- sun catch-lights ----------------------------------------------------------------------
  float hr = max(0.33, 1.2 / px);                                 // never smaller than a pixel
  float hl = 1.0 - smoothstep(hr * 0.55, hr, length(vQ - uFxSunXZ * 0.4));
  float h2 = 1.0 - smoothstep(0.05, 0.12, length(vQ + uFxSunXZ * 0.5 - vec2(uFxSunXZ.y, -uFxSunXZ.x) * 0.22));
  col += uSunColor * (hl * (2.8 + 5.0 * vInfo.w) + h2 * 1.1 * smoothstep(3.0, 6.0, px));

  gl_FragColor = vec4(col, cover * vInfo.y);
}
`;

// Contact shadow on the water (multiplied into the scene).
const shadowVert = /* glsl */ `
${GLSL.pond}
${FX_GLSL}
${motion}
varying vec2 vQ;
varying float vAlpha;
void main() {
  vec3 P, V;
  float age;
  if (!dropletState(P, V, age)) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }
  float h = max(P.y, 0.0);
  float R = dropletRadius(age) * (1.5 + 1.2 * h);                 // softer and wider from higher up
  float px = R * uFxView.x;
  float boost = max(1.0, 1.6 / px);
  R *= boost;
  vQ = position.xy;
  // Faint at take-off (the bead covers it anyway), strongest a hand above the water, then it
  // thins out with height.
  vAlpha = smoothstep(0.0, 0.1, h) / ((1.0 + 0.9 * h) * boost * boost) * smoothstep(0.0, 0.04, aVel.w - age);
  vec2 S = pondLightXZ(P);
  gl_Position = projectionMatrix * viewMatrix * vec4(S.x + position.x * R, 0.0, S.y + position.y * R, 1.0);
}
`;

const shadowFrag = /* glsl */ `
uniform vec3 uShadowTint;
uniform float uDropShadow;
varying vec2 vQ;
varying float vAlpha;
void main() {
  float a = clamp((1.0 - smoothstep(0.05, 1.0, dot(vQ, vQ))) * vAlpha * uDropShadow, 0.0, 1.0);
  gl_FragColor = vec4(mix(vec3(1.0), uShadowTint, a), 1.0);
}
`;

export function createDroplets(ctx, capacity = 2048) {
  const pool = new InstancePool(capacity, STRIDE, 3);
  const geometry = makeQuadGeometry();
  geometry.setAttribute('aOrigin', pool.attribute(4, 0));
  geometry.setAttribute('aVel', pool.attribute(4, 4));
  geometry.setAttribute('aMisc', pool.attribute(4, 8));

  const uniforms = pondUniforms({
    ...FXU,
    uGravity: { value: GRAVITY },
    uGrow: { value: 0.5 },
    uShutter: { value: 1 / 42 },
    uMaxStretch: { value: 1.7 },
    uMinPx: { value: 1.15 },
  });

  const material = new THREE.ShaderMaterial({
    uniforms,
    vertexShader: vert,
    fragmentShader: frag,
    transparent: true,
    depthTest: true,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
  const mesh = new THREE.Mesh(geometry, material);
  mesh.frustumCulled = false;
  mesh.renderOrder = 20;
  warmUp(mesh);
  ctx.scenes.above.add(mesh);

  const shadowMaterial = new THREE.ShaderMaterial({
    uniforms: {
      ...uniforms,
      uShadowTint: { value: new THREE.Color().setRGB(0.24, 0.5, 0.62) },
      uDropShadow: { value: 1.2 },
    },
    vertexShader: shadowVert,
    fragmentShader: shadowFrag,
    transparent: true,
    depthTest: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    blending: THREE.CustomBlending,
    blendEquation: THREE.AddEquation,
    blendSrc: THREE.ZeroFactor,
    blendDst: THREE.SrcColorFactor,
    blendSrcAlpha: THREE.ZeroFactor,
    blendDstAlpha: THREE.OneFactor,
  });
  const shadow = new THREE.Mesh(geometry, shadowMaterial);
  shadow.frustumCulled = false;
  shadow.renderOrder = 4; // on the water, above the foam, below everything airborne
  warmUp(shadow);
  ctx.scenes.above.add(shadow);

  const d = pool.data;

  return {
    pool,
    mesh,
    shadow,
    uniforms,
    /**
     * Throw one droplet. `birth` is on the fx clock and may lie in the future.
     * Returns the flight time (seconds from birth until it is back at y = 0).
     */
    spawn(x, y, z, vx, vy, vz, birth, radius, seed, fat, glint) {
      const life = (vy + Math.sqrt(vy * vy + 2 * GRAVITY * Math.max(y, 0))) / GRAVITY;
      const o = pool.alloc();
      d[o] = x;
      d[o + 1] = y;
      d[o + 2] = z;
      d[o + 3] = birth;
      d[o + 4] = vx;
      d[o + 5] = vy;
      d[o + 6] = vz;
      d[o + 7] = life;
      d[o + 8] = radius;
      d[o + 9] = seed;
      d[o + 10] = fat;
      d[o + 11] = glint;
      pool.keepAlive(birth + life);
      return life;
    },
    update(fxTime) {
      pool.flush();
      showWhileAlive(mesh, pool, fxTime);
      showWhileAlive(shadow, pool, fxTime);
    },
    dispose() {
      ctx.scenes.above.remove(mesh);
      ctx.scenes.above.remove(shadow);
      geometry.dispose();
      material.dispose();
      shadowMaterial.dispose();
    },
  };
}
