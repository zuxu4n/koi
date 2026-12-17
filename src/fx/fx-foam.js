// White water on the surface: the impact flash ring, the churned patch where the cavity closes
// and the foam / micro-bubbles that linger and drift outward – plus the little rings of blups and
// droplet plops.
//
// One instanced quad per event, lying on the water. The foam is not a sprite: a tiling "bubble
// raft" texture (built once on the CPU: non-overlapping bubbles with rims and catch-lights, a
// random id per bubble and a breakup noise) is revealed and eroded procedurally, so every bubble
// pops on its own time, clumps outlive thin areas, and the whole patch spreads, rides the ripples
// and takes the sun and the shadows like the water around it.

import * as THREE from 'three';
import { GLSL, pondUniforms } from '../core/shared.js';
import { FXU, FX_GLSL, InstancePool, makeQuadGeometry, showWhileAlive, warmUp } from './fx-core.js';

const STRIDE = 8; // x, z, birth, life | radius, intensity, seed, kind

/** Kinds of surface decal. */
export const DECAL_SPLASH = 0; // full splash: flash ring + churn + foam
export const DECAL_RING = 1; // thin expanding ring with a few bubbles (blup, plop)

/**
 * Tiling RGBA texture. r: bubble luminance (rim + catch-light), g: per-bubble random id,
 * b: smooth breakup noise, a: bubble coverage.
 */
export function makeFoamTexture(rng, size, cells) {
  const count = cells * cells;
  const px = new Float32Array(count);
  const py = new Float32Array(count);
  const id = new Float32Array(count);
  const rad = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    px[i] = (i % cells) + 0.5 + (rng.float() - 0.5) * 0.92;
    py[i] = Math.floor(i / cells) + 0.5 + (rng.float() - 0.5) * 0.92;
    id[i] = rng.float();
  }
  const wrap = (v) => ((v % cells) + cells) % cells;
  // Bubble radius: half the distance to the nearest neighbour, so bubbles never overlap.
  for (let i = 0; i < count; i++) {
    const cx = i % cells;
    const cy = Math.floor(i / cells);
    let best = 1e9;
    for (let oy = -2; oy <= 2; oy++) {
      for (let ox = -2; ox <= 2; ox++) {
        if (!ox && !oy) continue;
        const j = wrap(cy + oy) * cells + wrap(cx + ox);
        const dx = px[j] + (cx + ox - wrap(cx + ox)) - px[i];
        const dy = py[j] + (cy + oy - wrap(cy + oy)) - py[i];
        const d = dx * dx + dy * dy;
        if (d < best) best = d;
      }
    }
    rad[i] = 0.5 * Math.sqrt(best) * (0.9 + 0.09 * rng.float());
  }

  // Periodic value-noise lattices for the breakup channel.
  const P1 = 5;
  const P2 = 11;
  const l1 = new Float32Array(P1 * P1);
  const l2 = new Float32Array(P2 * P2);
  for (let i = 0; i < l1.length; i++) l1[i] = rng.float();
  for (let i = 0; i < l2.length; i++) l2[i] = rng.float();
  const lattice = (tab, P, x, y) => {
    const xi = Math.floor(x);
    const yi = Math.floor(y);
    let fx = x - xi;
    let fy = y - yi;
    fx = fx * fx * (3 - 2 * fx);
    fy = fy * fy * (3 - 2 * fy);
    const x0 = ((xi % P) + P) % P;
    const y0 = ((yi % P) + P) % P;
    const x1 = (x0 + 1) % P;
    const y1 = (y0 + 1) % P;
    const a = tab[y0 * P + x0] + (tab[y0 * P + x1] - tab[y0 * P + x0]) * fx;
    const b = tab[y1 * P + x0] + (tab[y1 * P + x1] - tab[y1 * P + x0]) * fx;
    return a + (b - a) * fy;
  };

  const data = new Uint8Array(size * size * 4);
  const sstep = (a, b, x) => {
    const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
    return t * t * (3 - 2 * t);
  };
  for (let y = 0; y < size; y++) {
    const v = ((y + 0.5) / size) * cells;
    const cy = Math.floor(v);
    for (let x = 0; x < size; x++) {
      const u = ((x + 0.5) / size) * cells;
      const cx = Math.floor(u);
      let best = 1e9;
      let bi = 0;
      let bdx = 0;
      let bdy = 0;
      for (let oy = -1; oy <= 1; oy++) {
        for (let ox = -1; ox <= 1; ox++) {
          const wx = wrap(cx + ox);
          const wy = wrap(cy + oy);
          const j = wy * cells + wx;
          const dx = u - (px[j] + (cx + ox - wx));
          const dy = v - (py[j] + (cy + oy - wy));
          const d = dx * dx + dy * dy;
          if (d < best) {
            best = d;
            bi = j;
            bdx = dx;
            bdy = dy;
          }
        }
      }
      const R = rad[bi];
      const d = Math.sqrt(best) / R; // 0 centre … 1 rim
      const cover = 1 - sstep(0.9, 1.0, d);
      const rim = sstep(0.42, 0.9, d);
      // catch-light toward the sun (upper-left of the screen: -x, -z)
      const hx = bdx / R + 0.36;
      const hy = bdy / R + 0.3;
      const hl = 1 - sstep(0.1, 0.3, Math.sqrt(hx * hx + hy * hy));
      // small glow on the far side, like light pooling inside the bubble
      const gx = bdx / R - 0.3;
      const gy = bdy / R - 0.26;
      const glow = (1 - sstep(0.15, 0.6, Math.sqrt(gx * gx + gy * gy))) * 0.3;
      const lum = Math.min(1, 0.2 + 0.8 * rim * rim + hl + glow);
      const n = 0.62 * lattice(l1, P1, (u / cells) * P1, (v / cells) * P1) + 0.38 * lattice(l2, P2, (u / cells) * P2, (v / cells) * P2);
      const o = (y * size + x) * 4;
      data[o] = Math.round(lum * cover * 255);
      data[o + 1] = Math.round(id[bi] * 255);
      data[o + 2] = Math.round(n * 255);
      data[o + 3] = Math.round(cover * 255);
    }
  }
  const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat, THREE.UnsignedByteType);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = true;
  tex.needsUpdate = true;
  return tex;
}

