// Shared plumbing for the splash effects: the fx clock, a ring-buffer instance pool and the quad
// every particle is drawn with.
//
// Everything in src/fx/fx-*.js is GPU-animated: an effect writes a handful of floats per particle
// when it is born (origin, velocity, birth time, size, seed …) and the vertex shader does the rest.
// Nothing is allocated after start-up and nothing is touched per particle per frame.

import * as THREE from 'three';
import { CONFIG } from '../core/config.js';

/** Gravity for everything the splash throws into the air (world units / s²). */
export const GRAVITY = 16;

const sunXZ = new THREE.Vector2(CONFIG.sun.dir[0], CONFIG.sun.dir[2]).normalize();

/**
 * Uniforms shared (by reference) by all fx materials.
 *   uFxTime   seconds on the fx clock. The clock is re-based every few minutes so that
 *             `uFxTime - birth` keeps sub-millisecond float32 precision however long the pond runs.
 *   uFxView   x: device pixels per world unit at the water surface, y: 1 / view.w, z: 1 / view.h
 *   uFxRes    size of the render target in device pixels
 *   tFxUnder  the underwater colour buffer (what a droplet / crown refracts)
 *   uFxUnder  1 when tFxUnder is valid, 0 → shaders fall back to a flat turquoise
 *   uFxSunXZ  unit vector toward the sun projected on the water (screen: x → right, y → down)
 */
export const FXU = {
  uFxTime: { value: 0 },
  uFxView: { value: new THREE.Vector3(95, 1 / 13.5, 1 / 7.6) },
  uFxRes: { value: new THREE.Vector2(1280, 720) },
  tFxUnder: { value: null },
  uFxUnder: { value: 0 },
  uFxSunXZ: { value: sunXZ },
};

export const FX_GLSL = /* glsl */ `
uniform float uFxTime;
uniform vec3 uFxView;
uniform vec2 uFxRes;
uniform sampler2D tFxUnder;
uniform float uFxUnder;
uniform vec2 uFxSunXZ;
`;

/**
 * Fixed-size ring buffer of instances backed by one interleaved instanced buffer.
 * `alloc()` hands out the next slot (overwriting the oldest particle once the pool has wrapped);
 * `flush()` uploads only the slots written since the last flush.
 */
export class InstancePool {
  /**
   * @param {number} capacity     number of instances
   * @param {number} stride       floats per instance
   * @param {number} birthOffset  index of the birth-time float inside an instance (for re-basing)
   */
  constructor(capacity, stride, birthOffset) {
    this.capacity = capacity;
    this.stride = stride;
    this.birthOffset = birthOffset;
    this.data = new Float32Array(capacity * stride);
    // Dead by default: born long ago.
    for (let i = birthOffset; i < this.data.length; i += stride) this.data[i] = -1e6;
    this.buffer = new THREE.InstancedInterleavedBuffer(this.data, stride, 1);
    this.buffer.setUsage(THREE.DynamicDrawUsage);
    this.head = 0;
    this.aliveUntil = -1; // fx time after which every instance is dead
    this.dirtyStart = 0;
    this.dirtyCount = 0;
    this.rangeA = { start: 0, count: 0 };
    this.rangeB = { start: 0, count: 0 };
    // True from the moment an upload is requested until the renderer has actually performed it.
    // Several updates can run between two rendered frames (catch-up steps, a hidden mesh): a
    // partial upload must then be widened, never replaced.
    this.pending = false;
    this.buffer.onUpload(() => {
      this.pending = false;
      this.buffer.updateRanges.length = 0; // (three keeps stale ranges after the very first upload)
    });
  }

  attribute(itemSize, offset) {
    return new THREE.InterleavedBufferAttribute(this.buffer, itemSize, offset);
  }

  /** Reserve the next slot. Returns the index of its first float in `data`. */
  alloc() {
    const i = this.head;
    this.head = i + 1 === this.capacity ? 0 : i + 1;
    if (this.dirtyCount === 0) this.dirtyStart = i;
    if (this.dirtyCount < this.capacity) this.dirtyCount++;
    return i * this.stride;
  }

  /** Note that something stays alive until fx time `t`. */
  keepAlive(t) {
    if (t > this.aliveUntil) this.aliveUntil = t;
  }

  /** Upload what changed (call once per frame). */
  flush() {
    const n = this.dirtyCount;
    if (n === 0) return;
    this.dirtyCount = 0;
    const buf = this.buffer;
    const ranges = buf.updateRanges;
    if (this.pending || n >= this.capacity) {
      // The previous upload has not happened yet, or everything changed: send the whole buffer.
      ranges.length = 0;
    } else {
      const s = this.stride;
      const start = this.dirtyStart;
      const end = start + n;
      if (end <= this.capacity) {
        this.rangeA.start = start * s;
        this.rangeA.count = n * s;
        ranges.push(this.rangeA);
      } else {
        this.rangeA.start = start * s;
        this.rangeA.count = (this.capacity - start) * s;
        this.rangeB.start = 0;
        this.rangeB.count = (end - this.capacity) * s;
        ranges.push(this.rangeB, this.rangeA);
      }
    }
    this.pending = true;
    buf.needsUpdate = true;
  }

  /** Shift every stored birth time by -shift (the fx clock was re-based). */
  rebase(shift) {
    const d = this.data;
    for (let i = this.birthOffset; i < d.length; i += this.stride) {
      if (d[i] > -1e5) d[i] -= shift;
    }
    this.aliveUntil -= shift;
    this.dirtyCount = this.capacity;
  }
}

/**
 * Shader warm-up. A mesh registered here stays drawable (every instance is dead, so nothing
 * reaches the screen) until the renderer has really drawn it once. Its program is then compiled
 * and its textures uploaded in the very first frame, together with the rest of the pond, instead
 * of stalling the first splash.
 */
export function warmUp(mesh) {
  mesh.visible = true;
  mesh.userData.fxWarm = false;
  mesh.onAfterRender = function () {
    this.userData.fxWarm = true;
    delete this.onAfterRender; // back to the no-op on the prototype
  };
  return mesh;
}

/** Draw a pooled mesh only while something in its pool is alive (or it still has to warm up). */
export function showWhileAlive(mesh, pool, fxTime) {
  mesh.visible = fxTime < pool.aliveUntil || !mesh.userData.fxWarm;
}

/** A quad with corners at ±1 (xy), shared layout for all billboards / decals. */
export function makeQuadGeometry() {
  const g = new THREE.InstancedBufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], 3));
  g.setIndex([0, 2, 1, 0, 3, 2]);
  return g;
}

/** Blending that adds colour and leaves the destination alpha alone. */
export const ADDITIVE = {
  blending: THREE.CustomBlending,
  blendEquation: THREE.AddEquation,
  blendSrc: THREE.OneFactor,
  blendDst: THREE.OneFactor,
  blendSrcAlpha: THREE.ZeroFactor,
  blendDstAlpha: THREE.OneFactor,
};
