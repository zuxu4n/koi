// GPU ripple simulation.
//
// A height-field wave equation is integrated on a ping-pong pair of half-float textures that
// cover the pond and, so that waves leave its frame as if there were none, the page around it up
// to a little past the edges of the window (view.grid). Every frame the pond's own part of it
// (view.domain) is combined with a field of gentle, always moving breeze wavelets and
// differentiated into  U.tSurface  (height, dH/dx, dH/dz, ripple-only height), which is what the
// caustics, the refraction composite and floating things read. What has left the frame is drawn
// by water/beyond.js.
//
// Public API (ctx.water):
//   drop(x, z, radius, amount)                 instant dent (negative amount) or bump, world units
//   stroke(ax, az, bx, bz, radius, amount)     dent along a segment (finger drags)
//   wake(ax, az, bx, bz, radius, amount)       same, but low priority (fish wakes): only uses the
//                                              stroke slots that touches left free, never queues up
//   emit({ x, z, radius, duration, rate })     piston: rate(t seconds) -> height per second
//   splash({ x, z, power, kind, size })        canned responses (also driven by 'splash' events)
//
// Water can only be stirred inside the frame: all there is beyond it are waves from the pond.

import * as THREE from 'three';
import { CONFIG } from '../core/config.js';
import { U, GLSL, FullscreenPass, dummyCamera } from '../core/shared.js';

const MAX_DROPS = 16;
const MAX_STROKES = 10;
const SUBSTEP = 1 / 120;
const MAX_SUBSTEPS = 4;

/** Fixed-size FIFO of float records (no garbage while the pond runs). When full, the oldest goes. */
class Ring {
  constructor(stride, capacity) {
    this.stride = stride;
    this.capacity = capacity;
    this.data = new Float32Array(stride * capacity);
    this.head = 0;
    this.count = 0;
  }

  push(a, b, c, d, e = 0, f = 0) {
    if (!(Number.isFinite(a + b + c + d + e + f))) return; // never let a NaN into the simulation
    if (this.count === this.capacity) this.shift();
    const D = this.data;
    const i = ((this.head + this.count) % this.capacity) * this.stride;
    D[i] = a;
    D[i + 1] = b;
    D[i + 2] = c;
    D[i + 3] = d;
    if (this.stride > 4) {
      D[i + 4] = e;
      D[i + 5] = f;
    }
    this.count++;
  }

  /** Numbers queued, as if this were the flat array it replaced (input.js reads strokes.length). */
  get length() {
    return this.count * this.stride;
  }

  /** Offset of the oldest record in .data (check .count first). */
  get front() {
    return this.head * this.stride;
  }

  shift() {
    this.head = (this.head + 1) % this.capacity;
    this.count--;
  }
}

