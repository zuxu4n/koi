// The water surface itself: a full-screen sheet at y = 0 that shows the underwater render
// through the rippling surface (depth-aware refraction + slight dispersion) and adds everything
// that lives *on* the surface: sun glints, a faint sky reflection, cavity/crest shading and the
// soft shadows of things hovering above the pond.

import * as THREE from 'three';
import { CONFIG } from '../core/config.js';
import { GLSL, pondUniforms } from '../core/shared.js';

const vert = /* glsl */ `
varying vec3 vWorld;
void main() {
  vec4 w = modelMatrix * vec4(position, 1.0);
  vWorld = w.xyz;
  gl_Position = projectionMatrix * viewMatrix * w;
}
`;

const frag = /* glsl */ `
uniform sampler2D tUnder;        // underwater scene colour (linear HDR)
uniform sampler2D tUnderDepth;   // its depth buffer
uniform sampler2D tDetail;       // tiling: rg = fine-ripple slopes, b = soft cloud noise
uniform mat4 uViewProj;
uniform mat4 uViewProjInv;
uniform vec3 uCamPos;
uniform vec2 uResolution;
uniform vec2 uSurfaceRes;
uniform float uRefract;
uniform float uDetail;
uniform float uSkyAmount;
uniform float uGlint;
uniform float uGlintTilt;
uniform vec3 uGlintMix;          // weights of the sharp / medium / broad sun lobes
uniform vec4 uSpark;             // sun glitter: x = facets per world unit, y = slope toward the sun where a flank
                                 // glitters fully, z = twinkle clock (wrapped on the CPU), w = radius of the biggest
                                 // sparkle (in facets)
uniform vec2 uSparkP;            // share of facets alight: x on flat water, y more on a flank facing the sun
uniform float uRelief;
uniform vec4 uDetailOff;         // scroll of the two fine-ripple layers (pre-wrapped on the CPU)
uniform vec2 uCloudOff;          // drift of the reflected clouds
uniform int uDebug;
varying vec3 vWorld;

${GLSL.pond}
${GLSL.noise}
${GLSL.bicubic}

vec3 underWorld(vec2 uv) {
  float d = textureLod(tUnderDepth, uv, 0.0).x;
  vec4 w = uViewProjInv * vec4(uv * 2.0 - 1.0, d * 2.0 - 1.0, 1.0);
  return w.xyz / w.w;
}

vec2 toScreen(vec3 P) {
  vec4 c = uViewProj * vec4(P, 1.0);
  return clamp(c.xy / c.w * 0.5 + 0.5, vec2(0.0015), vec2(0.9985));
}

// What the sky looks like in direction R (soft blue with slow, bright clouds).
// One layer of sun glitter: the water as a mosaic of tiny facets (fc = position in facets). Every
// facet draws a lot a couple of times a second; with the given odds it lights up as one round dot
// somewhere inside its cell (brighter = bigger, always clear of the cell's edge).
float sunFacets(vec2 fc, float seed, float odds) {
  vec2 cell = floor(fc);
  vec3 h0 = hash33(vec3(cell, seed));                                    // where in its cell, when it re-draws
  float ph = h0.z + uSpark.z;
  float lot = hash31(vec3(cell, seed + 4.0 + mod(floor(ph), 4096.0)));   // per facet and draw
  float fk = smoothstep(1.0 - 1.7 * odds, 1.0 - 0.35 * odds, lot) * sin(3.14159265 * fract(ph));
  float fr = uSpark.w * (0.45 + 0.55 * fk);
  return fk * (1.0 - smoothstep(fr * 0.35, fr, length(fract(fc) - 0.5 - (h0.xy - 0.5) * 0.4)));
}

vec3 skyColor(vec3 R) {
  vec2 p = R.xz / max(R.y, 0.3);
  float n = texture2D(tDetail, p * 0.85 + uCloudOff).b;
  float cloud = smoothstep(0.56, 0.8, n);
  return mix(vec3(0.26, 0.52, 0.95), vec3(1.7, 1.7, 1.75), cloud);
}

void main() {
  vec2 scr = gl_FragCoord.xy / uResolution;

  // --- surface shape -------------------------------------------------------------------------
  vec4 s = textureBicubic(tSurface, pondUV(vWorld.xz), uSurfaceRes);
  vec2 grad = s.yz;
  float rippleH = s.w;

  // Fine breeze ripples: two scrolling layers of a tiling slope map.
  vec2 d1 = texture2D(tDetail, vWorld.xz * 0.19 + uDetailOff.xy).rg - 0.5;
  vec2 d2 = texture2D(tDetail, vWorld.zx * 0.43 + uDetailOff.zw).gr - 0.5;
  vec2 detail = (d1 + d2 * 0.7) * uDetail;
  vec2 gView = grad + detail * 0.35;
  vec2 gSpec = grad + detail;

  // --- refraction ----------------------------------------------------------------------------
  // The view ray enters the water here and bends toward rising water. Two fixed-point steps find
  // the depth of whatever the bent ray reaches, so shallow koi wobble less than the deep floor.
  vec3 ray = normalize(vWorld - uCamPos);
  float kd = 1.0 / max(-ray.y, 0.25);
  vec3 bend = vec3(gView.x, 0.0, gView.y) * uRefract;
  float depth0 = max(-underWorld(scr).y, 0.0);
  vec2 uv1 = toScreen(vWorld + ray * (depth0 * kd) + bend * depth0);
  float depth1 = max(-underWorld(uv1).y, 0.0);
  vec2 uv2 = toScreen(vWorld + ray * (depth1 * kd) + bend * depth1);
  vec2 shift = uv2 - scr;
  vec3 under = vec3(
    textureLod(tUnder, clamp(scr + shift * 0.965, 0.0015, 0.9985), 0.0).r,
    textureLod(tUnder, uv2, 0.0).g,
    textureLod(tUnder, clamp(scr + shift * 1.035, 0.0015, 0.9985), 0.0).b);

  // --- surface lighting ----------------------------------------------------------------------
  vec3 N = normalize(vec3(-gSpec.x, 1.0, -gSpec.y));
  vec3 V = -ray;
  float ndv = clamp(dot(N, V), 0.0, 1.0);   // looking straight down N.V can round above 1: keep pow()'s base >= 0
  float lit = pondShadow(vec3(vWorld.x, 0.0, vWorld.z));

  // Sky: physically ~2 % at this angle; lifted a little so the surface reads as a surface.
  float fres = 0.02 + 0.98 * pow(1.0 - ndv, 5.0);
  float refl = clamp(fres * 1.6 + 0.012, 0.0, 1.0) * uSkyAmount;
  vec3 sky = skyColor(reflect(ray, N));

  // Sun. The half vector is fixed (as if looking straight down everywhere, sun pulled toward the
  // zenith) so the soft sheen only ever comes from slopes facing the sun, evenly across the screen.
  vec3 H = normalize(vec3(uSunDir.x * uGlintTilt, 1.0, uSunDir.z * uGlintTilt));
  float ndh = max(dot(N, H), 0.0);
  // How far the surface here leans toward the sun (also drives the relief shading below).
  float relief = dot(gSpec, -normalize(uSunDir.xz));
  // Glitter: the water is treated as a mosaic of tiny facets, a few pixels each; the more the
  // ripple under a facet leans toward the sun, the better its odds of flashing. So the sun breaks
  // into separate twinkling points that crowd onto the sun-facing flank of every ripple - never
  // into one solid white bar (only a share of the facets is ever alight at once). Two mosaics of
  // different pitch, turned against each other and against the screen, are laid over one
  // another, so the points never line up in rows or on a grid.
  float odds = 0.6 * (uSparkP.x + uSparkP.y * smoothstep(0.02, uSpark.y, relief));
  vec2 sp = vWorld.xz * uSpark.x;
  float spark = max(
    sunFacets(mat2(0.8572, 0.5150, -0.5150, 0.8572) * sp, 7.0, odds),
    sunFacets(mat2(0.4384, -0.8988, 0.8988, 0.4384) * sp * 0.83 + 0.37, 23.0, odds));
  float glint = spark * uGlintMix.x + pow(ndh, 260.0) * uGlintMix.y + pow(ndh, 40.0) * uGlintMix.z;

  vec3 col = under * (1.0 - refl) + sky * refl;
  col *= 1.0 + clamp(rippleH * 3.2, -0.3, 0.22);   // cavities darken, crests glow
  // Illustrative relief: slopes leaning toward the sun brighten, slopes leaning away darken,
  // so every ripple reads clearly right where it is (not only through its caustics on the floor).
  col *= 1.0 + clamp(relief * uRelief, -0.16, 0.24);
  col *= mix(0.8, 1.0, lit);                        // shade under hovering things
  col += uSunColor * glint * uGlint * lit;

  if (uDebug == 1) col = vec3(0.5 + s.x * 8.0);
  else if (uDebug == 2) col = vec3(textureLod(tCaustics, pondUV(vWorld.xz), 0.0).r * 0.5);
  else if (uDebug == 3) col = textureLod(tShadow, pondUV(vWorld.xz), 0.0).rgb;
  else if (uDebug == 4) col = textureLod(tUnder, scr, 0.0).rgb;
  else if (uDebug == 5) col = vec3(depth0 / 3.5);
  else if (uDebug == 6) col = vec3(0.5 + grad * 2.0, 0.5);
  else if (uDebug == 7) col = vec3(0.5 + s.w * 14.0);

  gl_FragColor = vec4(col, 1.0);
}
`;

