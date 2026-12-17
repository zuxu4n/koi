// The koi renderer: sculpted, GPU-instanced koi drawn in three passes.
//
// CONTRACT
//   createKoiRenderer(ctx) → { update(dt, time), dispose() }
//   Every frame it reads ctx.school.fish (state fields documented in koi/school.js) and draws each
//   fish, all GPU-instanced and sorted deepest-first:
//     1. ctx.scenes.underwater  – the part below the water (world y > 0 discarded), pondLight + pondFog
//     2. ctx.scenes.above       – the part above the water (world y < 0 discarded), pondLightAir, wet
//     3. ctx.scenes.shadow      – shadow caster (a light mesh; body opaque, fins ≈ half)
//   Skin is opaque; fins are a second, alpha-blended draw (renderOrder 10) that still writes depth
//   so the refraction pass sees them.
//
// FILES
//   koi-geometry.js   the sculpt (loft, eyes, barbels, fin sheets) and its shared constants
//   koi-shaders.js    spine animation (vertex) and the skin / fin / shadow shading
//   koi-varieties.js  seed → variety, palette + body-plan genes, per-fish pattern tiles
//
// PER-FISH DATA
//   Five vec4 instance attributes (iPos, iRot, iAnim, iLook, iGene). Everything about a koi's
//   *identity* is derived once from fish.seed and cached in a slot: one layer of a small texture
//   array (its pattern) and one row of a float texture (its palette).
//
// LEVEL OF DETAIL
//   The sculpt exists twice: full detail (~4200 triangles) and a mid version (~1300) that is
//   indistinguishable once a koi is under ~200 px long. Each koi picks one by its projected length
//   (with hysteresis, so nobody flickers at the threshold); a whole pond at normal zoom runs on the
//   mid mesh, close-ups and koi falling toward the camera get the full one.

import * as THREE from 'three';
import { CONFIG } from '../core/config.js';
import { dummyCamera, pondUniforms, shadowCasterParams } from '../core/shared.js';
import { buildKoiGeometry } from './koi-geometry.js';
import { koiMainVert, koiBodyFrag, koiFinFrag, koiShadowVert, koiShadowFrag } from './koi-shaders.js';
import { TILE_W, TILE_H, GENE_TEXELS, paintTile, writeGenes } from './koi-varieties.js';

const MAX = CONFIG.fish.hardMax;
const SLOTS = MAX + 32; // identities are recycled lazily, so keep some spare
const TILE_BYTES = TILE_W * TILE_H * 4;
const PHASE_WRAP = Math.PI * 16; // fins beat at fractions of the tail beat; wrap where all of them line up
const ATTRS = ['iPos', 'iRot', 'iAnim', 'iLook', 'iGene'];
const LOD_UP = 215; // projected body length (device px) above which a koi gets the full mesh…
const LOD_DOWN = 185; // …and below which it drops back to the mid mesh

function makeInstanceSet() {
  const set = { count: 0 };
  for (const name of ATTRS) {
    const a = new THREE.InstancedBufferAttribute(new Float32Array(MAX * 4), 4);
    a.setUsage(THREE.DynamicDrawUsage);
    set[name] = a;
  }
  return set;
}

/** A geometry that shares `base`'s vertex data but carries its own instance attributes. */
function instanced(base, set) {
  const g = new THREE.InstancedBufferGeometry();
  for (const name of Object.keys(base.attributes)) g.setAttribute(name, base.attributes[name]);
  g.setIndex(base.index);
  for (const name of ATTRS) g.setAttribute(name, set[name]);
  g.instanceCount = 0;
  return g;
}