const simFrag = /* glsl */ `
uniform sampler2D tPrev;
uniform vec2 uTexel;
uniform vec4 uRect;          // xy: min corner of the grid in the world, zw: its size
uniform vec2 uSoak;          // width of the border that soaks waves up, as a share of the grid
uniform vec4 uTough;         // outside the frame: xy: where it ends, z: 1 / way to full effect, w: viscosity
uniform float uC2;           // (c dt / dx)^2
uniform float uDamp;
uniform int uDropCount;
uniform int uStrokeCount;
uniform vec4 uDrops[${MAX_DROPS}];        // x, z, 1 / radius, amount
uniform vec4 uStrokeAB[${MAX_STROKES}];   // ax, az, bx, bz
uniform vec2 uStrokeP[${MAX_STROKES}];    // 1 / radius, amount
varying vec2 vUv;

// Zero-net-volume dent: a dip surrounded by a raised rim, like water pushed aside.
float dent(float q2) { return (1.0 - q2) * exp(-q2); }

void main() {
  vec2 c = texture2D(tPrev, vUv).rg;
  float h = c.r;
  float v = c.g;

  vec2 dx = vec2(uTexel.x, 0.0), dy = vec2(0.0, uTexel.y);
  vec2 hl = texture2D(tPrev, vUv - dx).rg;
  vec2 hr = texture2D(tPrev, vUv + dx).rg;
  vec2 hd = texture2D(tPrev, vUv - dy).rg;
  vec2 hu = texture2D(tPrev, vUv + dy).rg;
  vec2 hld = texture2D(tPrev, vUv - dx - dy).rg;
  vec2 hrd = texture2D(tPrev, vUv + dx - dy).rg;
  vec2 hlu = texture2D(tPrev, vUv - dx + dy).rg;
  vec2 hru = texture2D(tPrev, vUv + dx + dy).rg;

  // 9-point isotropic Laplacian -> round rings instead of diamonds.
  vec2 lap = (4.0 * (hl + hr + hd + hu) + (hld + hrd + hlu + hru) - 20.0 * c) / 6.0;

  vec2 P = uRect.xy + vUv * uRect.zw;

  // Beyond the frame the water is a little tougher (viscosity: it stops the finest ripples first),
  // so a ring gets cleaner the further out it runs.
  float tough = uTough.w * smoothstep(0.0, 1.0, length(max(abs(P) - uTough.xy, 0.0)) * uTough.z);

  v += uC2 * lap.r + tough * lap.g;
  v *= uDamp;
  h += v;
  h *= 0.9994;   // slow return to rest so nothing drifts

  for (int i = 0; i < ${MAX_DROPS}; i++) {
    if (i >= uDropCount) break;
    vec4 d = uDrops[i];
    vec2 q = (P - d.xy) * d.z;
    float q2 = dot(q, q);
    if (q2 < 16.0) h += d.w * dent(q2);
  }

  for (int i = 0; i < ${MAX_STROKES}; i++) {
    if (i >= uStrokeCount) break;
    vec2 a = uStrokeAB[i].xy, b = uStrokeAB[i].zw;
    vec2 ab = b - a;
    float t = clamp(dot(P - a, ab) / max(dot(ab, ab), 1e-6), 0.0, 1.0);
    vec2 q = (P - (a + ab * t)) * uStrokeP[i].x;
    float q2 = dot(q, q);
    if (q2 < 16.0) h += uStrokeP[i].y * dent(q2);
  }

  // Soak up waves near the border so they do not bounce back from the invisible wall. (The grip
  // sets in gently, as a square: of a press or a small koi's ring less than a hundredth comes back,
  // of the biggest one's a few hundredths, too long and shallow to be seen.)
  vec2 e = clamp(1.0 - min(vUv, 1.0 - vUv) / uSoak, 0.0, 1.0);
  float grip = max(e.x, e.y);
  grip *= grip;
  v *= 1.0 - 0.1 * grip;
  h *= 1.0 - 0.04 * grip;

  gl_FragColor = vec4(clamp(h, -2.0, 2.0), clamp(v, -1.0, 1.0), 0.0, 1.0);
}
`;

// Ambient breeze wavelets: three drifting, morphing octaves of simplex noise.
// The drift offsets (xy) and morph times (z) arrive pre-wrapped from the CPU, so the pattern
// never loses precision however long the pond stays open.
const combineFrag = /* glsl */ `
uniform sampler2D tSim;
uniform ivec2 uPad;      // where the pond's own water starts in the simulation, in cells
uniform vec4 uRect;      // …and in the world: xy: min corner, zw: size
uniform float uAmbientAmp;
uniform vec3 uAmbFreq;
uniform vec3 uAmbWeight;
uniform vec3 uAmbOff[3];
uniform vec4 uGust;      // base, swing, spatial frequency, floor
uniform vec3 uGustOff;
varying vec2 vUv;
${GLSL.noise}
void main() {
  vec4 s = texelFetch(tSim, ivec2(gl_FragCoord.xy) + uPad, 0);
  vec2 p = uRect.xy + vUv * uRect.zw;
  // The breeze comes in patches: a slow, very wide noise swells and calms the two finer wavelet
  // octaves, so the light on the floor is a crisp net here and soft pools there, and drifts
  // between the two - instead of the same even paving everywhere, all the time.
  float gust = clamp(uGust.x + uGust.y * snoise(vec3(p * uGust.z + uGustOff.xy, uGustOff.z)), uGust.w, 1.45);
  float a = 0.0;
  a += uAmbWeight.x * snoise(vec3(p * uAmbFreq.x + uAmbOff[0].xy, uAmbOff[0].z));
  a += uAmbWeight.y * gust * snoise(vec3(p * uAmbFreq.y + uAmbOff[1].xy, uAmbOff[1].z));
  a += uAmbWeight.z * gust * snoise(vec3(p * uAmbFreq.z + uAmbOff[2].xy, uAmbOff[2].z));
  gl_FragColor = vec4(s.r + a * uAmbientAmp, s.r, s.g, 1.0);
}
`;