const vert = /* glsl */ `
${GLSL.pond}
${FX_GLSL}
attribute vec4 aPosT;     // x, z, birth, life
attribute vec4 aParam;    // radius, intensity, seed, kind
varying vec2 vD;          // world offset from the centre
varying vec2 vXZ;
varying vec4 vP;          // age, life, radius, kind
varying vec2 vS;          // seed, intensity
void main() {
  float age = uFxTime - aPosT.z;
  if (age < 0.0 || age >= aPosT.w) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }
  float ext = aParam.x * (aParam.w < 0.5 ? 2.45 : 1.25);
  vD = position.xy * ext;
  vXZ = aPosT.xy + vD;
  vP = vec4(age, aPosT.w, aParam.x, aParam.w);
  vS = aParam.zy;
  gl_Position = projectionMatrix * viewMatrix * vec4(vXZ.x, 0.0, vXZ.y, 1.0);
}
`;

const frag = /* glsl */ `
${GLSL.pond}
${FX_GLSL}
uniform sampler2D tFoam;
uniform float uFoamScale;
varying vec2 vD;
varying vec2 vXZ;
varying vec4 vP;
varying vec2 vS;

void main() {
  float t = vP.x;
  float life = vP.y;
  float R = vP.z;
  float seed = vS.x;
  float gain = vS.y;
  float rr = length(vD) / R;
  float k = 1.0 - t / life;                       // 1 → 0 over the life
  bool isSplash = vP.w < 0.5;

  // Texture gradients are taken once, up front – before anything is discarded or branched on –
  // so that every lookup below is legal.
  vec2 gx = dFdx(vD) * uFoamScale;
  vec2 gy = dFdy(vD) * uFoamScale;

  // Cheap radial masks first: most of a decal's quad is empty most of the time, and those
  // fragments should cost next to nothing.
  float spread = 1.0 + 0.42 * (1.0 - exp(-t * 1.5));          // foam drifts outward
  float inv = 1.0 / spread;
  float rs = rr * inv;
  float band;                                     // envelope of the expanding ring
  if (isSplash) {
    float x = (rr - 0.72 - 1.15 * (1.0 - exp(-t * 5.0))) / (0.15 + 0.6 * t);
    band = exp(-x * x) * (1.0 - smoothstep(0.08, 0.48, t));
    if (band < 0.004 && rs > 1.38) discard;
  } else {
    float x = (rr - 0.28 - 0.72 * (1.0 - exp(-t / life * 3.2))) / (0.07 + 0.1 * t / life);
    band = exp(-x * x) * k * k;
    if (band < 0.004 && rr > 0.75) discard;
  }

  vec4 surf = pondSurface(vXZ);
  vec2 base = (vD + surf.yz * 0.1) * uFoamScale;  // the pattern rides the ripples
  vec2 so = vec2(seed * 7.31, seed * 3.17);
  float alpha = 0.0;
  float white = 0.0;                              // 0: milky aerated water, 1: bright foam

  if (isSplash) {
    // ---- full splash ------------------------------------------------------------------------
    vec4 f1 = textureGrad(tFoam, base * inv + so, gx * inv, gy * inv);
    float inv2 = inv * 2.37;
    vec4 f2 = textureGrad(tFoam, base * inv2 + so + vec2(0.31, 0.67), gx * inv2, gy * inv2);
    float age = t / life;

    // Flash: the sheet of white water thrown out by the impact. A soft band that follows the
    // root of the crown and is torn into radial streaks as it thins.
    float ang = atan(vD.y, vD.x);
    float streak = textureLod(tFoam, vec2(ang * 0.9549297 + seed, rr * 0.13 - t * 0.3 + seed * 5.0), 1.0).b;
    float torn = smoothstep(-0.12, 0.3, streak + f1.b * 0.5 - 0.42 - t * 1.7);
    float flash = band * torn;

    // The patch of aerated water: only the rim of the crater at first, the whole disc once the
    // cavity has closed.
    float closed = smoothstep(0.16, 0.36, t);
    float disc = (1.0 - smoothstep(0.8, 1.38, rs)) * mix(smoothstep(0.5, 0.95, rs), 1.0, closed);
    float born = smoothstep(0.02, 0.16, t);

    // Foam breaks into rafts: a noise threshold that climbs as the foam ages, later in the ring
    // where the crown came down.
    float rb = (rs - 0.95) / 0.38;
    float ringBias = exp(-rb * rb);
    float th = mix(0.2, 0.92, pow(max(age, 0.0), 0.75)) - 0.2 * ringBias;
    float raft = smoothstep(th, th + 0.2, f1.b * 0.8 + f2.b * 0.2 + 0.1) * disc * born;
    // …and every bubble in a raft pops on its own time.
    float dens = raft * (1.0 - 0.45 * age);
    float b1 = f1.a * smoothstep(0.0, 0.14, dens - f1.g * 0.7);
    float b2 = f2.a * smoothstep(0.0, 0.14, dens - f2.g * 0.55);
    float bubbles = max(b1 * (0.15 + 0.85 * f1.r * sqrt(f1.r)), b2 * (0.34 + 0.66 * f2.r) * 0.9);

    // Milky micro-bubbles under the foam: cloudy, thickest in the middle and where the crown
    // fell, and the first thing to fade.
    float cloud = smoothstep(0.22, 0.75, f1.b * 0.7 + f2.b * 0.3 + 0.12 * ringBias);
    float haze = disc * born * (1.0 - smoothstep(0.25, 1.15, t)) * (0.25 + 0.75 * cloud) * (0.55 + 0.45 * max(ringBias, 1.0 - smoothstep(0.0, 0.7, rs)));

    alpha = max(max(flash * 0.9, bubbles * 0.95), haze * 0.46) * gain;
    white = clamp(max(flash, bubbles) / max(alpha, 1e-3), 0.0, 1.0);
  } else {
    // ---- ring: blup / plop -------------------------------------------------------------------
    vec4 f1 = textureGrad(tFoam, base * 2.1 + so, gx * 2.1, gy * 2.1);
    float inside = 1.0 - smoothstep(0.2, 0.75, rr);
    float b1 = f1.a * smoothstep(f1.g, f1.g + 0.12, inside * k * 1.1) * (0.3 + 0.7 * f1.r);
    alpha = max(band * 0.62, b1 * 0.9) * gain;
    white = 1.0;
  }
  if (alpha < 0.004) discard;

  // ---- lighting: like the water around it ------------------------------------------------------
  float lit = pondShadow(vec3(vXZ.x, 0.0, vXZ.y));
  float relief = clamp(dot(surf.yz, -uFxSunXZ) * 1.1, -0.3, 0.35);
  vec3 light = uSunColor * (0.78 + relief) * lit + uSkyColor * 0.62;
  vec3 col = mix(vec3(0.62, 0.95, 0.97), vec3(0.97, 0.99, 1.0), white) * light;
  gl_FragColor = vec4(col, clamp(alpha, 0.0, 1.0));
}
`;

