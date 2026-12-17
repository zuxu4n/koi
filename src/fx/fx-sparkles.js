// Sun sparkles ("kira-kira"): four-point star glints that twinkle for a moment on fresh splashes,
// on droplets at the top of their arc and – very sparsely – on the open water.
//
// Additive HDR billboards. A sparkle can sit still or ride a ballistic arc (same gravity as the
// droplets, so it can be pinned to one for its whole twinkle).

import * as THREE from 'three';
import { GLSL, pondUniforms } from '../core/shared.js';
import { ADDITIVE, FXU, FX_GLSL, GRAVITY, InstancePool, makeQuadGeometry, showWhileAlive, warmUp } from './fx-core.js';

const STRIDE = 12; // x, y, z, birth | vx, vy, vz, life | size, rotation, seed, intensity

const vert = /* glsl */ `
${GLSL.pond}
${FX_GLSL}
attribute vec4 aOrigin;   // x, y, z, birth
attribute vec4 aVel;      // vx, vy, vz, life
attribute vec4 aMisc;     // size (world units, centre to tip), rotation, seed, intensity
varying vec2 vQ;
varying vec3 vInfo;       // x: brightness, y: seed, z: size in pixels

void main() {
  float age = uFxTime - aOrigin.w;
  float life = aVel.w;
  if (age < 0.0 || age >= life) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }
  float tau = age / life;
  vec3 P = aOrigin.xyz + aVel.xyz * age;
  // only moving sparkles fall
  P.y -= 0.5 * ${GRAVITY.toFixed(1)} * age * age * step(1e-4, dot(aVel.xyz, aVel.xyz));

  // Twinkle: snap open, breathe once, close. The star turns a little while it lives.
  float env = sin(3.14159265 * pow(tau, 0.6));
  float flick = 0.82 + 0.18 * sin(tau * 19.0 + aMisc.z * 30.0);
  float size = aMisc.x * (0.35 + 0.65 * env);
  float rot = aMisc.y + (tau - 0.5) * 0.7 * (aMisc.z - 0.5);
  float c = cos(rot), s = sin(rot);
  vec2 q = position.xy;
  vec2 o = vec2(q.x * c - q.y * s, q.x * s + q.y * c) * size;
  vQ = q;
  float persp = cameraPosition.y / max(cameraPosition.y - P.y, 0.5);
  vInfo = vec3(aMisc.w * env * env * flick, aMisc.z, size * persp * uFxView.x);
  gl_Position = projectionMatrix * viewMatrix * vec4(P + vec3(o.x, 0.0, o.y), 1.0);
}
`;

const frag = /* glsl */ `
${GLSL.pond}
varying vec2 vQ;
varying vec3 vInfo;

void main() {
  vec2 a = abs(vQ);
  // Four-point star with concave flanks: |x|^p + |y|^p = 1 is an astroid for p < 1.
  float d = pow(a.x, 0.52) + pow(a.y, 0.52);
  float star = max(1.0 - d, 0.0);
  star = star * star * (3.0 - 2.0 * star);
  // needle-thin rays reaching the tips
  float rays = max(exp(-a.y * 46.0) * (1.0 - a.x), 0.0) + max(exp(-a.x * 46.0) * (1.0 - a.y), 0.0);
  rays *= (1.0 - smoothstep(0.55, 1.0, max(a.x, a.y)));
  float r = length(vQ);
  float core = exp(-r * r * 85.0);
  float halo = exp(-r * r * 9.0) * 0.1;
  float i = star * 1.3 + rays * 0.42 + core * 2.6 + halo;
  i *= (1.0 - smoothstep(0.82, 1.0, max(a.x, a.y)));
  vec3 tint = mix(vec3(1.0, 0.97, 0.88), vec3(0.82, 0.97, 1.0), smoothstep(0.05, 0.6, r));
  gl_FragColor = vec4(uSunColor * tint * (i * vInfo.x), 1.0);
}
`;

export function createSparkles(ctx, capacity = 256) {
  const pool = new InstancePool(capacity, STRIDE, 3);
  const geometry = makeQuadGeometry();
  geometry.setAttribute('aOrigin', pool.attribute(4, 0));
  geometry.setAttribute('aVel', pool.attribute(4, 4));
  geometry.setAttribute('aMisc', pool.attribute(4, 8));

  const material = new THREE.ShaderMaterial({
    uniforms: pondUniforms({ ...FXU }),
    vertexShader: vert,
    fragmentShader: frag,
    transparent: true,
    depthTest: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    ...ADDITIVE,
  });
  const mesh = new THREE.Mesh(geometry, material);
  mesh.frustumCulled = false;
  mesh.renderOrder = 30;
  warmUp(mesh);
  ctx.scenes.above.add(mesh);

  const d = pool.data;
  return {
    pool,
    mesh,
    /** A glint at (x, y, z). Give it a velocity to make it ride a droplet's arc. */
    spawn(x, y, z, vx, vy, vz, birth, life, size, rotation, seed, intensity) {
      const o = pool.alloc();
      d[o] = x;
      d[o + 1] = y;
      d[o + 2] = z;
      d[o + 3] = birth;
      d[o + 4] = vx;
      d[o + 5] = vy;
      d[o + 6] = vz;
      d[o + 7] = life;
      d[o + 8] = size;
      d[o + 9] = rotation;
      d[o + 10] = seed;
      d[o + 11] = intensity;
      pool.keepAlive(birth + life);
    },
    update(fxTime) {
      pool.flush();
      showWhileAlive(mesh, pool, fxTime);
    },
    dispose() {
      ctx.scenes.above.remove(mesh);
      geometry.dispose();
      material.dispose();
    },
  };
}