// snoise() repeats exactly every 867 units along each axis (3 × its 289 lattice period), so
// offsets can wrap there without a seam.
const NOISE_PERIOD = 867;
const AMB_DRIFT = [
  [0.05, -0.032, 0.11, 0],
  [-0.07, 0.054, 0.17, 17],
  [0.095, 0.081, 0.26, -31],
];
const GUST_DRIFT = [0.016, -0.011, 0.034, 53]; // the patches of breeze wander far more slowly

const gradFrag = /* glsl */ `
uniform sampler2D tHeight;
uniform vec2 uTexel;
uniform vec2 uInvCell;   // 1 / (2 * world size of a texel)
varying vec2 vUv;
void main() {
  vec4 c = texture2D(tHeight, vUv);
  float l = texture2D(tHeight, vUv - vec2(uTexel.x, 0.0)).r;
  float r = texture2D(tHeight, vUv + vec2(uTexel.x, 0.0)).r;
  float d = texture2D(tHeight, vUv - vec2(0.0, uTexel.y)).r;
  float u = texture2D(tHeight, vUv + vec2(0.0, uTexel.y)).r;
  gl_FragColor = vec4(c.r, (r - l) * uInvCell.x, (u - d) * uInvCell.y, c.g);
}
`;

// Carries the water over to a new grid (another resolution, another stretch of pond): every new
// cell takes what the old grid held at the same place in the world, calm water where it held
// nothing. So a window being resized or a change of quality never wipes the ripples away.
const carryFrag = /* glsl */ `
uniform highp sampler2D tOld;
uniform vec2 uOldSize;
uniform vec4 uOldRect;   // x0, z0, width, height of the old grid in the world
uniform vec4 uNewRect;
varying vec2 vUv;
void main() {
  vec2 q = (uNewRect.xy + vUv * uNewRect.zw - uOldRect.xy) / uOldRect.zw;
  vec2 inside = step(vec2(0.0), q) * step(q, vec2(1.0));
  vec2 t = q * uOldSize - 0.5;
  vec2 i = floor(t);
  vec2 f = t - i;
  ivec2 hi = ivec2(uOldSize) - 1;
  ivec2 a = clamp(ivec2(i), ivec2(0), hi);
  ivec2 b = clamp(ivec2(i) + 1, ivec2(0), hi);
  vec4 s = mix(
    mix(texelFetch(tOld, a, 0), texelFetch(tOld, ivec2(b.x, a.y), 0), f.x),
    mix(texelFetch(tOld, ivec2(a.x, b.y), 0), texelFetch(tOld, b, 0), f.x),
    f.y);
  gl_FragColor = s * (inside.x * inside.y);
}
`;

function makeTarget(w, h, filter, format = THREE.RGBAFormat) {
  return new THREE.WebGLRenderTarget(w, h, {
    type: THREE.HalfFloatType,
    format,
    minFilter: filter,
    magFilter: filter,
    wrapS: THREE.ClampToEdgeWrapping,
    wrapT: THREE.ClampToEdgeWrapping,
    depthBuffer: false,
    stencilBuffer: false,
    generateMipmaps: false,
  });
}

