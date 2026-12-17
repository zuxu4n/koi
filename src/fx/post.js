// Post-processing: turns the linear HDR scene into the picture on the canvas.
//
//   scene (half-float, linear) ──► bloom pyramid (post-bloom.js, skipped when quality.bloom is off)
//         │                              │
//         └──────────► final pass ◄──────┘     [FXAA when there is no MSAA] → + bloom → vignette
//                                               → tone map → grade → sRGB → blue-noise dither
//
// The picture fills the pond's part of the canvas (ctx.view.sheet); the waves on the page around it
// are there already (water/beyond.js). A pond that is shown smaller than it is drawn
// (CONFIG.view.scale) has fewer pixels there than the scene: the final pass then averages all the
// finished pixels each of them stands for.
//
// Contract: createPost(ctx) → { render(sceneTarget), resize(view), update(dt, time), dispose() }
// plus, for tuning and for the HUD:
//   post.params        live look parameters (edit a value, the next frame uses it)
//   post.quality       the adaptive quality manager (core/quality.js); state mirrored to ctx.quality
//   post.setView(name) 'final' | 'bloom' | 'raw' | 'split'   (debug views; split = 2 × 2 sheet of
//                      the same picture through ACES | AgX over Neutral | Koi)
//
// URL parameters read here:
//   auto=0            disable adaptive quality
//   exposure=K        exposure multiplier (default 0.5)
//   tm=koi|aces|agx|neutral   tone-mapping operator (default koi)
//   post=bloom|raw|split      debug view (split = contact sheet: ACES | AgX over Neutral | Koi)
//   burn=N            dev: N heavy dummy passes per frame (simulates a slow GPU)

import * as THREE from 'three';
import { GLSL, FullscreenPass, dummyCamera } from '../core/shared.js';
import { createQualityManager } from '../core/quality.js';
import { Bloom } from './post-bloom.js';
import { finalFrag, burnFrag, TONEMAPS } from './post-shaders.js';
import { makeBlueNoiseTexture } from './post-noise.js';

const VIEWS = { final: 0, bloom: 1, raw: 2, split: 3 };

/** The page colour behind the canvas, as sRGB 0..1 – the first frames fade in from it. */
function pageColor() {
  try {
    const m = getComputedStyle(document.body).backgroundColor.match(/[\d.]+/g);
    if (m && m.length >= 3 && (m.length < 4 || Number(m[3]) > 0)) return [m[0] / 255, m[1] / 255, m[2] / 255];
  } catch {}
  return [1, 1, 1];
}