/**
 * Tiling detail map, built once on the CPU from bands of random plane waves:
 * rg = slopes of small ripples, b = smooth cloud-like noise (0..1) for the sky reflection.
 */
function makeDetailTexture(rng, size = 256) {
  const waves = [];
  for (let i = 0; i < 34; i++) {
    const k = 3 + Math.floor(rng.float() * 11);
    const a = rng.float() * Math.PI * 2;
    const kx = Math.round(Math.cos(a) * k);
    const ky = Math.round(Math.sin(a) * k);
    if (kx === 0 && ky === 0) continue;
    const mag = Math.hypot(kx, ky);
    waves.push({ kx, ky, amp: Math.pow(mag, -1.15), phase: rng.float() * Math.PI * 2 });
  }
  const clouds = [];
  for (let i = 0; i < 22; i++) {
    const k = 1 + Math.floor(rng.float() * 5);
    const a = rng.float() * Math.PI * 2;
    const kx = Math.round(Math.cos(a) * k);
    const ky = Math.round(Math.sin(a) * k);
    if (kx === 0 && ky === 0) continue;
    clouds.push({ kx, ky, amp: Math.pow(Math.hypot(kx, ky), -1.5), phase: rng.float() * Math.PI * 2 });
  }
  const gx = new Float32Array(size * size);
  const gy = new Float32Array(size * size);
  const gc = new Float32Array(size * size);
  let max = 1e-6;
  let maxC = 1e-6;
  const TAU = Math.PI * 2;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let sx = 0;
      let sy = 0;
      for (const w of waves) {
        // d/dx of amp * cos(2π(kx x + ky y) + phase)
        const s = -Math.sin(TAU * ((w.kx * x + w.ky * y) / size) + w.phase) * w.amp;
        sx += s * w.kx;
        sy += s * w.ky;
      }
      let c = 0;
      for (const w of clouds) c += Math.cos(TAU * ((w.kx * x + w.ky * y) / size) + w.phase) * w.amp;
      const i = y * size + x;
      gx[i] = sx;
      gy[i] = sy;
      gc[i] = c;
      max = Math.max(max, Math.abs(sx), Math.abs(sy));
      maxC = Math.max(maxC, Math.abs(c));
    }
  }
  const data = new Uint8Array(size * size * 4);
  for (let i = 0; i < size * size; i++) {
    data[i * 4] = Math.round((0.5 + (0.5 * gx[i]) / max) * 255);
    data[i * 4 + 1] = Math.round((0.5 + (0.5 * gy[i]) / max) * 255);
    data[i * 4 + 2] = Math.round((0.5 + (0.5 * gc[i]) / maxC) * 255);
    data[i * 4 + 3] = 255;
  }
  const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat, THREE.UnsignedByteType);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = true;
  tex.needsUpdate = true;
  return tex;
}