export class Ripples {
  constructor(ctx) {
    this.ctx = ctx;
    this.acc = 0;
    this.drops = new Ring(4, 256); // x, z, radius, amount
    this.strokes = new Ring(6, 256); // ax, az, bx, bz, radius, amount
    this.wakes = new Ring(6, 24); // same layout; low priority
    this.emitters = [];
    this.targets = null;
    this.span = [0, 1];

    const dropUniform = Array.from({ length: MAX_DROPS }, () => new THREE.Vector4());
    const strokeAB = Array.from({ length: MAX_STROKES }, () => new THREE.Vector4());
    const strokeP = Array.from({ length: MAX_STROKES }, () => new THREE.Vector2());

    this.simPass = new FullscreenPass(
      new THREE.ShaderMaterial({
        uniforms: {
          tPrev: { value: null },
          uTexel: { value: new THREE.Vector2() },
          uRect: { value: new THREE.Vector4() },
          uSoak: { value: new THREE.Vector2(0.06, 0.06) },
          uTough: { value: new THREE.Vector4() },
          uC2: { value: 0.16 },
          uDamp: { value: CONFIG.water.damping },
          uDropCount: { value: 0 },
          uStrokeCount: { value: 0 },
          uDrops: { value: dropUniform },
          uStrokeAB: { value: strokeAB },
          uStrokeP: { value: strokeP },
        },
        vertexShader: GLSL.fullscreenVert,
        fragmentShader: simFrag,
        depthTest: false,
        depthWrite: false,
      }),
    );

    this.combinePass = new FullscreenPass(
      new THREE.ShaderMaterial({
        uniforms: {
          tSim: { value: null },
          uPad: { value: new THREE.Vector2() },
          uRect: { value: new THREE.Vector4() },
          uAmbientAmp: { value: CONFIG.water.ambientAmp },
          uAmbFreq: { value: new THREE.Vector3(...CONFIG.water.ambientFreq) },
          uAmbWeight: { value: new THREE.Vector3(...CONFIG.water.ambientWeight) },
          uAmbOff: { value: [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()] },
          uGust: { value: new THREE.Vector4(...CONFIG.water.ambientGust) },
          uGustOff: { value: new THREE.Vector3() },
        },
        vertexShader: GLSL.fullscreenVert,
        fragmentShader: combineFrag,
        depthTest: false,
        depthWrite: false,
      }),
    );

    this.gradPass = new FullscreenPass(
      new THREE.ShaderMaterial({
        uniforms: {
          tHeight: { value: null },
          uTexel: { value: new THREE.Vector2() },
          uInvCell: { value: new THREE.Vector2() },
        },
        vertexShader: GLSL.fullscreenVert,
        fragmentShader: gradFrag,
        depthTest: false,
        depthWrite: false,
      }),
    );

    this.carryPass = new FullscreenPass(
      new THREE.ShaderMaterial({
        uniforms: {
          tOld: { value: null },
          uOldSize: { value: new THREE.Vector2(1, 1) },
          uOldRect: { value: new THREE.Vector4(0, 0, 1, 1) },
          uNewRect: { value: new THREE.Vector4(0, 0, 1, 1) },
        },
        vertexShader: GLSL.fullscreenVert,
        fragmentShader: carryFrag,
        depthTest: false,
        depthWrite: false,
      }),
    );

    ctx.events.on('splash', (e) => this.splash(e));
  }

  resize(view) {
    const { simW, simH, domain, grid } = view;
    const { nx, nz } = grid;
    const sim = this.simPass.material.uniforms;
    const old = this.targets;
    const rect = sim.uRect.value; // (still the old grid's)
    const moved = rect.x !== grid.x0 || rect.y !== grid.z0 || rect.z !== grid.w || rect.w !== grid.h;
    if (!old || old.w !== nx || old.h !== nz || old.height.width !== simW || old.height.height !== simH || moved) {
      const a = makeTarget(nx, nz, THREE.NearestFilter, THREE.RGFormat); // height, velocity
      const b = makeTarget(nx, nz, THREE.NearestFilter, THREE.RGFormat);
      const height = makeTarget(simW, simH, THREE.NearestFilter);
      const surface = makeTarget(simW, simH, THREE.LinearFilter);
      const renderer = this.ctx.renderer;
      if (old && renderer) {
        const u = this.carryPass.material.uniforms;
        u.tOld.value = old.a.texture;
        u.uOldSize.value.set(old.w, old.h);
        u.uOldRect.value.copy(rect);
        u.uNewRect.value.set(grid.x0, grid.z0, grid.w, grid.h);
        const prev = renderer.getRenderTarget();
        this.carryPass.render(renderer, a);
        renderer.setRenderTarget(prev);
        u.tOld.value = null;
      } else if (renderer && !this.carryWarm) {
        // The very first grid: have the hand-over shader compiled now, behind the loading veil,
        // so that the first resize or quality step does not pay for it in the middle of a frame.
        this.carryWarm = true;
        const prev = renderer.getRenderTarget();
        renderer.setRenderTarget(a);
        renderer.compile(this.carryPass.scene, dummyCamera);
        renderer.setRenderTarget(prev);
      }
      if (old) for (const t of old.all) t.dispose();
      this.targets = { w: nx, h: nz, a, b, height, surface, all: [a, b, height, surface] };
      U.tSurface.value = surface.texture;
    }
    sim.uTexel.value.set(1 / nx, 1 / nz);
    sim.uRect.value.set(grid.x0, grid.z0, grid.w, grid.h);
    sim.uSoak.value.set(CONFIG.beyond.soak / grid.w, CONFIG.beyond.soak / grid.h);
    const dx = domain.w / simW;
    sim.uTough.value.set(view.halfW, view.halfH, 1, Math.min(0.12, (CONFIG.beyond.viscosity * SUBSTEP) / (dx * dx)));
    sim.uC2.value = Math.min(0.5, (CONFIG.water.waveSpeed * SUBSTEP / dx) ** 2);
    const combine = this.combinePass.material.uniforms;
    combine.uPad.value.set(grid.padX, grid.padZ);
    combine.uRect.value.set(domain.x0, domain.z0, domain.w, domain.h);
    const grad = this.gradPass.material.uniforms;
    grad.uTexel.value.set(1 / simW, 1 / simH);
    grad.uInvCell.value.set(simW / (2 * domain.w), simH / (2 * domain.h));
    this.size = new THREE.Vector2(simW, simH);
  }

