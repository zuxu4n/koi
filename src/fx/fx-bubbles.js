// Underwater bubbles: the air a diving koi drags down with it, and the little blups.
//
// Instanced billboards in the underwater scene (so the surface refracts them and the water column
// tints the deep ones). The vertex shader plays the whole life of a bubble from its spawn data:
// it is carried by the plunge (a velocity that drag eats up), accelerates to its rise speed,
// zig-zags and wobbles on the way up and pops at the surface in a tiny ring.
// The rise time is solved on the CPU when the bubble is born, which is also what lets the
// orchestrator poke the water where a big bubble pops.

import * as THREE from 'three';
import { GLSL, pondUniforms } from '../core/shared.js';
import { FXU, FX_GLSL, InstancePool, makeQuadGeometry, showWhileAlive, warmUp } from './fx-core.js';

const STRIDE = 12; // x, y, z, birth | vx, vy, vz, rise time | radius, rise speed, seed, wobble
const DRAG = 4.5; // 1/s – how fast the plunge velocity dies
const ACCEL = 3.6; // 1/s – how fast a bubble reaches its rise speed
const POP = 0.11; // seconds of pop animation at the surface
const TOP = -0.012; // where bubbles burst (just under the surface)

/** Height gained after t seconds (same formula as the vertex shader). */
function heightAt(t, vy, rise) {
  return (vy * (1 - Math.exp(-DRAG * t))) / DRAG + rise * (t - (1 - Math.exp(-ACCEL * t)) / ACCEL);
}

const vert = /* glsl */ `
${GLSL.pond}
${FX_GLSL}
attribute vec4 aSpawn;    // x, y, z, birth
attribute vec4 aVel;      // vx, vy, vz, rise time
attribute vec4 aMisc;     // radius, rise speed, seed, wobble amplitude
uniform float uMinPx;
varying vec2 vQ;
varying vec4 vInfo;       // x: radius px, y: opacity, z: pop phase 0..1, w: depth
varying vec3 vLight;
varying float vVis;

void main() {
  float age = uFxTime - aSpawn.w;
  float T = aVel.w;
  if (age < 0.0 || age >= T + ${POP.toFixed(3)}) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }
  float t = min(age, T);
  float seed = aMisc.z;
  float kd = (1.0 - exp(-${DRAG.toFixed(2)} * t)) / ${DRAG.toFixed(2)};
  vec3 P = aSpawn.xyz + aVel.xyz * kd;
  P.y += aMisc.y * (t - (1.0 - exp(-${ACCEL.toFixed(2)} * t)) / ${ACCEL.toFixed(2)});
  // zig-zag path: wider for big bubbles, settles in after the plunge
  float w = aMisc.w * smoothstep(0.05, 0.5, t);
  float f = 6.0 + 5.0 * fract(seed * 7.13);
  P.x += w * sin(t * f + seed * 40.0);
  P.z += w * cos(t * f * 0.83 + seed * 23.0);
  P.y = min(P.y, ${TOP.toFixed(3)});

  float pop = clamp((age - T) / ${POP.toFixed(3)}, 0.0, 1.0);
  float R = aMisc.x * (0.4 + 0.6 * smoothstep(0.0, 0.09, age)) * (1.0 + 1.5 * pop);
  // shape wobble (bigger bubbles flatten and breathe more)
  float sq = 0.16 * clamp(aMisc.x / 0.05, 0.2, 1.0) * sin(t * 17.0 + seed * 31.0) * (1.0 - pop);

  float persp = cameraPosition.y / max(cameraPosition.y - P.y, 0.5);
  float px = R * persp * uFxView.x;
  float boost = max(1.0, uMinPx / px);
  R *= boost;
  px *= boost;
  float pad = 1.0 + 1.25 / px;
  vec2 c = position.xy * pad;
  vQ = c;
  vec3 world = P + vec3(c.x * (1.0 + sq), 0.0, c.y * (1.0 - sq)) * R;

  vec3 Pc = vec3(P.x, min(P.y, -0.03), P.z);
  vVis = pondShadow(Pc);
  vLight = uSunColor * (0.9 * vVis) * pondCaustics(Pc) + uAmbientW;
  vInfo = vec4(px, 1.0 / (boost * boost), pop, -P.y);
  gl_Position = projectionMatrix * viewMatrix * vec4(world, 1.0);
}
`;