export function createFoam(ctx, rng, capacity = 128) {
  const pool = new InstancePool(capacity, STRIDE, 2);
  const geometry = makeQuadGeometry();
  geometry.setAttribute('aPosT', pool.attribute(4, 0));
  geometry.setAttribute('aParam', pool.attribute(4, 4));

  const texture = makeFoamTexture(rng, ctx.quality.tier === 'low' ? 256 : 512, 24);
  const material = new THREE.ShaderMaterial({
    uniforms: pondUniforms({
      ...FXU,
      tFoam: { value: texture },
      uFoamScale: { value: 0.72 },
    }),
    vertexShader: vert,
    fragmentShader: frag,
    transparent: true,
    depthTest: true,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
  const mesh = new THREE.Mesh(geometry, material);
  mesh.frustumCulled = false;
  mesh.renderOrder = 2;
  warmUp(mesh);
  ctx.scenes.above.add(mesh);

  const d = pool.data;
  return {
    pool,
    mesh,
    texture,
    /** Lay a decal on the water. `radius` is the crater / ring radius in world units. */
    spawn(x, z, birth, life, radius, intensity, seed, kind) {
      const o = pool.alloc();
      d[o] = x;
      d[o + 1] = z;
      d[o + 2] = birth;
      d[o + 3] = life;
      d[o + 4] = radius;
      d[o + 5] = intensity;
      d[o + 6] = seed;
      d[o + 7] = kind;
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
      texture.dispose();
    },
  };
}