  /** Share of a sub-step that has passed since the last one (0…1). */
  get sinceStep() {
    return this.acc / SUBSTEP;
  }

  /** Is this spot on the water inside the frame? */
  inFrame(x, z) {
    const { halfW, halfH } = this.ctx.view;
    return Math.abs(x) <= halfW && Math.abs(z) <= halfH;
  }

  /**
   * The part of the segment a → b that lies inside the frame: [from, to] as shares of it, or null.
   * (The array is re-used: read it, do not keep it.)
   */
  withinFrame(ax, az, bx, bz) {
    const { halfW, halfH } = this.ctx.view;
    let from = 0;
    let to = 1;
    for (let i = 0; i < 2; i++) {
      const a = i ? az : ax;
      const d = (i ? bz : bx) - a;
      const edge = i ? halfH : halfW;
      if (d === 0) {
        if (Math.abs(a) > edge) return null;
        continue;
      }
      const t1 = (-edge - a) / d;
      const t2 = (edge - a) / d;
      from = Math.max(from, Math.min(t1, t2));
      to = Math.min(to, Math.max(t1, t2));
    }
    if (!(from <= to)) return null;
    this.span[0] = from;
    this.span[1] = to;
    return this.span;
  }

  /** Instant dent (amount < 0) or bump (amount > 0) with a raised/lowered rim. */
  drop(x, z, radius, amount) {
    if (this.inFrame(x, z)) this.drops.push(x, z, Math.max(radius, 1e-3), amount);
  }

  /** Dent along the segment a → b (use for pointer drags). */
  stroke(ax, az, bx, bz, radius, amount) {
    this._furrow(this.strokes, ax, az, bx, bz, radius, amount);
  }

  /** Like stroke(), but best effort: fills the stroke slots touches leave free (fish wakes). */
  wake(ax, az, bx, bz, radius, amount) {
    this._furrow(this.wakes, ax, az, bx, bz, radius, amount);
  }

  _furrow(queue, ax, az, bx, bz, radius, amount) {
    const span = this.withinFrame(ax, az, bx, bz);
    if (!span) return;
    const dx = bx - ax;
    const dz = bz - az;
    queue.push(ax + dx * span[0], az + dz * span[0], ax + dx * span[1], az + dz * span[1], Math.max(radius, 1e-3), amount);
  }

  /** A piston pushing the surface over time. rate(t) returns height per second at time t (s). */
  emit({ x, z, radius, duration, rate }) {
    if (!Number.isFinite(x + z + radius + duration) || this.emitters.length >= 64 || !this.inFrame(x, z)) return;
    this.emitters.push({ x, z, radius: Math.max(radius, 1e-3), duration, rate, t: 0 });
  }

