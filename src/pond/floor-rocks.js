// Pond floor – instanced 3D river stones.
//
// One unit dome per level of detail; every stone is an instance. The vertex shader turns the dome
// into a unique smooth pebble: a sphere pushed in and out by three seeded sine lobes (with the
// exact analytic normal), then squashed, tilted and turned. Drawn twice: into the underwater
// scene (pondLight + pondFog) and into the sun's shadow mask.

import * as THREE from 'three';
import { GLSL, pondUniforms, shadowCasterParams } from '../core/shared.js';
import { SAND_LIGHT, SAND_DARK, MOSS_DARK, MOSS_LIGHT } from './floor-bake.js';

const vec3 = (c) => `vec3(${c.map((v) => v.toFixed(4)).join(', ')})`;

// Level of detail by footprint radius: segments around, rings from the top down, capacity.
const LODS = [
  { minR: 0.8, seg: 40, rings: 10, max: 20 }, // boulders
  { minR: 0.24, seg: 24, rings: 6, max: 96 }, // stones
  { minR: 0, seg: 14, rings: 4, max: 260 }, // small stones
];
const POLAR_MAX = 1.98; // the dome reaches a little below its equator, into the sand

function domeGeometry(seg, rings) {
  const pos = [0, 1, 0];
  const idx = [];
  for (let r = 1; r <= rings; r++) {
    // slightly denser rings toward the equator, where the silhouette is
    const t = r / rings;
    const polar = POLAR_MAX * (0.55 * t + 0.45 * Math.sin((t * Math.PI) / 2));
    const y = Math.cos(polar);
    const s = Math.sin(polar);
    const twist = (r % 2) * (Math.PI / seg);
    for (let j = 0; j < seg; j++) {
      const a = (j / seg) * Math.PI * 2 + twist;
      pos.push(Math.cos(a) * s, y, Math.sin(a) * s);
    }
  }
  for (let j = 0; j < seg; j++) idx.push(0, 1 + ((j + 1) % seg), 1 + j);
  for (let r = 1; r < rings; r++) {
    const a0 = 1 + (r - 1) * seg;
    const b0 = 1 + r * seg;
    for (let j = 0; j < seg; j++) {
      const j1 = (j + 1) % seg;
      // rings are offset by half a step on odd rows → near-equilateral triangles
      if (r % 2 === 1) {
        idx.push(a0 + j, b0 + j1, b0 + j);
        idx.push(a0 + j, a0 + j1, b0 + j1);
      } else {
        idx.push(a0 + j, a0 + j1, b0 + j);
        idx.push(a0 + j1, b0 + j1, b0 + j);
      }
    }
  }
  const g = new THREE.InstancedBufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setIndex(idx);
  g.instanceCount = 0;
  return g;
}

const rockVertex = /* glsl */ `
attribute vec4 iA;      // centre x, y, z, yaw
attribute vec4 iB;      // half extents x, y, z, shape seed
attribute vec4 iC;      // tilt about x, tilt about z, moss, unused
attribute vec4 iD;      // sand height at the centre, its slope in x, in z, unused
attribute vec3 iTint;   // albedo

${GLSL.noise}

// Unit sphere direction → lumpy stone (object space, before scaling). Exact normal out.
vec3 rockShape(vec3 d, float seed, out vec3 nrm) {
  vec3 k1 = normalize(hash33(vec3(seed, 1.3, 7.1)) - 0.5 + 1e-4);
  vec3 k2 = normalize(hash33(vec3(seed, 5.7, 2.9)) - 0.5 + 1e-4);
  vec3 k3 = normalize(hash33(vec3(seed, 9.1, 4.3)) - 0.5 + 1e-4);
  vec3 ph = hash33(vec3(seed, 3.3, 8.8)) * 6.2831853;
  const vec3 amp = vec3(0.105, 0.07, 0.04);
  const vec3 frq = vec3(1.75, 2.9, 4.4);
  vec3 arg = frq * vec3(dot(d, k1), dot(d, k2), dot(d, k3)) + ph;
  vec3 sn = sin(arg), cn = cos(arg);
  float r = 1.0 + dot(amp, sn);
  vec3 grad = amp.x * frq.x * cn.x * k1 + amp.y * frq.y * cn.y * k2 + amp.z * frq.z * cn.z * k3;
  nrm = r * d - (grad - dot(grad, d) * d);
  return r * d;
}

// Fills world position + normal; returns the stone-space position (world units, unrotated).
vec3 rockWorld(out vec3 world, out vec3 normal) {
  vec3 nObj;
  vec3 pObj = rockShape(normalize(position), iB.w, nObj);
  vec3 pS = pObj * iB.xyz;
  vec3 nS = nObj / iB.xyz;
  float cy = cos(iA.w), sy = sin(iA.w);
  float cx = cos(iC.x), sx = sin(iC.x);
  float cz = cos(iC.y), sz = sin(iC.y);
  mat3 rotX = mat3(1.0, 0.0, 0.0,  0.0, cx, sx,  0.0, -sx, cx);
  mat3 rotZ = mat3(cz, sz, 0.0,  -sz, cz, 0.0,  0.0, 0.0, 1.0);
  mat3 rotY = mat3(cy, 0.0, sy,  0.0, 1.0, 0.0,  -sy, 0.0, cy);
  mat3 R = rotY * rotX * rotZ;
  world = iA.xyz + R * pS;
  normal = normalize(R * nS);
  return pS;
}
`;

