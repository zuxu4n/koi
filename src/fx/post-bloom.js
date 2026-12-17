// Bloom pyramid: scene → soft-knee prefilter at half resolution → dual-filter downsamples
// (1/4, 1/8, 1/16, 1/32) → progressive smooth upsamples that add each level back in.
//
// The result (half resolution, linear HDR, already exposed) is a sum of ever wider, ever fainter
// halos: tight enough to make a sun glint sparkle, wide enough to let a white koi glow.
// Half-float targets: the wide levels are extremely smooth gradients, exactly what would band in
// 8 bits. Everything is allocated in ensure() and reused; render() allocates nothing.
//
// Cost: nine small passes, ≈ 3.5 texture fetches per screen pixel in total (measured with a GPU
// timer at 1920×1080: 0.07 ms on a desktop Arc B580, i.e. well under a millisecond on integrated
// graphics).

import * as THREE from 'three';
import { GLSL, FullscreenPass } from '../core/shared.js';
import { prefilterFrag, downFrag, upFrag } from './post-shaders.js';

export const BLOOM_MAX_LEVELS = 5;
const MIN_SIDE = 6; // no level smaller than this (pixels)

function material(fragmentShader, uniforms, defines = {}) {
  return new THREE.ShaderMaterial({
    uniforms,
    defines,
    vertexShader: GLSL.fullscreenVert,
    fragmentShader,
    depthTest: false,
    depthWrite: false,
    blending: THREE.NoBlending,
  });
}

function makeTarget(w, h) {
  return new THREE.WebGLRenderTarget(w, h, {
    type: THREE.HalfFloatType,
    format: THREE.RGBAFormat,
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
    wrapS: THREE.ClampToEdgeWrapping,
    wrapT: THREE.ClampToEdgeWrapping,
    generateMipmaps: false,
    depthBuffer: false,
    stencilBuffer: false,
  });
}

export class Bloom {
  constructor(renderer) {
    this.renderer = renderer;
    this.width = 0;
    this.height = 0;
    this.wanted = 0;
    this.down = []; // down[0] = half res (prefiltered), down[i] = half of down[i - 1]
    this.up = []; // up[i] has the size of down[i]; i = 0 … levels - 2
    this.weights = new Float32Array(BLOOM_MAX_LEVELS);
    this.outputScale = 1;

    this.prefilter = new FullscreenPass(
      material(prefilterFrag, {
        tScene: { value: null },
        uTexel: { value: new THREE.Vector2() },
        uExposure: { value: 0.5 },
        uKnee: { value: new THREE.Vector4() },
        uLimit: { value: new THREE.Vector2() },
      }),
    );
    this.downPass = new FullscreenPass(material(downFrag, { tSrc: { value: null }, uTexel: { value: new THREE.Vector2() } }));
    const upUniforms = () => ({
      tLow: { value: null },
      tHigh: { value: null },
      uTexel: { value: new THREE.Vector2() },
      uMix: { value: new THREE.Vector2(1, 1) },
    });
    this.upTent = new FullscreenPass(material(upFrag, upUniforms(), { TENT9: 1 }));
    this.upFast = new FullscreenPass(material(upFrag, upUniforms()));
  }

  get allocated() {
    return this.down.length > 0;
  }

  get levels() {
    return this.down.length;
  }

  /** (Re)allocate the pyramid for a scene of width × height. No-op when nothing changed. */
  ensure(width, height, maxLevels = BLOOM_MAX_LEVELS) {
    if (this.width === width && this.height === height && this.wanted === maxLevels && this.down.length) return;
    this.release();
    this.width = width;
    this.height = height;
    this.wanted = maxLevels;
    let w = width;
    let h = height;
    for (let i = 0; i < maxLevels; i++) {
      w = Math.max(1, Math.round(w / 2));
      h = Math.max(1, Math.round(h / 2));
      if (i > 0 && Math.min(w, h) < MIN_SIDE) break;
      this.down.push(makeTarget(w, h));
    }
    for (let i = 0; i < this.down.length - 1; i++) this.up.push(makeTarget(this.down[i].width, this.down[i].height));
  }

  /** Free the render targets (bloom switched off). */
  release() {
    for (const t of this.down) t.dispose();
    for (const t of this.up) t.dispose();
    this.down.length = 0;
    this.up.length = 0;
    this.width = this.height = 0;
  }

  /**
   * Build the bloom texture for `scene` (a render target, linear HDR).
   * p: { exposure, threshold, knee, limit, whiteness, spread[] } – see post.js.
   * Returns the half-resolution bloom texture, in exposed units.
   */
  render(scene, p) {
    const renderer = this.renderer;
    const n = this.down.length;

    // Normalised level weights: tight halo first, widest last.
    let sum = 0;
    for (let i = 0; i < n; i++) sum += this.weights[i] = Math.max(0, p.spread[i] ?? 0);
    const norm = sum > 0 ? 1 / sum : 0;

    const pre = this.prefilter.material.uniforms;
    const knee = Math.max(1e-4, p.knee);
    pre.tScene.value = scene.texture;
    pre.uTexel.value.set(1 / scene.width, 1 / scene.height);
    pre.uExposure.value = p.exposure;
    pre.uKnee.value.set(p.threshold, p.threshold - knee, 2 * knee, 0.25 / knee);
    pre.uLimit.value.set(p.limit, p.whiteness);
    this.prefilter.render(renderer, this.down[0]);

    const du = this.downPass.material.uniforms;
    for (let i = 1; i < n; i++) {
      const src = this.down[i - 1];
      du.tSrc.value = src.texture;
      du.uTexel.value.set(1 / src.width, 1 / src.height);
      this.downPass.render(renderer, this.down[i]);
    }

    let low = this.down[n - 1];
    let lowWeight = this.weights[n - 1] * norm;
    for (let i = n - 2; i >= 0; i--) {
      // The wide tent on the small levels (a handful of pixels), the 4-tap spline on the big ones.
      const pass = i >= 1 ? this.upTent : this.upFast;
      const u = pass.material.uniforms;
      u.tLow.value = low.texture;
      u.tHigh.value = this.down[i].texture;
      u.uTexel.value.set(1 / low.width, 1 / low.height);
      u.uMix.value.set(this.weights[i] * norm, lowWeight);
      pass.render(renderer, this.up[i]);
      low = this.up[i];
      lowWeight = 1;
    }
    this.outputScale = n === 1 ? lowWeight : 1;
    return low.texture;
  }

  dispose() {
    this.release();
    this.prefilter.dispose();
    this.downPass.dispose();
    this.upTent.dispose();
    this.upFast.dispose();
  }
}