  /** Canned water responses for koi events. */
  splash({ x, z, power = 1, kind = 'land', size = 1 }) {
    const p = Math.max(0.05, power);
    if (kind === 'land') {
      // The body punches a cavity, the cavity rebounds into a bump, the bump rings down.
      const r = (0.3 + 0.16 * p) * Math.max(0.7, size);
      const A = 1.05 * p;
      this.drop(x, z, r * 0.9, -0.04 * p);
      this.emit({
        x, z, radius: r, duration: 0.56,
        rate: (t) => (t < 0.085 ? -A : t < 0.13 ? 0 : t < 0.25 ? A * 0.72 : t < 0.31 ? 0 : t < 0.41 ? -A * 0.36 : t < 0.46 ? 0 : A * 0.16),
      });
    } else if (kind === 'exit') {
      // Water is lifted with the fish, then collapses.
      const r = (0.26 + 0.12 * p) * Math.max(0.7, size);
      const A = 0.9 * p;
      this.emit({ x, z, radius: r, duration: 0.3, rate: (t) => (t < 0.09 ? A : t < 0.14 ? 0 : -A * 0.6) });
    } else if (kind === 'blup') {
      this.drop(x, z, 0.1 + 0.05 * p, -0.016 * p);
    } else if (kind === 'droplet') {
      this.drop(x, z, 0.06 + 0.03 * p, -0.012 * p);
    }
  }

  step(dt) {
    const renderer = this.ctx.renderer;
    const T = this.targets;
    if (!T) return;
    const sim = this.simPass.material.uniforms;

    this.acc = Math.min(this.acc + dt, MAX_SUBSTEPS * SUBSTEP);
    while (this.acc >= SUBSTEP) {
      this.acc -= SUBSTEP;

      // Gather height sources for this sub-step.
      let n = 0;
      const slots = sim.uDrops.value;
      for (let i = this.emitters.length - 1; i >= 0 && n < MAX_DROPS; i--) {
        const e = this.emitters[i];
        const amount = e.rate(e.t + SUBSTEP * 0.5) * SUBSTEP;
        e.t += SUBSTEP;
        if (amount !== 0 && Number.isFinite(amount)) slots[n++].set(e.x, e.z, 1 / e.radius, amount);
        if (e.t >= e.duration) this.emitters.splice(i, 1);
      }
      const drops = this.drops;
      while (drops.count > 0 && n < MAX_DROPS) {
        const D = drops.data;
        const k = drops.front;
        slots[n++].set(D[k], D[k + 1], 1 / D[k + 2], D[k + 3]);
        drops.shift();
      }
      sim.uDropCount.value = n;

      let s = this._fillStrokes(this.strokes, 0, MAX_STROKES);
      s = this._fillStrokes(this.wakes, s, MAX_STROKES);
      sim.uStrokeCount.value = s;

      sim.tPrev.value = T.a.texture;
      this.simPass.render(renderer, T.b);
      const tmp = T.a;
      T.a = T.b;
      T.b = tmp;
    }

    const t = this.ctx.time;
    const off = this.combinePass.material.uniforms.uAmbOff.value;
    for (let i = 0; i < 3; i++) {
      const d = AMB_DRIFT[i];
      off[i].set(((t * d[0]) % NOISE_PERIOD) + d[3], ((t * d[1]) % NOISE_PERIOD) + d[3], (t * d[2]) % NOISE_PERIOD);
    }
    const g = GUST_DRIFT;
    this.combinePass.material.uniforms.uGustOff.value.set(((t * g[0]) % NOISE_PERIOD) + g[3], ((t * g[1]) % NOISE_PERIOD) + g[3], (t * g[2]) % NOISE_PERIOD);
    this.combinePass.material.uniforms.tSim.value = T.a.texture;
    this.combinePass.render(renderer, T.height);
    this.gradPass.material.uniforms.tHeight.value = T.height.texture;
    this.gradPass.render(renderer, T.surface);
  }

  _fillStrokes(queue, s, max) {
    const sim = this.simPass.material.uniforms;
    while (queue.count > 0 && s < max) {
      const D = queue.data;
      const k = queue.front;
      sim.uStrokeAB.value[s].set(D[k], D[k + 1], D[k + 2], D[k + 3]);
      sim.uStrokeP.value[s].set(1 / D[k + 4], D[k + 5]);
      queue.shift();
      s++;
    }
    return s;
  }

  dispose() {
    if (this.targets) for (const t of this.targets.all) t.dispose();
    this.simPass.dispose();
    this.combinePass.dispose();
    this.gradPass.dispose();
    this.carryPass.dispose();
  }
}