const mainVert = /* glsl */ `
${GLSL.pond}
${rockVertex}
varying vec3 vWorld;
varying vec3 vNormal;
varying vec3 vStone;
varying vec3 vTint;
varying vec4 vLook;     // height above the sand, moss, seed, band phase
varying vec3 vBand;
varying vec2 vTex;
void main() {
  vec3 world, normal;
  vStone = rockWorld(world, normal);
  vWorld = world;
  vNormal = normal;
  vTint = iTint;
  // Surface mapping: stereographic from the top of the dome. It is conformal, so the grain never
  // smears down the steep sides of a tall boulder the way a plain top-down projection does.
  vec3 d = normalize(position);
  vTex = d.xz / (1.15 + d.y) * (0.95 * (iB.x + iB.z)) + iB.w * vec2(1.71, 2.93);
  float sand = iD.x + iD.y * (world.x - iA.x) + iD.z * (world.z - iA.z);
  vLook = vec4(world.y - sand, iC.z, iB.w, 0.0);
  vec3 h = hash33(vec3(iB.w, 6.1, 1.9));
  vBand = normalize(h - 0.5 + 1e-4) * mix(5.0, 14.0, h.x) / max(iB.y, 0.12);
  gl_Position = projectionMatrix * viewMatrix * vec4(world, 1.0);
}
`;

const mainFrag = /* glsl */ `
${GLSL.pond}
uniform sampler2D tGrain;
varying vec3 vWorld;
varying vec3 vNormal;
varying vec3 vStone;
varying vec3 vTint;
varying vec4 vLook;
varying vec3 vBand;
varying vec2 vTex;

const vec3 SAND = ${vec3(SAND_LIGHT.map((v, i) => 0.55 * v + 0.45 * SAND_DARK[i]))};
const vec3 MOSS_DARK = ${vec3(MOSS_DARK)};
const vec3 MOSS_LIGHT = ${vec3(MOSS_LIGHT)};

void main() {
  vec3 N = normalize(vNormal);
  float up = vLook.x;                 // height above the sand
  float seed = vLook.z;

  vec2 tuv = vTex;
  vec4 gA = texture2D(tGrain, tuv * 0.31);
  vec4 gB = texture2D(tGrain, tuv * 1.37 + 0.41);

  // --- stone ---
  vec3 albedo = vTint;
  albedo *= 0.68 + 0.64 * gA.g;                                      // broad mottling
  albedo = mix(albedo, albedo * vec3(1.12, 1.0, 0.84), smoothstep(0.35, 0.75, gB.g));   // warm / cool drift
  albedo *= 0.9 + 0.2 * gB.r;                                        // grain
  float strata = sin(dot(vStone, vBand) + gA.g * 5.0);
  albedo *= 1.0 + 0.09 * strata;                                     // faint bedding lines
  albedo = mix(albedo, albedo * 0.55, gB.b * 0.6 * step(0.45, fract(seed * 3.7)));     // dark mineral specks
  albedo = mix(albedo, vec3(0.6, 0.58, 0.52), gA.b * 0.3 * step(0.55, fract(seed * 5.3)));   // pale crystals

  // --- moss: creeps over the sun-facing top, thickest in the hollows of the noise ---
  float mossField = N.y * 0.75 + (gA.a - 0.5) * 0.9 + (gB.a - 0.5) * 0.45;
  float moss = smoothstep(0.62, 0.84, mossField + vLook.y * 0.62 - 0.4);
  moss *= smoothstep(0.02, 0.2, up);
  vec3 mossCol = mix(MOSS_DARK, MOSS_LIGHT, clamp(gB.a * 1.3 - 0.1 + 0.25 * gB.r, 0.0, 1.0));
  albedo = mix(albedo, mossCol, moss * 0.92);

  // --- sand: banked against the foot, a dusting settled on the flatter tops ---
  float skirt = 1.0 - smoothstep(0.0, 0.11, up + (gB.g - 0.5) * 0.09);
  float dust = smoothstep(0.55, 1.0, N.y) * (0.1 + 0.22 * gA.r) * (1.0 - moss);
  vec3 sandCol = SAND * (0.85 + 0.3 * gB.r);
  albedo = mix(albedo, sandCol, clamp(skirt * 0.85 + dust, 0.0, 1.0));

  // --- light ---
  // Darker where it meets the floor, and a soft fall-off toward the flanks: with the sun almost
  // overhead and the camera straight above, this is what makes a stone read as round.
  float ao = mix(0.45, 1.0, smoothstep(0.0, 0.42, up)) * mix(0.7, 1.08, clamp(N.y, 0.0, 1.0));
  vec3 light = pondLight(vWorld, N);
  // soft knee: caustic streaks stay luminous without turning the stone to glass
  float peak = max(light.r, max(light.g, light.b));
  light *= 1.0 / (1.0 + 0.22 * max(peak - 2.4, 0.0));
  vec3 col = albedo * light * ao;

  gl_FragColor = vec4(pondFog(col, -vWorld.y), 1.0);
}
`;

