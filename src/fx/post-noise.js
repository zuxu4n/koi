// Blue-noise tile for the final dither.
//
// White noise dithering trades banding for visible grain; blue noise pushes the same error into
// the highest spatial frequencies, where the eye (and every display) hides it. The tile is built
// once at start-up by the classic "high-pass, then re-rank" iteration: take white noise, subtract
// a blurred copy (which removes low frequencies), then replace every value by its rank so the
// histogram is exactly uniform again; a few rounds converge to a clean blue spectrum.
//
// Cost: a few milliseconds, once. No randomness is taken from ctx.rng (that would shift the
// random streams of the modules created after this one).

import * as THREE from 'three';
import { mulberry32 } from '../core/rng.js';

function blurWrapped(src, dst, tmp, size, kernel) {
  const r = (kernel.length - 1) >> 1;
  const mask = size - 1;
  for (let y = 0; y < size; y++) {
    const row = y * size;
    for (let x = 0; x < size; x++) {
      let s = 0;
      for (let k = -r; k <= r; k++) s += src[row + ((x + k) & mask)] * kernel[k + r];
      tmp[row + x] = s;
    }
  }
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let s = 0;
      for (let k = -r; k <= r; k++) s += tmp[((y + k) & mask) * size + x] * kernel[k + r];
      dst[y * size + x] = s;
    }
  }
}

/** One channel of blue noise, values uniformly distributed in [0, 1). `size` must be a power of two. */
export function blueNoiseChannel(size, random, iterations = 7, sigma = 1.6) {
  const n = size * size;
  const v = new Float32Array(n);
  const low = new Float32Array(n);
  const tmp = new Float32Array(n);
  const sorted = new Float32Array(n);
  for (let i = 0; i < n; i++) v[i] = random();

  const radius = Math.ceil(sigma * 2.5);
  const kernel = new Float32Array(radius * 2 + 1);
  let sum = 0;
  for (let k = -radius; k <= radius; k++) sum += kernel[k + radius] = Math.exp((-k * k) / (2 * sigma * sigma));
  for (let k = 0; k < kernel.length; k++) kernel[k] /= sum;

  for (let it = 0; it < iterations; it++) {
    blurWrapped(v, low, tmp, size, kernel);
    // High-pass, plus a whisper of fresh white noise to break ties and keep the iteration from locking up.
    for (let i = 0; i < n; i++) v[i] = v[i] - low[i] + (random() - 0.5) * 1e-4;
    // Re-rank: each value becomes its position in the sorted order → uniform histogram.
    sorted.set(v);
    sorted.sort();
    for (let i = 0; i < n; i++) {
      const x = v[i];
      let lo = 0;
      let hi = n - 1;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (sorted[mid] < x) lo = mid + 1;
        else hi = mid;
      }
      v[i] = (lo + 0.5) / n;
    }
  }
  return v;
}

/**
 * RGBA8 blue-noise tile, nearest-filtered, for texelFetch. `size` must be a power of two.
 * R is the generated channel; G and B are the same tile shifted / transposed by large odd
 * offsets, which decorrelates the three colour channels at a third of the start-up cost.
 */
export function makeBlueNoiseTexture(size = 64, seed = 0x51ed270b) {
  const v = blueNoiseChannel(size, mulberry32(seed));
  const n = size * size;
  const mask = size - 1;
  const data = new Uint8Array(n * 4);
  const byte = (x, y) => Math.min(255, Math.floor(v[(y & mask) * size + (x & mask)] * 256));
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = (y * size + x) * 4;
      data[i] = byte(x, y);
      data[i + 1] = byte(x + 29, y + 47);
      data[i + 2] = byte(y + 11, x + 37);
      data[i + 3] = 255;
    }
  }
  const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat, THREE.UnsignedByteType);
  tex.minFilter = tex.magFilter = THREE.NearestFilter;
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.generateMipmaps = false;
  tex.colorSpace = THREE.NoColorSpace;
  tex.needsUpdate = true;
  return tex;
}
