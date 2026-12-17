// The splash crown: a thin sheet of water thrown up around the impact.
//
// A real 3D, vertex-animated lathe (instanced, one per splash): the wall shoots up within a tenth
// of a second, flares outward like a bowl, grows round petals along its lip, then falls over and
// tears into flecks. Because it has real height it gets real parallax and perspective under the
// top-down camera, and airborne koi are depth-sorted against it.
// Shading: a milky-turquoise glass sheet that refracts the pond behind it and is shaded like a
// bowl (the side facing the sun glows, the other side goes deep teal), with a thick white beaded
// lip, froth at the root, streaks running up the wall, a sun highlight and a sky sheen.

import * as THREE from 'three';
import { GLSL, pondUniforms } from '../core/shared.js';
import { FXU, FX_GLSL, InstancePool, showWhileAlive, warmUp } from './fx-core.js';

const STRIDE = 12; // x, z, birth, life | radius, height, seed, fingers | leanX, leanZ, flare, gain
const SEGMENTS = 128;
const ROWS = 8;

function buildGeometry() {
  const uv = [];
  const idx = [];
  for (let j = 0; j <= ROWS; j++) {
    for (let i = 0; i <= SEGMENTS; i++) uv.push(i / SEGMENTS, j / ROWS);
  }
  const W = SEGMENTS + 1;
  for (let j = 0; j < ROWS; j++) {
    for (let i = 0; i < SEGMENTS; i++) {
      const a = j * W + i;
      idx.push(a, a + 1, a + W, a + 1, a + W + 1, a + W);
    }
  }
  const g = new THREE.InstancedBufferGeometry();
  // three wants a "position" attribute; the real position is computed from aUV.
  g.setAttribute('position', new THREE.Float32BufferAttribute(new Float32Array((ROWS + 1) * W * 3), 3));
  g.setAttribute('aUV', new THREE.Float32BufferAttribute(uv, 2));
  g.setIndex(idx);
  return g;
}

const vert = /* glsl */ `
${GLSL.pond}
${FX_GLSL}
attribute vec2 aUV;       // x: around 0..1, y: root 0 → lip 1
attribute vec4 aPosT;     // x, z, birth, life
attribute vec4 aParam;    // radius, height, seed, number of petals
attribute vec4 aLean;     // lean x, lean z, flare, gain
varying vec3 vWorld;
varying vec3 vNormal;
varying vec3 vUp;         // tangent running up the wall
varying vec4 vC;          // u, v, tau, petal
varying vec2 vG;          // seed, gain

// The crown surface. u: angle 0..1, v: 0 at the water → 1 at the lip.
vec3 crown(float u, float v, float tau, out float petal) {
  float th = u * 6.28318530718;
  float seed = aParam.z;
  float ph = aParam.w * th + seed * 50.0 + 0.9 * sin(2.0 * th + seed * 23.0);
  float lobe = pow(abs(cos(ph * 0.5)), 0.7);                       // round petals, cusped valleys
  float tall = 0.74 + 0.26 * sin(3.0 * th + seed * 31.0);          // some petals stand taller
  petal = lobe;
  float grown = smoothstep(0.03, 0.26, tau);                       // petals need time to form
  float lip = mix(0.85, 0.4 + 0.8 * lobe * tall, grown);
  float rise = sin(3.14159265 * pow(tau, 0.42));                   // up fast, down slowly
  float H = aParam.y * rise * lip;
  float Rb = aParam.x * (0.62 + 0.66 * (1.0 - (1.0 - tau) * (1.0 - tau)));
  float y = H * pow(v, 0.9);
  float flare = aLean.z * (0.5 + 1.0 * tau);                       // it falls outward as it dies
  float r = Rb + flare * H * (0.25 * v + 0.75 * v * v);
  r += aParam.x * 0.03 * sin(5.0 * th + seed * 11.0 + tau * 4.0);  // never a perfect circle
  return vec3(aPosT.x + cos(th) * r + aLean.x * y, y, aPosT.y + sin(th) * r + aLean.y * y);
}

void main() {
  float age = uFxTime - aPosT.z;
  if (age < 0.0 || age >= aPosT.w) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }
  float tau = age / aPosT.w;
  float petal, unused;
  vec3 P = crown(aUV.x, aUV.y, tau, petal);
  vec3 Pu = crown(aUV.x + 0.003, aUV.y, tau, unused);
  float sv = aUV.y > 0.5 ? -1.0 : 1.0;
  vec3 Pv = crown(aUV.x, aUV.y + 0.04 * sv, tau, unused);
  vUp = (Pv - P) * sv;
  vNormal = cross(vUp, Pu - P);
  vWorld = P;
  vC = vec4(aUV, tau, petal);
  vG = vec2(aParam.z, aLean.w);
  gl_Position = projectionMatrix * viewMatrix * vec4(P, 1.0);
}
`;