const frag = /* glsl */ `
${GLSL.pond}
${FX_GLSL}
varying vec2 vQ;
varying vec4 vInfo;
varying vec3 vLight;
varying float vVis;

void main() {
  float r2 = dot(vQ, vQ);
  float r = sqrt(r2);
  float px = vInfo.x;
  float pop = vInfo.z;
  float cover = clamp((1.0 - r) * px + 0.5, 0.0, 1.0);
  if (cover <= 0.0) discard;
  float c2 = min(r2, 1.0);
  float big = smoothstep(1.6, 4.5, px);                           // enough pixels to show detail

  // An air bubble under water is a mirror at grazing angles: a bright rim around a clear
  // middle, with a darker refractive band just inside the rim that makes it read on bright sand.
  float rim = smoothstep(0.58, 0.9, c2);
  float band = smoothstep(0.16, 0.58, c2) * (1.0 - rim);
  float hr = max(0.25, 1.0 / px);
  float hl = 1.0 - smoothstep(hr * 0.5, hr, length(vQ - uFxSunXZ * 0.42));
  float h2 = (1.0 - smoothstep(0.08, 0.17, length(vQ + uFxSunXZ * 0.48))) * big;

  // Popping: the film snaps open into a thin ring.
  float rq = (r - 0.86) / 0.1;
  float ring = exp(-rq * rq);
  float fade = (1.0 - pop) * (1.0 - pop);

  float white = mix(0.85, max(rim, 0.1), big);              // tiny bubbles are bright specks
  white = mix(white, ring, pop);
  white = clamp(white + (hl + h2 * 0.6) * (1.0 - pop), 0.0, 1.0);
  float dark = band * 0.42 * big * (1.0 - pop);

  vec3 lightCol = vec3(0.84, 0.985, 1.0) * vLight + uSunColor * vVis * (hl * 1.4 + h2 * 0.5) * (1.0 - pop);
  vec3 darkCol = vec3(0.03, 0.3, 0.4) * vLight * 0.6;
  float alpha = white + dark * (1.0 - white);
  vec3 col = (lightCol * white + darkCol * dark * (1.0 - white)) / max(alpha, 1e-3);
  col = pondFog(col, vInfo.w);
  gl_FragColor = vec4(col, alpha * cover * vInfo.y * fade);
}
`;

export function createBubbles(ctx, capacity = 2048) {
  const pool = new InstancePool(capacity, STRIDE, 3);
  const geometry = makeQuadGeometry();
  geometry.setAttribute('aSpawn', pool.attribute(4, 0));
  geometry.setAttribute('aVel', pool.attribute(4, 4));
  geometry.setAttribute('aMisc', pool.attribute(4, 8));

  const material = new THREE.ShaderMaterial({
    uniforms: pondUniforms({ ...FXU, uMinPx: { value: 1.0 } }),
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
  ctx.scenes.underwater.add(mesh);

  const d = pool.data;
  return {
    pool,
    mesh,
    /**
     * Release one bubble at (x, y, z) (y < 0) with a starting velocity that drag will eat up.
     * `rise` is its terminal rise speed. Returns the time (seconds after birth) at which it
     * reaches the surface.
     */
    spawn(x, y, z, vx, vy, vz, birth, radius, rise, seed, wobble) {
      if (y > -0.03) y = -0.03;
      // Solve heightAt(T) = TOP - y by bisection (the bubble may dip before it rises).
      const need = TOP - y;
      let lo = 0;
      let hi = (need + Math.max(0, -vy) / DRAG) / rise + 1 / ACCEL + 0.02;
      for (let i = 0; i < 14; i++) {
        const mid = 0.5 * (lo + hi);
        if (heightAt(mid, vy, rise) < need) lo = mid;
        else hi = mid;
      }
      const o = pool.alloc();
      d[o] = x;
      d[o + 1] = y;
      d[o + 2] = z;
      d[o + 3] = birth;
      d[o + 4] = vx;
      d[o + 5] = vy;
      d[o + 6] = vz;
      d[o + 7] = hi;
      d[o + 8] = radius;
      d[o + 9] = rise;
      d[o + 10] = seed;
      d[o + 11] = wobble;
      pool.keepAlive(birth + hi + POP);
      return hi;
    },
    update(fxTime) {
      pool.flush();
      showWhileAlive(mesh, pool, fxTime);
    },
    dispose() {
      ctx.scenes.underwater.remove(mesh);
      geometry.dispose();
      material.dispose();
    },
  };
}