export function createPost(ctx) {
  const { renderer } = ctx;
  const query = new URLSearchParams(window.location.search);
  const num = (key, fallback) => {
    const raw = query.get(key);
    const v = raw === null || raw === '' ? NaN : Number(raw);
    return Number.isFinite(v) ? v : fallback;
  };

  // --- the look -------------------------------------------------------------------------------
  const params = {
    exposure: num('exposure', 0.5),

    // Bloom (all levels are in exposed units: 1.0 ≈ display white before the curve).
    bloom: 0.7, // overall strength
    threshold: 0.8, // brightness where bloom is in full swing…
    knee: 0.5, // …and how softly it fades in below that
    limit: 8.0, // brightest value a single texel may feed in (tames one-pixel glints)
    whiteness: 0.85, // brightness measure: 0 = luminance, 1 = weakest channel (only white light blooms)
    spread: [0.22, 0.24, 0.22, 0.18, 0.14], // weight of each level, tight → wide

    // Tone curve ("koi": toe → linear mid → hue-preserving shoulder, see post-shaders.js).
    tonemap: TONEMAPS.includes(query.get('tm')) ? query.get('tm') : 'koi',
    gain: 1.27, // exposure trim in front of the curve: the first knob to reach for (brighter / darker)
    toe: 0.04, // how far the darks are pulled down – this is the depth and saturation of the water
    toeSlope: 0.4, // slope at pure black: 1 = no toe, 0 = crushed
    shoulder: 0.72, // where the highlight roll-off starts (everything below stays linear)
    white: 1.02, // asymptote; > 1 lets real highlights reach pure white
    bleach: 0.85, // overshoot at which a highlight is half-way to white: smaller = whiter, larger = more colour

    // Grade.
    vibrance: 0.18,
    saturation: 1.0,
    shadowTint: [-0.004, 0.006, 0.01], // added to the darkest tones: a breath of teal
    highTint: [1.02, 1.0, 0.965], // multiplied into the brightest tones: warm sun
    vignette: 0.2, // darkening reached in the corners
    vignetteStart: 0.25, // in r² (0 centre, 1 corner)
    vignetteEnd: 1.0,
    vignetteColor: [1.5, 1.05, 0.85], // per-channel weight of the fall-off: leans blue-green, like deeper water

    dither: 1.0, // triangular blue-noise dither, in 8-bit steps (0 = off)
    burn: Math.max(0, Math.min(64, Math.round(num('burn', 0)))), // dev: heavy dummy passes, simulates a slow GPU
    fxaa: 'auto', // 'auto' = only when the scene has no MSAA; true / false to force
    fadeIn: ctx.params.intro === false ? 0 : 0.9, // seconds
  };

  // --- resources ------------------------------------------------------------------------------
  const bloom = new Bloom(renderer);
  const noise = makeBlueNoiseTexture(64);
  const bg = pageColor();

  const uniforms = {
    tScene: { value: null },
    tBloom: { value: null },
    tNoise: { value: noise },
    uTexel: { value: new THREE.Vector2(1, 1) },
    uNoiseShift: { value: new THREE.Vector2(0, 0) },
    uExposure: { value: params.exposure },
    uBloom: { value: params.bloom },
    uTm: { value: new THREE.Vector4(1, 0.03, 0.08, 0.36) },
    uTm2: { value: new THREE.Vector4(0.72, 0.3, 1.02, 0) },
    uVignette: { value: new THREE.Vector3(0.25, 1, 0) },
    uVignetteTint: { value: new THREE.Vector3(1, 1, 1) },
    uShadowTint: { value: new THREE.Vector3() },
    uHighTint: { value: new THREE.Vector3(1, 1, 1) },
    uColor: { value: new THREE.Vector2(0, 1) },
    uFade: { value: new THREE.Vector4(bg[0], bg[1], bg[2], 1) },
    uDither: { value: 1 },
    uPixel: { value: new THREE.Vector2(1, 1) },
    uShrink: { value: 1 },
  };

  // One compiled variant of the final pass per feature combination, built on first use.
  const variants = new Map();
  function finalPass(useBloom, useFxaa, tonemap, view) {
    const key = (useBloom ? 1 : 0) | (useFxaa ? 2 : 0) | (tonemap << 2) | (view << 5);
    let pass = variants.get(key);
    if (!pass) {
      const defines = { TONEMAP: tonemap, VIEW: view === VIEWS.split ? 0 : view };
      if (useBloom) defines.BLOOM = 1;
      if (useFxaa) defines.FXAA = 1;
      if (view === VIEWS.split) defines.SPLIT = 1;
      else if (ctx.CONFIG.view.scale < 1) defines.SHRINK = 1;
      pass = new FullscreenPass(
        new THREE.ShaderMaterial({
          uniforms, // shared by reference between all variants
          defines,
          vertexShader: GLSL.fullscreenVert,
          fragmentShader: finalFrag,
          depthTest: false,
          depthWrite: false,
          blending: THREE.NoBlending,
        }),
      );
      variants.set(key, pass);
    }
    return pass;
  }

  // The adaptive quality switches between the variants (bloom on / off, FXAA on / off), and a
  // shader that is compiled at the moment it is first needed costs a visible stutter right then.
  // So all four are handed to the driver with the very first frame, along with every other shader
  // of the pond, while the page is still veiled - there a few more milliseconds are never seen.
  let warmed = false;
  function warmVariants(tonemap) {
    warmed = true;
    const prev = renderer.getRenderTarget();
    renderer.setRenderTarget(null); // the output encoding is part of a program: compile for the canvas
    try {
      for (let k = 0; k < 4; k++) {
        const pass = finalPass((k & 1) !== 0, (k & 2) !== 0, tonemap, VIEWS.final);
        renderer.compile(pass.scene, dummyCamera);
      }
    } catch {
      // (a driver that refuses: the variants then compile on first use, as they used to)
    }
    renderer.setRenderTarget(prev);
  }

  let view = VIEWS[query.get('post')] ?? VIEWS.final;

  // Dev aid (?burn=N or post.params.burn = N): N expensive passes over the scene at its own
  // resolution. Makes any machine GPU-bound in a way that scales with the render scale, which is
  // how the adaptive quality manager is exercised for real.
  let burner = null;
  function burn(sceneTarget, passes) {
    if (!burner) {
      burner = {
        target: new THREE.WebGLRenderTarget(4, 4, { type: THREE.HalfFloatType, depthBuffer: false }),
        pass: new FullscreenPass(
          new THREE.ShaderMaterial({
            uniforms: { tSrc: { value: null } },
            vertexShader: GLSL.fullscreenVert,
            fragmentShader: burnFrag,
            depthTest: false,
            depthWrite: false,
            blending: THREE.NoBlending,
          }),
        ),
      };
    }
    if (burner.target.width !== sceneTarget.width || burner.target.height !== sceneTarget.height) {
      burner.target.setSize(sceneTarget.width, sceneTarget.height);
    }
    burner.pass.material.uniforms.tSrc.value = sceneTarget.texture;
    for (let i = 0; i < passes; i++) burner.pass.render(renderer, burner.target);
  }

  // --- adaptive quality -----------------------------------------------------------------------
  const quality = createQualityManager(ctx, { enabled: query.get('auto') !== '0' });

  let frame = 0;
  let noiseState = 0x9e3779b9;
  let firstFrameAt = -1;

  function syncUniforms(now) {
    const p = params;
    uniforms.uExposure.value = p.exposure;
    uniforms.uBloom.value = p.bloom * bloom.outputScale;
    const slope = Math.min(0.98, Math.max(0, p.toeSlope));
    const toeA = (p.toe * slope) / (1 - slope);
    const start = Math.min(p.shoulder, p.white - 0.02);
    uniforms.uTm.value.set(p.gain, toeA, toeA + p.toe, Math.max(1e-6, p.bleach * p.bleach));
    uniforms.uTm2.value.set(start, p.white - start, p.white, 0);
    uniforms.uVignette.value.set(p.vignetteStart, p.vignetteEnd, 0);
    uniforms.uVignetteTint.value.set(
      Math.max(0, 1 - p.vignette * p.vignetteColor[0]),
      Math.max(0, 1 - p.vignette * p.vignetteColor[1]),
      Math.max(0, 1 - p.vignette * p.vignetteColor[2]),
    );
    uniforms.uShadowTint.value.fromArray(p.shadowTint);
    uniforms.uHighTint.value.fromArray(p.highTint);
    uniforms.uColor.value.set(p.vibrance, p.saturation);
    uniforms.uDither.value = p.dither;

    // A new blue-noise offset every frame: the eye averages the dither over time.
    noiseState = (Math.imul(noiseState, 1664525) + 1013904223) | 0;
    uniforms.uNoiseShift.value.set((noiseState >>> 8) & 63, (noiseState >>> 20) & 63);

    if (firstFrameAt < 0) firstFrameAt = now;
    const f = p.fadeIn > 0 ? Math.min(1, (now - firstFrameAt) / (p.fadeIn * 1000)) : 1;
    uniforms.uFade.value.w = f * f * (3 - 2 * f);
  }

  return {
    params,
    quality,
    bloom,
    views: Object.keys(VIEWS),

    setView(name) {
      view = VIEWS[name] ?? VIEWS.final;
    },

    update() {
      quality.beginFrame();
    },

    render(sceneTarget) {
      const now = performance.now();
      const q = ctx.quality;
      frame++;

      let bloomTexture = null;
      if (q.bloom && params.bloom > 0 && view !== VIEWS.raw) {
        bloom.ensure(sceneTarget.width, sceneTarget.height);
        bloomTexture = bloom.render(sceneTarget, params);
      } else if (bloom.allocated && !q.bloom) {
        bloom.release(); // switched off: give the memory back
      }
      syncUniforms(now);
      if (params.burn > 0) burn(sceneTarget, params.burn);

      const useFxaa = params.fxaa === 'auto' ? q.msaa === 0 : !!params.fxaa;
      const tonemap = Math.max(0, TONEMAPS.indexOf(params.tonemap));
      const pass = finalPass(!!bloomTexture, useFxaa, tonemap, view);
      uniforms.tScene.value = sceneTarget.texture;
      uniforms.tBloom.value = bloomTexture;
      uniforms.uTexel.value.set(1 / sceneTarget.width, 1 / sceneTarget.height);
      const { w: sheetW, h: sheetH, x, y, pw: width, ph: height } = ctx.view.sheet;
      uniforms.uPixel.value.set(1 / width, 1 / height);
      // Samples averaged into each shown pixel, each way, for so many drawn ones. They are filtered
      // reads: two or more may lie a little over a drawn pixel apart and still miss nothing. With FXAA
      // every one of them is dear, so up to 1.7 a single one has to do (it looks much the same).
      // That keeps the lightest steps, drawn at 0.6 of the window, at one sample for a pond shown at
      // 0.353 of it or more (CONFIG.view.scale): a smaller pond needs this limit raised to 0.6 / scale.
      const ratio = sceneTarget.width / width;
      uniforms.uShrink.value = useFxaa ? Math.ceil(ratio / 1.7) : ratio < 1.05 ? 1 : Math.max(2, Math.ceil(ratio / 1.12));
      renderer.setViewport(x, sheetH - y - height, width, height); // (measured from the bottom)
      pass.render(renderer, null);
      renderer.setViewport(0, 0, sheetW, sheetH);
      if (!warmed) warmVariants(tonemap);

      quality.endFrame();
    },

    resize(view_) {
      // Allocate up front so the first frame after a layout does not pay for it.
      if (ctx.quality.bloom) bloom.ensure(view_.pw, view_.ph);
      else bloom.release();
    },

    dispose() {
      quality.dispose();
      bloom.dispose();
      noise.dispose();
      for (const pass of variants.values()) pass.dispose();
      variants.clear();
      if (burner) {
        burner.pass.dispose();
        burner.target.dispose();
        burner = null;
      }
    },
  };
}