const frag = /* glsl */ `
${GLSL.pond}
${FX_GLSL}
uniform sampler2D tFoam;
varying vec3 vWorld;
varying vec3 vNormal;
varying vec3 vUp;
varying vec4 vC;
varying vec2 vG;

void main() {
  float u = vC.x, v = vC.y, tau = vC.z, petal = vC.w;
  float seed = vG.x;
  vec3 N = normalize(vNormal);
  vec3 V = normalize(cameraPosition - vWorld);
  if (dot(N, V) < 0.0) N = -N;
  float ndv = max(dot(N, V), 0.0);

  // Streaks running up the sheet + the noise that tears it apart at the end.
  vec4 n1 = textureLod(tFoam, vec2(u * 5.0 + seed * 3.0, v * 0.22 + seed * 7.0 - tau * 0.2), 0.0);
  vec4 n2 = textureLod(tFoam, vec2(u * 2.0 + seed * 9.0, v * 0.5 + seed), 1.0);
  float tear = smoothstep(0.0, 0.2, n2.b + n1.b * 0.5 - 0.12 - smoothstep(0.45, 1.0, tau) * 1.3 + v * 0.12 * (1.0 - tau));
  if (tear <= 0.0) discard;

  // What is behind the sheet, bent: this is what makes it read as water, not paint.
  vec2 scr = gl_FragCoord.xy / uFxRes;
  vec2 bendUv = N.xz * vec2(uFxView.y, -uFxView.z) * 0.2;
  vec3 bg = textureLod(tFxUnder, clamp(scr + bendUv, 0.003, 0.997), 0.0).rgb;
  bg = mix(vec3(0.16, 0.82, 0.86), bg, uFxUnder);

  float sunN = max(dot(N, uSunDir), 0.0);
  float shade = smoothstep(0.38, 0.95, sunN);                       // bowl shading
  vec3 light = uSunColor * (0.25 + 0.75 * shade) + uSkyColor * 0.55;

  // Wall: clear on the dark side, milky and glowing where the sun hits it.
  vec3 glass = bg * mix(vec3(0.5, 0.82, 0.9), vec3(0.96, 1.08, 1.1), shade) + vec3(0.0, 0.03, 0.04);
  float streak = smoothstep(0.42, 0.78, n1.b);
  float milky = clamp(0.2 + 0.32 * shade * v + streak * (0.12 + 0.3 * v), 0.0, 1.0);
  vec3 col = mix(glass, vec3(0.74, 0.97, 0.99) * light * 0.66, milky);
  col += uSkyColor * pow(max(1.0 - ndv, 0.0), 2.5) * 0.45;

  // Lip: a thick rounded bead of water. Its cross-section is shaded like a glass tube: the
  // normal swings from one flank to the other across the bead, so it catches the sun in a line.
  float lv = clamp((v - 0.66) / 0.34, 0.0, 1.0);
  float lipMask = smoothstep(0.0, 0.2, lv) * (0.85 + 0.15 * petal);
  float across = lv * 2.0 - 1.0;
  vec3 Nl = normalize(N + normalize(vUp) * across * 1.25);
  float sunL = max(dot(Nl, uSunDir), 0.0);
  float tube = sqrt(max(1.0 - across * across, 0.0));
  vec3 lipGlass = bg * vec3(0.8, 1.04, 1.08) * (0.4 + 0.75 * tube) + vec3(0.0, 0.04, 0.05);
  vec3 lipMilk = vec3(0.9, 0.985, 1.0) * (uSunColor * (0.2 + 0.8 * smoothstep(0.3, 0.95, sunL)) + uSkyColor * 0.55);
  vec3 lipCol = mix(lipGlass, lipMilk, 0.4 + 0.2 * petal);
  col = mix(col, lipCol, lipMask);

  // Froth where the sheet leaves the water.
  float root = (1.0 - smoothstep(0.0, 0.16, v)) * (0.45 + 0.55 * n1.a);
  col = mix(col, vec3(0.92, 0.985, 1.0) * light, root * 0.75);

  // The dying sheet turns to spray.
  float spray = smoothstep(0.5, 1.0, tau) * 0.65;
  col = mix(col, vec3(0.93, 0.985, 1.0) * light, spray);

  vec3 Hv = normalize(uSunDir + V);
  float nh = max(dot(N, Hv), 0.0);
  float nhl = max(dot(Nl, Hv), 0.0);
  col += uSunColor * (pow(nh, 140.0) * 4.0 * (1.0 - lipMask) + pow(nh, 16.0) * 0.1 + pow(nhl, 70.0) * 3.2 * lipMask);

  float body = mix(0.52, 0.8, max(milky, shade * 0.4));
  float alpha = max(max(body, lipMask * 0.88), max(root * 0.8, spray));
  alpha *= tear * smoothstep(0.0, 0.05, tau) * (1.0 - smoothstep(0.88, 1.0, tau)) * vG.y;
  gl_FragColor = vec4(col, alpha);
}
`;

export function createCrowns(ctx, foamTexture, capacity = 32) {
  const pool = new InstancePool(capacity, STRIDE, 2);
  const geometry = buildGeometry();
  geometry.setAttribute('aPosT', pool.attribute(4, 0));
  geometry.setAttribute('aParam', pool.attribute(4, 4));
  geometry.setAttribute('aLean', pool.attribute(4, 8));

  const material = new THREE.ShaderMaterial({
    uniforms: pondUniforms({ ...FXU, tFoam: { value: foamTexture } }),
    vertexShader: vert,
    fragmentShader: frag,
    transparent: true,
    depthTest: true,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
  const mesh = new THREE.Mesh(geometry, material);
  mesh.frustumCulled = false;
  mesh.renderOrder = 14;
  warmUp(mesh);
  ctx.scenes.above.add(mesh);

  const d = pool.data;
  return {
    pool,
    mesh,
    /**
     * Raise a crown. radius: of the crater, height: peak height of the wall, petals: integer
     * number of petals along the lip, lean: sideways shear per unit height, flare: how much it
     * opens outward, gain: opacity.
     */
    spawn(x, z, birth, life, radius, height, seed, petals, leanX, leanZ, flare, gain) {
      const o = pool.alloc();
      d[o] = x;
      d[o + 1] = z;
      d[o + 2] = birth;
      d[o + 3] = life;
      d[o + 4] = radius;
      d[o + 5] = height;
      d[o + 6] = seed;
      d[o + 7] = petals;
      d[o + 8] = leanX;
      d[o + 9] = leanZ;
      d[o + 10] = flare;
      d[o + 11] = gain;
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