const shadowVert = /* glsl */ `
${GLSL.pond}
${rockVertex}
varying float vHeight;
void main() {
  vec3 worldPos, normal;
  rockWorld(worldPos, normal);
  vHeight = pondHeightCode(worldPos.y);
  gl_Position = pondShadowClip(worldPos);
}
`;

const shadowFrag = /* glsl */ `
varying float vHeight;
void main() {
  float alpha = 1.0;
  gl_FragColor = vec4(alpha, alpha * vHeight, 0.0, 1.0);
}
`;

export function createRocks(ctx, grainTexture) {
  const material = new THREE.ShaderMaterial({
    uniforms: pondUniforms({ tGrain: { value: grainTexture } }),
    vertexShader: mainVert,
    fragmentShader: mainFrag,
  });
  const shadowMaterial = new THREE.ShaderMaterial({
    uniforms: pondUniforms(),
    vertexShader: shadowVert,
    fragmentShader: shadowFrag,
    ...shadowCasterParams(),
  });

  const lods = LODS.map((L) => {
    const geometry = domeGeometry(L.seg, L.rings);
    const attr = {
      iA: new THREE.InstancedBufferAttribute(new Float32Array(L.max * 4), 4),
      iB: new THREE.InstancedBufferAttribute(new Float32Array(L.max * 4), 4),
      iC: new THREE.InstancedBufferAttribute(new Float32Array(L.max * 4), 4),
      iD: new THREE.InstancedBufferAttribute(new Float32Array(L.max * 4), 4),
      iTint: new THREE.InstancedBufferAttribute(new Float32Array(L.max * 3), 3),
    };
    for (const k in attr) geometry.setAttribute(k, attr[k]);
    const mesh = new THREE.Mesh(geometry, material);
    const shadow = new THREE.Mesh(geometry, shadowMaterial);
    mesh.frustumCulled = shadow.frustumCulled = false;
    mesh.renderOrder = -2; // early in the opaque pass, so they hide the floor behind them
    ctx.scenes.underwater.add(mesh);
    ctx.scenes.shadow.add(shadow);
    return { geometry, attr, mesh, shadow, max: L.max, tris: geometry.index.count / 3 };
  });

  const stats = { count: 0, triangles: 0 };

  return {
    stats,
    /** One mesh per program (for precompiling): the lit pass and the shadow pass. */
    probes: { underwater: lods[0].mesh, shadow: lods[0].shadow },
    /**
     * Upload a new set of stones (called on layout changes only).
     * budget: most triangles the stones may use. On a very wide pond there are more stones than
     * the budget allows at full detail; the size thresholds then move up until it fits, so it is
     * always the smallest stones of a class that drop a level.
     */
    set(rocks, budget = Infinity) {
      let t0 = LODS[0].minR;
      let t1 = LODS[1].minR;
      for (let pass = 0; pass < 10; pass++) {
        let tris = 0;
        for (const r of rocks) tris += lods[r.r >= t0 ? 0 : r.r >= t1 ? 1 : 2].tris;
        if (tris <= budget) break;
        t0 *= 1.08;
        t1 *= 1.2;
      }
      const n = [0, 0, 0];
      for (const r of rocks) {
        let k = r.r >= t0 ? 0 : r.r >= t1 ? 1 : 2;
        while (k < 2 && n[k] >= lods[k].max) k++; // a full level spills into the next one down
        const L = lods[k];
        const i = n[k];
        if (i >= L.max) continue;
        L.attr.iA.setXYZW(i, r.x, r.y, r.z, r.yaw);
        L.attr.iB.setXYZW(i, r.sx, r.sy, r.sz, r.seed);
        L.attr.iC.setXYZW(i, r.tiltX, r.tiltZ, r.moss, 0);
        L.attr.iD.setXYZW(i, r.ground, r.gx, r.gz, 0);
        L.attr.iTint.setXYZ(i, r.color[0], r.color[1], r.color[2]);
        n[k] = i + 1;
      }
      stats.count = 0;
      stats.triangles = 0;
      lods.forEach((L, k) => {
        L.geometry.instanceCount = n[k];
        L.mesh.visible = L.shadow.visible = n[k] > 0;
        for (const key in L.attr) L.attr[key].needsUpdate = true;
        stats.count += n[k];
        stats.triangles += n[k] * L.tris;
      });
    },
    dispose() {
      for (const L of lods) {
        ctx.scenes.underwater.remove(L.mesh);
        ctx.scenes.shadow.remove(L.shadow);
        L.geometry.dispose();
      }
      material.dispose();
      shadowMaterial.dispose();
    },
  };
}
