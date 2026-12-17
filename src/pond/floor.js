// The pond floor: sand, pebbles, river stones and water plants.
//
// Contract: createFloor(ctx) → { update?, resize?(view), dispose? } and it sets
// ctx.floorHeightAt = (x, z) => world y of the floor (sand + rocks as smooth bumps), which the
// koi use to stay above the ground.
//
// PARTS
//   floor-layout.js   analytic terrain (bowl + dunes) and the placement of every rock and plant
//   floor-bake.js     one-off render-to-texture of the sand / pebble / moss detail (world space)
//   floor-rocks.js    instanced 3D river stones (+ shadow casters)
//   floor-plants.js   instanced swaying plants (+ shadow casters)
//   this file         the floor mesh itself and the glue: layout → instances → bake
//
// PER FRAME the floor costs one mip-mapped albedo tap, one tiling grain tap and the shared
// pondLight() / pondFog(); everything procedural happens once in the bake. Nothing here runs per
// frame on the CPU (plants sway in their vertex shader off the shared uTime).
//
// START-UP: the bake programs are compiled in the background while the rest of the pond starts
// (they are the slowest shaders of the module to compile and nothing else needs them). The bake
// itself then takes a few milliseconds; until it lands the floor is plain sand, and the detail
// fades in over the first moments.
//
// RESIZE: rocks and plants are re-laid out immediately (their positions are a continuous function
// of the view size, so they glide rather than pop); the floor texture is re-baked once the size
// has settled, because the contact shading around the rocks has to follow them.

import * as THREE from 'three';
import { GLSL, pondUniforms, dummyCamera } from '../core/shared.js';
import { createTerrain } from './floor-layout.js';
import { FloorBaker, makeNoiseTextures, SAND_LIGHT, SAND_DARK } from './floor-bake.js';
import { createRocks } from './floor-rocks.js';
import { createPlants } from './floor-plants.js';

const MESH_PAD = 2.5; // floor mesh reaches this far beyond the domain
const BAKE_PAD = 0.3; // baked texture reaches this far beyond it (nothing further out is ever seen)
const GRID_QUADS = 3600; // floor mesh resolution (the relief is very smooth)
const BAKE_SETTLE_MS = 220; // re-bake this long after the last resize event…
const BAKE_MAX_WAIT_MS = 900; // …but never lag further behind than this during a long drag
const DRAFT_SCALE = 0.5; // until then a quick bake at this fraction of the resolution stands in
const TIER_MAX = { low: 2048, medium: 3072, high: 4096 };
const PROP_BUDGET = 40000; // triangles for all rocks + plants together
const REVEAL_MS = 500; // the baked detail fades in over this long once the first bake lands

const floorVert = /* glsl */ `
uniform float uRelief;
varying vec3 vWorld;
varying vec3 vNormal;
void main() {
  vWorld = position;
  // The dunes are gentle; lean the normal a little further so their form reads under the caustics.
  vNormal = normalize(vec3(normal.x * uRelief, normal.y, normal.z * uRelief));
  gl_Position = projectionMatrix * viewMatrix * vec4(position, 1.0);
}
`;

const floorFrag = /* glsl */ `
${GLSL.pond}
uniform sampler2D tFloor;      // baked albedo, gamma-2 encoded
uniform sampler2D tGrain;      // tiling grain: keeps the sand crisp when magnified
uniform vec4 uFloorRect;       // xy: min corner of the bake (world x, z); zw: 1 / size
uniform vec3 uGrade;           // albedo gain, grain amount, highlight knee
uniform vec4 uPlain;           // rgb: plain sand (shown until the bake is ready), a: reveal 0 → 1
varying vec3 vWorld;
varying vec3 vNormal;
void main() {
  vec2 uv = (vWorld.xz - uFloorRect.xy) * uFloorRect.zw;
  vec3 tex = texture2D(tFloor, uv, -0.4).rgb;
  vec3 albedo = mix(uPlain.rgb, tex * tex, uPlain.a) * uGrade.x;
  float grain = texture2D(tGrain, vWorld.xz * 0.61).r;
  albedo *= 1.0 + uGrade.y * (grain - 0.5);

  vec3 light = pondLight(vWorld, normalize(vNormal));
  // Soft knee on the brightest caustic filaments: they stay luminous but do not burn to white.
  float peak = max(light.r, max(light.g, light.b));
  light *= 1.0 / (1.0 + uGrade.z * max(peak - 3.0, 0.0));

  gl_FragColor = vec4(pondFog(albedo * light, -vWorld.y), 1.0);
}
`;