const SPARK_FACET_PX = 4.6; // size of one glitter facet, CSS pixels (the second mosaic is a fifth coarser)
const SPARK_RATE = 2.4; // how often a facet re-rolls its lean, per second
const SPARK_ODDS = [0.0025, 0.22]; // share of facets alight on flat water / extra on a sun-facing flank
const SPARK_FULL_SLOPE = 0.12; // slope toward the sun at which a flank glitters fully (ripples are gentle)
// [brightness, radius in facets] of one sparkle. With bloom a sparkle is a hot dot that the bloom
// turns into a little star; without bloom the same dot would be a hard white speck, so it is
// drawn much dimmer and reads as a soft point of light instead. The radius plus the dot's jitter
// inside its facet (0.2) stays under 0.5, so no facet edge ever shows.
const SPARK_LOOK = { bloom: [12, 0.3], plain: [1.5, 0.3] };

export class WaterSurface {
  constructor(ctx) {
    this.ctx = ctx;
    this.detail = makeDetailTexture(ctx.rng.fork());
    this.material = new THREE.ShaderMaterial({
      uniforms: pondUniforms({
        tUnder: { value: null },
        tUnderDepth: { value: null },
        tDetail: { value: this.detail },
        uViewProj: { value: new THREE.Matrix4() },
        uViewProjInv: { value: new THREE.Matrix4() },
        uCamPos: { value: new THREE.Vector3() },
        uResolution: { value: new THREE.Vector2(1, 1) },
        uSurfaceRes: { value: new THREE.Vector2(1, 1) },
        uRefract: { value: CONFIG.water.refract },
        uDetail: { value: 0.11 },
        uSkyAmount: { value: 0.35 },
        uGlint: { value: 1.0 },
        uGlintTilt: { value: 0.45 },
        uGlintMix: { value: new THREE.Vector3(SPARK_LOOK.bloom[0], 0.03, 0) },
        uSpark: { value: new THREE.Vector4(24, SPARK_FULL_SLOPE, 0, SPARK_LOOK.bloom[1]) },
        uSparkP: { value: new THREE.Vector2(SPARK_ODDS[0], SPARK_ODDS[1]) },
        uRelief: { value: 0.5 },
        uDetailOff: { value: new THREE.Vector4() },
        uCloudOff: { value: new THREE.Vector2() },
        uDebug: { value: 0 },
      }),
      vertexShader: vert,
      fragmentShader: frag,
      depthTest: false,
      depthWrite: false,
    });
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), this.material);
    mesh.rotation.x = -Math.PI / 2;
    mesh.frustumCulled = false;
    mesh.renderOrder = -1000; // always the first thing drawn in the "above" scene
    this.mesh = mesh;
    ctx.scenes.above.add(mesh);
  }

  resize(view) {
    this.mesh.scale.set(view.domain.w, view.domain.h, 1);
    this.material.uniforms.uSurfaceRes.value.set(view.simW, view.simH);
    this.material.uniforms.uResolution.value.set(view.pw, view.ph);
    // One glitter facet is about four CSS pixels across (never under ~3.4 device pixels).
    const facetPx = Math.max(SPARK_FACET_PX, 3.4 / Math.max(view.pixelRatio, 0.1));
    const look = this.ctx.quality.bloom ? SPARK_LOOK.bloom : SPARK_LOOK.plain;
    this.material.uniforms.uSpark.value.x = 1 / (view.unitsPerPx * facetPx);
    this.material.uniforms.uSpark.value.w = look[1];
    this.material.uniforms.uGlintMix.value.x = look[0];
  }

  /** Call once per frame before the surface is drawn. */
  update(underTarget, camera) {
    const u = this.material.uniforms;
    u.tUnder.value = underTarget.texture;
    u.tUnderDepth.value = underTarget.depthTexture;
    u.uViewProj.value.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    u.uViewProjInv.value.copy(u.uViewProj.value).invert();
    u.uCamPos.value.copy(camera.position);
    // Texture scrolls wrap at 1, so they stay precise however long the pond has been running.
    const t = this.ctx.time;
    u.uDetailOff.value.set((t * 0.017) % 1, (t * 0.011) % 1, (t * -0.026) % 1, (t * 0.021) % 1);
    u.uCloudOff.value.set((t * 0.004) % 1, (t * 0.0025) % 1);
    u.uSpark.value.z = (t * SPARK_RATE) % 4096; // the shader wraps the roll number at the same 4096
  }

  dispose() {
    this.detail.dispose();
    this.material.dispose();
    this.mesh.geometry.dispose();
  }
}