export function createKoiRenderer(ctx) {
  const base = buildKoiGeometry();

  // --- identity cache: seed → slot ---------------------------------------------------------
  const pattern = new THREE.DataArrayTexture(new Uint8Array(TILE_BYTES * SLOTS), TILE_W, TILE_H, SLOTS);
  pattern.format = THREE.RGBAFormat;
  pattern.type = THREE.UnsignedByteType;
  pattern.minFilter = pattern.magFilter = THREE.LinearFilter;
  pattern.wrapS = THREE.ClampToEdgeWrapping;
  pattern.wrapT = THREE.RepeatWrapping; // v runs around the body
  pattern.generateMipmaps = false;
  pattern.needsUpdate = true;

  const genes = new THREE.DataTexture(new Float32Array(GENE_TEXELS * SLOTS * 4), GENE_TEXELS, SLOTS, THREE.RGBAFormat, THREE.FloatType);
  genes.minFilter = genes.magFilter = THREE.NearestFilter;
  genes.generateMipmaps = false;
  genes.needsUpdate = true;

  const slotOfSeed = new Map();
  const slotSeed = new Float64Array(SLOTS).fill(-1);
  const slotUsed = new Int32Array(SLOTS).fill(-1); // frame a slot was last drawn
  const slotPlan = new Float32Array(SLOTS * 4); // body-plan genes per slot
  const slotLod = new Uint8Array(SLOTS); // 1 = full detail
  const plan = [1, 1, 1, 0];
  let frame = 0;

  function slotFor(seed) {
    let slot = slotOfSeed.get(seed);
    if (slot !== undefined) return slot;
    // a koi we have not met: paint it into the slot that has gone unused the longest
    slot = 0;
    for (let i = 1; i < SLOTS; i++) if (slotUsed[i] < slotUsed[slot]) slot = i;
    if (slotSeed[slot] >= 0) slotOfSeed.delete(slotSeed[slot]);
    slotOfSeed.set(seed, slot);
    slotSeed[slot] = seed;
    slotLod[slot] = 0;
    paintTile(pattern.image.data, slot * TILE_BYTES, seed);
    pattern.addLayerUpdate(slot);
    pattern.needsUpdate = true;
    writeGenes(genes.image.data, slot * GENE_TEXELS * 4, seed, plan);
    genes.needsUpdate = true;
    slotPlan.set(plan, slot * 4);
    return slot;
  }

  // --- materials (shared by both levels of detail) -------------------------------------------
  const own = {
    tPattern: { value: pattern },
    tGenes: { value: genes },
    uTileRes: { value: new THREE.Vector2(TILE_W, TILE_H) },
  };
  const skin = (air) =>
    new THREE.ShaderMaterial({
      uniforms: pondUniforms(own),
      defines: air ? { KOI_AIR: 1 } : {},
      vertexShader: koiMainVert,
      fragmentShader: koiBodyFrag,
      side: THREE.DoubleSide,
    });
  const fin = (air) =>
    new THREE.ShaderMaterial({
      uniforms: pondUniforms(own),
      defines: air ? { KOI_AIR: 1 } : {},
      vertexShader: koiMainVert,
      fragmentShader: koiFinFrag,
      side: THREE.DoubleSide,
      forceSinglePass: true, // both faces in one draw; the shader turns the normal itself
      transparent: true,
      depthWrite: true, // the refraction pass reads this depth
    });
  const mat = {
    underBody: skin(false),
    underFins: fin(false),
    airBody: skin(true),
    airFins: fin(true),
    shadow: new THREE.ShaderMaterial({ uniforms: pondUniforms(), vertexShader: koiShadowVert, fragmentShader: koiShadowFrag, ...shadowCasterParams() }),
  };

  // --- meshes: { everyone | near the surface } × { mid | full } ------------------------------
  const geometries = [];
  const meshes = [];
  function group(bodyGeo, finsGeo) {
    const all = makeInstanceSet(); // deepest first: underwater + shadow passes
    const near = makeInstanceSet(); // koi at or above the surface: above-water pass
    const make = (geo, set, material, scene, order) => {
      const g = instanced(geo, set);
      const m = new THREE.Mesh(g, material);
      m.frustumCulled = false;
      m.visible = false;
      m.renderOrder = order;
      scene.add(m);
      geometries.push(g);
      meshes.push(m);
      return m;
    };
    return {
      all,
      near,
      under: [make(bodyGeo, all, mat.underBody, ctx.scenes.underwater, 0), make(finsGeo, all, mat.underFins, ctx.scenes.underwater, 10), make(base.shadow, all, mat.shadow, ctx.scenes.shadow, 0)],
      air: [make(bodyGeo, near, mat.airBody, ctx.scenes.above, 0), make(finsGeo, near, mat.airFins, ctx.scenes.above, 10)],
    };
  }
  const lods = [group(base.bodyMid, base.finsMid), group(base.body, base.fins)]; // mid is drawn first: big koi are usually on top

  // --- shader warm-up ------------------------------------------------------------------------
  // The koi meshes are hidden while they have nothing to draw, and nothing is in the air when the
  // pond opens (with ?fish=0 not even in the water): left alone, the koi programs would be compiled
  // when the first koi needs them, a second of frozen frames in the middle of the intro on some
  // drivers. So: hand the programs to
  // the driver's compile threads right now, and keep one mesh per program drawable (with zero
  // instances) until the renderer has really used it once. That happens in the very first frame,
  // behind the loading veil, together with every other shader of the pond.
  const warming = [...lods[0].under, ...lods[0].air]; // the full-detail group shares these materials
  for (const m of warming) {
    m.visible = true;
    m.userData.cold = true;
    m.onAfterRender = function () {
      this.userData.cold = false;
      delete this.onAfterRender; // back to the no-op on the prototype
    };
  }
  {
    const { renderer } = ctx;
    const probe = new THREE.WebGLRenderTarget(1, 1, { depthBuffer: false, stencilBuffer: false });
    const prev = renderer.getRenderTarget();
    renderer.setRenderTarget(probe); // programs are keyed on "is a render target bound"
    const camera = ctx.camera || dummyCamera;
    const g = lods[0];
    renderer.compile(g.under[0], camera, ctx.scenes.underwater);
    renderer.compile(g.under[1], camera, ctx.scenes.underwater);
    renderer.compile(g.under[2], camera, ctx.scenes.shadow);
    renderer.compile(g.air[0], camera, ctx.scenes.above);
    renderer.compile(g.air[1], camera, ctx.scenes.above);
    renderer.setRenderTarget(prev);
    probe.dispose();
  }

  const order = new Int32Array(MAX);

  function write(set, f, slot) {
    const o = set.count++ * 4;
    let a = set.iPos.array;
    a[o] = f.x;
    a[o + 1] = f.y;
    a[o + 2] = f.z;
    a[o + 3] = f.size;
    a = set.iRot.array;
    a[o] = f.yaw;
    a[o + 1] = f.pitch;
    a[o + 2] = f.roll;
    a[o + 3] = f.bend;
    a = set.iAnim.array;
    a[o] = f.swimPhase % PHASE_WRAP;
    a[o + 1] = f.tailAmp;
    a[o + 2] = f.bendLag;
    a[o + 3] = f.stretch;
    a = set.iLook.array;
    a[o] = slot;
    a[o + 1] = f.finSpread;
    a[o + 2] = f.fade < 1 ? f.wet + 2 * Math.round((1 - f.fade) * 15) : f.wet; // (see koiMainVert)
    a[o + 3] = f.seed;
    a = set.iGene.array;
    const p = slot * 4;
    a[o] = slotPlan[p];
    a[o + 1] = slotPlan[p + 1];
    a[o + 2] = slotPlan[p + 2];
    a[o + 3] = slotPlan[p + 3];
  }

  function flush(set, list) {
    const n = set.count;
    if (n) for (const name of ATTRS) set[name].needsUpdate = true;
    for (const m of list) {
      m.geometry.instanceCount = n;
      m.visible = n > 0 || m.userData.cold === true;
    }
  }

  const api = {
    /** Level-of-detail bias: 1 = default, 2 = switch to the full mesh at half the size, 0 = mid mesh only. */
    detail: 1,

    /** Triangles per koi: colour passes (full / mid detail) and shadow pass. */
    triangles: {
      color: base.body.userData.triangles + base.fins.userData.triangles,
      colorMid: base.bodyMid.userData.triangles + base.finsMid.userData.triangles,
      shadow: base.shadow.userData.triangles,
    },

    update() {
      const fish = ctx.school.fish;
      const n = Math.min(fish.length, MAX);
      const view = ctx.view;
      const camH = view.camH || 10;
      const pxPerUnit = ((view.pw || 1280) / (view.w || 13.5)) * api.detail;
      frame++;

      // Deepest first, so translucent fins blend over whatever swims below them.
      // (Insertion sort: tiny, allocation-free, and the order barely changes between frames.)
      for (let i = 0; i < n; i++) {
        const y = fish[i].y;
        let j = i - 1;
        while (j >= 0 && fish[order[j]].y > y) {
          order[j + 1] = order[j];
          j--;
        }
        order[j + 1] = i;
      }

      lods[0].all.count = lods[0].near.count = lods[1].all.count = lods[1].near.count = 0;
      for (let i = 0; i < n; i++) {
        const f = fish[order[i]];
        const slot = slotFor(f.seed);
        slotUsed[slot] = frame;
        const px = (f.size * pxPerUnit * camH) / Math.max(camH - f.y, 1); // nearer the camera = larger
        if (px > LOD_UP) slotLod[slot] = 1;
        else if (px < LOD_DOWN) slotLod[slot] = 0;
        const lod = lods[slotLod[slot]];
        write(lod.all, f, slot);
        // Only koi that can actually reach above the water are drawn a second time, in the air
        // pass (which keeps just the fragments above y = 0). A level koi's back, dorsal fin and
        // tail stay within ~0.3 of its length of its centre line; tilting lifts its head or tail
        // by up to half its length more. Everything else would be drawn only to be discarded.
        const reach = f.size * (0.36 + 0.55 * Math.abs(Math.sin(f.pitch || 0)));
        if (f.y > -reach) write(lod.near, f, slot);
      }
      for (const lod of lods) {
        flush(lod.all, lod.under);
        flush(lod.near, lod.air); // nothing is submitted here while every koi is well under water
      }
    },

    dispose() {
      for (const m of meshes) m.parent && m.parent.remove(m);
      for (const g of geometries) g.dispose();
      for (const g of Object.values(base)) g.dispose();
      for (const m of Object.values(mat)) m.dispose();
      pattern.dispose();
      genes.dispose();
    },
  };
  return api;
}