export function createFloor(ctx) {
  const { renderer } = ctx;
  const tInit = performance.now();
  const rng = ctx.rng.fork();
  const terrain = createTerrain(rng.fork());
  const noise = makeNoiseTextures();
  const baker = new FloorBaker(renderer, rng.fork(), noise);
  const rocks = createRocks(ctx, noise.grain);
  const plants = createPlants(ctx, noise.grain);

  const material = new THREE.ShaderMaterial({
    uniforms: pondUniforms({
      tFloor: { value: noise.grain }, // stand-in until the first bake (uPlain.a is 0 until then)
      tGrain: { value: noise.grain },
      uFloorRect: { value: new THREE.Vector4(0, 0, 1, 1) },
      uRelief: { value: 3.2 },
      uGrade: { value: new THREE.Vector3(1.5, 0.7, 0.12) },
      uPlain: {
        value: new THREE.Vector4(
          0.48 * SAND_LIGHT[0] + 0.42 * SAND_DARK[0],
          0.48 * SAND_LIGHT[1] + 0.42 * SAND_DARK[1],
          0.48 * SAND_LIGHT[2] + 0.42 * SAND_DARK[2],
          0,
        ),
      },
    }),
    vertexShader: floorVert,
    fragmentShader: floorFrag,
  });

  // --- floor mesh: a grid displaced on the CPU by the analytic terrain -------------------------
  let geometry = null;
  let gridNX = 0;
  let gridNZ = 0;
  const mesh = new THREE.Mesh(new THREE.BufferGeometry(), material);
  mesh.frustumCulled = false;
  mesh.renderOrder = 10; // last of the opaque pass: koi, rocks and plants have already hidden parts of it
  ctx.scenes.underwater.add(mesh);

  // The reveal runs on wall-clock time from the draw call itself, so it also completes while the
  // simulation is paused. Once it has finished this is a single comparison per frame.
  let revealStart = 0;
  mesh.onBeforeRender = () => {
    const plain = material.uniforms.uPlain.value;
    if (revealStart === 0 || plain.w >= 1) return;
    const t = Math.min(1, (performance.now() - revealStart) / REVEAL_MS);
    plain.w = t * t * (3 - 2 * t);
  };

  function buildGrid(nx, nz) {
    if (geometry) geometry.dispose();
    geometry = new THREE.BufferGeometry();
    const count = (nx + 1) * (nz + 1);
    geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(count * 3), 3));
    geometry.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(count * 3), 3));
    const index = new (count > 65535 ? Uint32Array : Uint16Array)(nx * nz * 6);
    let k = 0;
    for (let j = 0; j < nz; j++) {
      for (let i = 0; i < nx; i++) {
        const a = j * (nx + 1) + i;
        const b = a + nx + 1;
        index[k++] = a; index[k++] = b; index[k++] = a + 1;
        index[k++] = a + 1; index[k++] = b; index[k++] = b + 1;
      }
    }
    geometry.setIndex(new THREE.BufferAttribute(index, 1));
    mesh.geometry = geometry;
    gridNX = nx;
    gridNZ = nz;
  }

  function shapeGrid(view) {
    const d = view.domain;
    const x0 = d.x0 - MESH_PAD;
    const z0 = d.z0 - MESH_PAD;
    const w = d.w + MESH_PAD * 2;
    const h = d.h + MESH_PAD * 2;
    const nx = Math.max(8, Math.round(Math.sqrt((GRID_QUADS * w) / h)));
    const nz = Math.max(8, Math.round(GRID_QUADS / nx));
    if (nx !== gridNX || nz !== gridNZ) buildGrid(nx, nz);
    const pos = geometry.attributes.position.array;
    const nor = geometry.attributes.normal.array;
    const e = 0.08;
    let k = 0;
    for (let j = 0; j <= nz; j++) {
      const z = z0 + (h * j) / nz;
      for (let i = 0; i <= nx; i++) {
        const x = x0 + (w * i) / nx;
        const y = terrain.ground(x, z);
        const gx = (terrain.ground(x + e, z) - terrain.ground(x - e, z)) / (2 * e);
        const gz = (terrain.ground(x, z + e) - terrain.ground(x, z - e)) / (2 * e);
        const inv = 1 / Math.sqrt(gx * gx + gz * gz + 1);
        pos[k] = x; pos[k + 1] = y; pos[k + 2] = z;
        nor[k] = -gx * inv; nor[k + 1] = inv; nor[k + 2] = -gz * inv;
        k += 3;
      }
    }
    geometry.attributes.position.needsUpdate = true;
    geometry.attributes.normal.needsUpdate = true;
  }

  // --- bake ------------------------------------------------------------------------------------
  const stats = {
    initMs: 0, compileMs: 0, bakeMs: 0, bakes: 0, bakeWidth: 0, bakeHeight: 0,
    rocks: 0, plants: 0, propTriangles: 0, floorTriangles: 0,
  };
  let layout = null;
  let bakedKey = '';
  let wantedKey = '';
  let bakeTimer = 0;
  let pendingSince = 0;
  let compiled = false; // bake programs ready?
  let disposed = false;

  function bakeRect(view) {
    const d = view.domain;
    return { x0: d.x0 - BAKE_PAD, z0: d.z0 - BAKE_PAD, w: d.w + BAKE_PAD * 2, h: d.h + BAKE_PAD * 2 };
  }

  /** Texture size: about 1.3 texels per screen pixel at floor depth, within the tier's budget. */
  function bakeSize(view, rect) {
    const pr = view.pixelRatio / (ctx.quality.renderScale || 1);
    const pxPerUnit = (view.cssW * pr) / view.w / terrain.frame.floorScale;
    const long = Math.max(rect.w, rect.h);
    const cap = Math.min(TIER_MAX[ctx.quality.tier] ?? 3072, renderer.capabilities.maxTextureSize);
    const size = Math.min(cap, Math.max(2048, Math.ceil((long * pxPerUnit * 1.3) / 256) * 256));
    const k = size / long;
    return { width: Math.max(64, Math.round(rect.w * k)), height: Math.max(64, Math.round(rect.h * k)) };
  }

  function bakeNow(measure = false, draft = false) {
    clearTimeout(bakeTimer);
    bakeTimer = 0;
    if (!draft) pendingSince = 0;
    const view = ctx.view;
    const rect = bakeRect(view);
    let size = bakeSize(view, rect);
    if (draft) {
      size = { width: Math.max(64, Math.round(size.width * DRAFT_SCALE)), height: Math.max(64, Math.round(size.height * DRAFT_SCALE)) };
    } else if (baker.target && bakedKey === wantedKey && size.width < baker.target.width) {
      // Never shrink a texture we already have for the same rectangle (quality changes must not hitch).
      size = { width: baker.target.width, height: baker.target.height };
    }
    const sun = ctx.U.uSunDir.value;
    const t0 = performance.now();
    const texture = baker.bake({
      rect,
      width: size.width,
      height: size.height,
      frame: terrain.frame,
      sunXZ: [sun.x, sun.z],
      rocks: layout.rocks,
      beds: layout.beds,
    });
    if (measure) {
      // Reading a pixel back forces the GPU to finish, so the time is real.
      const px = new Uint8Array(4);
      renderer.readRenderTargetPixels(baker.target, 0, 0, 1, 1, px);
      stats.bakeMs = performance.now() - t0;
    }
    material.uniforms.tFloor.value = texture;
    material.uniforms.uFloorRect.value.set(rect.x0, rect.z0, 1 / rect.w, 1 / rect.h);
    if (revealStart === 0) revealStart = performance.now();
    bakedKey = wantedKey;
    stats.bakes++;
    stats.bakeWidth = size.width;
    stats.bakeHeight = size.height;
    return stats.bakeMs;
  }

  function scheduleBake() {
    const now = performance.now();
    if (!pendingSince) pendingSince = now;
    clearTimeout(bakeTimer);
    const wait = now - pendingSince > BAKE_MAX_WAIT_MS ? 0 : BAKE_SETTLE_MS;
    bakeTimer = setTimeout(() => bakeNow(false), wait);
  }

  // --- layout → instances → bake ------------------------------------------------------------
  let viewKey = '';

  function apply(view, immediate) {
    const d = view.domain;
    const key = [view.w, view.h, view.camH, d.x0, d.z0, d.w, d.h].map((v) => v.toFixed(3)).join(',');
    if (key !== viewKey) {
      viewKey = key;
      layout = terrain.layout(view);
      shapeGrid(view);
      plants.set(layout.plants);
      rocks.set(layout.rocks, PROP_BUDGET - plants.stats.triangles);
      stats.rocks = rocks.stats.count;
      stats.plants = plants.stats.count;
      stats.propTriangles = rocks.stats.triangles + plants.stats.triangles;
      stats.floorTriangles = gridNX * gridNZ * 2;
      wantedKey = key;
    }
    plants.applyQuality();
    if (!compiled) return; // the first bake follows as soon as its programs are ready
    if (bakedKey !== wantedKey) {
      if (immediate || !baker.target) {
        bakeNow(false);
      } else {
        // The rocks have moved and the old bake no longer fits them (or does not even reach the
        // new edges of the view): a quick half-resolution bake goes up at once, so there is never
        // a smeared or ghosted floor on screen; the full one follows when the resize has settled.
        bakeNow(false, true);
        scheduleBake();
      }
    } else if (baker.target) {
      // Same rectangle, but the screen may now want (much) more texels than we baked.
      const size = bakeSize(view, bakeRect(view));
      if (size.width > baker.target.width * 1.2) scheduleBake();
    }
  }

  ctx.floorHeightAt = terrain.heightAt;
  apply(ctx.view, true);

  // Hand the run-time programs to the driver's compile threads right away: by the time the first
  // frame draws them they are (nearly) done, instead of each one stalling that frame in turn.
  // Then the bake programs, which only the bake needs.
  {
    const probe = new THREE.WebGLRenderTarget(1, 1, { depthBuffer: false, stencilBuffer: false });
    const prev = renderer.getRenderTarget();
    renderer.setRenderTarget(probe); // programs are keyed on "is a render target bound"
    const camera = ctx.camera || dummyCamera;
    for (const m of [mesh, rocks.probes.underwater, plants.probes.underwater]) renderer.compile(m, camera, ctx.scenes.underwater);
    for (const m of [rocks.probes.shadow, plants.probes.shadow]) renderer.compile(m, camera, ctx.scenes.shadow);
    renderer.setRenderTarget(prev);
    probe.dispose();
  }
  baker.prepare().then(() => {
    stats.compileMs = performance.now() - tInit;
    compiled = true;
    if (!disposed && stats.bakes === 0) bakeNow(false);
  });
  stats.initMs = performance.now() - tInit; // time this module blocks start-up for

  // A restored GPU context comes back with empty render targets: the baked sand is gone. Fall back
  // to the plain sand colour for a moment, bake again and let the reveal fade the detail back in.
  const offRestored = ctx.events.on('contextrestored', () => {
    if (disposed || !compiled || !layout) return;
    material.uniforms.uPlain.value.w = 0;
    revealStart = 0;
    bakeNow(false);
  });

  return {
    stats,
    terrain,
    material,
    rocks,
    plants,
    /** Height of the bare sand (no rocks). */
    groundAt: terrain.ground,
    /** Re-bake right now and return how long the GPU really took (ms). For profiling. */
    measureBake() {
      compiled = true;
      return bakeNow(true);
    },
    resize(view) {
      apply(view, false);
    },
    dispose() {
      disposed = true;
      clearTimeout(bakeTimer);
      offRestored();
      ctx.scenes.underwater.remove(mesh);
      if (geometry) geometry.dispose();
      material.dispose();
      rocks.dispose();
      plants.dispose();
      baker.dispose();
      noise.dispose();
    },
  };
}
