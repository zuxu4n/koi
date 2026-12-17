// The pond: owns the renderer, the frame loop, the render pipeline and the shared context (ctx)
// that every module receives.
//
// FRAME
//   update:  input → school (behaviour) → wakes → koi (instances) → floor → flora → fx → camera → water sim
//   render:  caustics map → shadow mask → underwater scene → [water surface + everything above]
//            → the waves that have left the frame → post (bloom / tone map) → canvas
//
// MODULE CONTRACT
//   export function createX(ctx) → { update?(dt, time), resize?(view), dispose?() }
//   Modules add their meshes to ctx.scenes.underwater / ctx.scenes.above / ctx.scenes.shadow,
//   read ctx.view for the layout and talk to each other through ctx.events (see events.js).

import * as THREE from 'three';
import { CONFIG, TIERS } from './config.js';
import { U } from './shared.js';
import { Events } from './events.js';
import { Rng, clamp, damp } from './rng.js';
import { Ripples } from '../water/ripples.js';
import { Caustics } from '../water/caustics.js';
import { ShadowMask } from '../water/shadows.js';
import { WaterSurface } from '../water/surface.js';
import { Beyond, watersAbove } from '../water/beyond.js';
import { createWakes } from '../water/wakes.js';
import { createFloor } from '../pond/floor.js';
import { createFlora } from '../pond/flora.js';
import { createKoiRenderer } from '../koi/renderer.js';
import { createSchool } from '../koi/school.js';
import { createFx } from '../fx/splash.js';
import { createPost } from '../fx/post.js';
import { createInput } from '../ui/input.js';
import { createHud } from '../ui/hud.js';
import { createAudio } from '../ui/audio.js';

const DEBUG_VIEWS = { surface: 1, caustics: 2, shadow: 3, under: 4, depth: 5, slope: 6, ripple: 7 };

/**
 * A quality tier asked for by name: 'low' | 'medium' | 'high', or null for anything else. (Own
 * keys only: "constructor" is a property of every object, and not a tier.)
 */
function tierName(value) {
  const name = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return name && Object.prototype.hasOwnProperty.call(TIERS, name) ? name : null;
}

function readParams(overrides = {}) {
  const q = new URLSearchParams(window.location.search);
  const num = (key, fallback) => {
    if (!q.has(key)) return fallback;
    const v = Number(q.get(key));
    return Number.isFinite(v) ? v : fallback;
  };
  const params = {
    seed: num('seed', CONFIG.seed),
    fish: num('fish', null), // initial population (default: CONFIG.fish.start)
    intro: q.get('intro') !== '0', // the last few koi rain in from above at start
    quality: q.get('quality'), // low | medium | high (default: auto)
    debug: q.get('debug') || '', // surface | caustics | shadow | under | depth | slope | ripple
    parallax: q.get('parallax') !== '0',
    hud: q.get('hud') !== '0',
    paused: q.get('pause') === '1',
    speed: num('speed', 1),
    // --- development aids ---
    zoom: num('zoom', 0), // > 0: magnify the view (e.g. 3 = fish three times larger on screen)
    specimen: q.get('specimen') === '1', // koi line up in a still grid instead of swimming freely
    air: q.get('air') === '1', // specimen grid hovers above the water (to inspect the in-air look)
    ...overrides,
  };
  params.quality = tierName(params.quality); // an unknown name means "choose for this device"
  return params;
}

/** Is WebGL drawn by the CPU here (no usable graphics card: a virtual machine, a blocked driver)? */
function softwareRendered(gl) {
  try {
    // (The plain name first: Firefox gives the real one there and grumbles about the extension.)
    let name = String(gl.getParameter(gl.RENDERER) || '');
    if (!name || /^(webkit|mozilla)/i.test(name)) {
      const info = gl.getExtension('WEBGL_debug_renderer_info');
      if (info) name = String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL) || name);
    }
    return /swiftshader|llvmpipe|softpipe|software|basic render/i.test(name);
  } catch {
    return false;
  }
}

function pickTier(params, gl) {
  const asked = tierName(params.quality);
  if (asked) return asked;
  if (softwareRendered(gl)) return 'low'; // every pixel is expensive there: start as light as it gets
  const coarse = window.matchMedia && window.matchMedia('(pointer: coarse)').matches;
  const memory = navigator.deviceMemory || 8;
  const cores = navigator.hardwareConcurrency || 8;
  if (memory <= 2) return 'low';
  if (coarse || memory <= 4 || cores <= 4) return 'medium';
  return 'high';
}

/** Can this GPU do multisampled half-float colour buffers? (Some mobile GPUs cannot.) */
function probeMsaaHalfFloat(gl, samples) {
  let ok = false;
  try {
    for (let i = 0; i < 8 && gl.getError() !== gl.NO_ERROR; i++); // start from a clean error flag
    const fb = gl.createFramebuffer();
    const rb = gl.createRenderbuffer();
    gl.bindRenderbuffer(gl.RENDERBUFFER, rb);
    gl.renderbufferStorageMultisample(gl.RENDERBUFFER, samples, gl.RGBA16F, 16, 16);
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, rb);
    const complete = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    const clean = gl.getError() === gl.NO_ERROR; // always read, so a failure never lingers for the next probe
    ok = complete && clean;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.bindRenderbuffer(gl.RENDERBUFFER, null);
    gl.deleteFramebuffer(fb);
    gl.deleteRenderbuffer(rb);
  } catch {
    ok = false;
  }
  return ok;
}

/**
 * Keep deletions of GL objects from before a context loss away from the restored context.
 *
 * three.js forgets its GL objects when a context comes back, but the dispose handlers it attached
 * to our textures, targets and geometries still remember the old ones: every later dispose()
 * (a resize, a quality step) would then ask the new context to delete objects that died with the
 * old one, and the browser answers each with an INVALID_OPERATION warning. So every object is
 * stamped with the generation of the context that made it, and a delete from an older generation
 * is dropped. Returns a function that takes the guard off again.
 */
function guardStaleDeletes(gl, canvas) {
  let generation = 0;
  const saved = [];
  for (const kind of ['Buffer', 'Framebuffer', 'Renderbuffer', 'Texture', 'VertexArray', 'Program', 'Shader', 'Query', 'Sampler', 'TransformFeedback']) {
    const create = gl[`create${kind}`];
    const remove = gl[`delete${kind}`];
    if (typeof create !== 'function' || typeof remove !== 'function') continue;
    saved.push(kind);
    gl[`create${kind}`] = function (...args) {
      const object = create.apply(gl, args);
      if (object) object.__koiGeneration = generation;
      return object;
    };
    gl[`delete${kind}`] = function (object) {
      if (!object || (object.__koiGeneration || 0) === generation) remove.call(gl, object);
    };
  }
  const onLost = () => generation++;
  canvas.addEventListener('webglcontextlost', onLost);
  return () => {
    canvas.removeEventListener('webglcontextlost', onLost);
    for (const kind of saved) {
      delete gl[`create${kind}`]; // back to the prototype's own methods
      delete gl[`delete${kind}`];
    }
  };
}

/**
 * frame: the element that stands for the pond on the page. It is laid out for the whole window and
 *        then scaled into its place here; it takes the pointers.
 * canvas: what everything is drawn on. It lies under the frame and covers the window: the pond
 *        fills the frame, and only its waves run on over the page around it.
 */
export function createPond({ frame, canvas }, overrides) {
  const params = readParams(overrides);

  const renderer = new THREE.WebGLRenderer({
    canvas,
    antialias: false, // anti-aliasing happens in our own multisampled targets
    alpha: true, // around the pond the page shows through
    depth: false,
    stencil: false,
    powerPreference: 'high-performance',
  });
  renderer.autoClear = false;
  renderer.toneMapping = THREE.NoToneMapping;
  renderer.outputColorSpace = THREE.LinearSRGBColorSpace; // the post pass encodes sRGB itself

  const gl = renderer.getContext();
  if (!gl.getExtension('EXT_color_buffer_float') && !gl.getExtension('EXT_color_buffer_half_float')) {
    renderer.dispose();
    throw new Error('This browser cannot render to floating-point textures, which the water simulation needs.');
  }
  const unguardDeletes = guardStaleDeletes(gl, canvas);

  // (probing binds a framebuffer behind three's back, hence the resetState after each new probe)
  const msaaProbed = new Map();
  const msaaSupported = (samples) => {
    if (!(samples > 0)) return true;
    if (!msaaProbed.has(samples)) {
      msaaProbed.set(samples, probeMsaaHalfFloat(gl, samples));
      renderer.resetState();
    }
    return msaaProbed.get(samples);
  };

  const tier = pickTier(params, gl);
  const quality = { tier, renderScale: 1, ...TIERS[tier] };
  if (!msaaSupported(quality.msaa)) quality.msaa = 0;

  const camera = new THREE.PerspectiveCamera(40, 1, 1, 60);
  camera.rotation.set(-Math.PI / 2, 0, 0); // straight down; screen-up is world -Z
  camera.matrixAutoUpdate = true;

  const ctx = {
    renderer,
    frame,
    canvas,
    params,
    quality,
    CONFIG,
    U,
    events: new Events(),
    rng: new Rng(params.seed),
    camera,
    scenes: {
      shadow: new THREE.Scene(), // shadow casters (see water/shadows.js)
      underwater: new THREE.Scene(), // everything below the surface
      above: new THREE.Scene(), // the water sheet + everything on or above it
    },
    view: {}, // filled by layout()
    time: 0,
    paused: params.paused, // nothing moves while this is set; ctx.setPaused(on) changes it (see setPaused())
    stats: { fps: 60, frameMs: 16.7, frames: 0 }, // frames: how many the loop has drawn so far
    /** Pointer state, maintained by the input module. nx/ny: -1..1 across the screen. */
    pointer: { x: 0, z: 0, nx: 0, ny: 0, inside: false, down: false },
    /** Pond floor height (world y) under a world xz position; replaced by the floor module. */
    floorHeightAt: () => -CONFIG.pond.depth,
    /** CSS pixel (of the pond at its full size) → world position on the water surface. */
    screenToWorld(px, py, out = {}) {
      const v = ctx.view;
      out.x = (px / v.cssW - 0.5) * v.w;
      out.z = (py / v.cssH - 0.5) * v.h;
      return out;
    },
    /** World position → CSS pixel of the pond at its full size (accounts for perspective + parallax). */
    worldToScreen(x, y, z, out = {}) {
      _v4.set(x, y, z, 1).applyMatrix4(camera.matrixWorldInverse).applyMatrix4(camera.projectionMatrix);
      out.x = (_v4.x / _v4.w * 0.5 + 0.5) * ctx.view.cssW;
      out.y = (1 - (_v4.y / _v4.w * 0.5 + 0.5)) * ctx.view.cssH;
      return out;
    },
    /**
     * Change the quality tier / render scale and rebuild the render targets.
     * e.g. ctx.setQuality({ renderScale: 0.8 }), ctx.setQuality({ tier: 'medium' }), ctx.setQuality({ bloom: false })
     * Emits 'quality'. Fields: tier, renderScale (0.5–1), maxPixelRatio, maxPixels, texel, simMax,
     * causticScale, shadowSize, msaa (0 | 2 | 4), bloom.
     */
    setQuality(patch) {
      setQuality(patch);
    },
    /** Can this GPU multisample the (half-float) scene with this many samples? */
    msaaSupported,
    /** How many koi the pond starts with. */
    defaultFishCount() {
      return CONFIG.fish.start;
    },
  };
  const _v4 = new THREE.Vector4();

  // --- water core --------------------------------------------------------------------------
  const water = (ctx.water = new Ripples(ctx));
  const caustics = (ctx.caustics = new Caustics(ctx));
  const shadows = (ctx.shadows = new ShadowMask(ctx));
  const surface = (ctx.surface = new WaterSurface(ctx));
  const beyond = (ctx.beyond = new Beyond(ctx));
  surface.material.uniforms.uDebug.value = DEBUG_VIEWS[params.debug] || 0;

  let underTarget = null;
  let sceneTarget = null;

  function makeTargets() {
    const { pw, ph } = ctx.view;
    if (underTarget) {
      underTarget.depthTexture.dispose();
      underTarget.dispose();
      sceneTarget.dispose();
    }
    const base = {
      type: THREE.HalfFloatType,
      format: THREE.RGBAFormat,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      generateMipmaps: false,
      depthBuffer: true,
      stencilBuffer: false,
      samples: quality.msaa,
    };
    underTarget = new THREE.WebGLRenderTarget(pw, ph, { ...base, depthTexture: new THREE.DepthTexture(pw, ph) });
    // (Nothing ever reads this target's depth, so it is not resolved along with the colour.)
    sceneTarget = new THREE.WebGLRenderTarget(pw, ph, { ...base, resolveDepthBuffer: false });
    ctx.targets = { under: underTarget, scene: sceneTarget };
  }

  // --- modules -----------------------------------------------------------------------------
  // Layout must exist before modules are created (they read ctx.view), so compute it first.
  const modules = [];
  const camOffset = { x: 0, z: 0 }; // sideways camera travel (parallax)
  let resizeQueued = false;
  computeView();

  const floor = (ctx.floor = createFloor(ctx));
  const flora = (ctx.flora = createFlora(ctx));
  const audio = (ctx.audio = createAudio(ctx));
  const fx = (ctx.fx = createFx(ctx));
  const school = (ctx.school = createSchool(ctx));
  const wakes = (ctx.wakes = createWakes(ctx));
  const koi = (ctx.koi = createKoiRenderer(ctx));
  const post = (ctx.post = createPost(ctx));
  const input = (ctx.input = createInput(ctx));
  const hud = (ctx.hud = createHud(ctx));
  modules.push(input, school, wakes, koi, floor, flora, fx, audio, hud, post);

  if (resizeQueued) {
    // A module changed the quality while it was being created (the quality manager starting
    // from the rung this device settled on last time): size everything for that.
    resizeQueued = false;
    computeView();
  }
  applyView();

  // --- layout ------------------------------------------------------------------------------
  /**
   * How much of the window the pond is shown in, each way: CONFIG.view.scale of its width and its
   * height, CONFIG.view.wide times that of the width and CONFIG.view.tall times that of the height,
   * never more than all of either. → { across, down, wide, tall }, `wide` and `tall` being how much
   * wider and taller than the window's own shape the pond then is.
   */
  function shares() {
    const V = CONFIG.view;
    const scale = V.scale > 0 ? Math.min(1, V.scale) : 1;
    const across = Math.min(1, scale * (V.wide > 0 ? V.wide : 1));
    const down = Math.min(1, scale * (V.tall > 0 ? V.tall : 1));
    return { across, down, wide: across / scale, tall: down / scale };
  }

  /**
   * Where the pond is on the page, in CSS pixels. It is always laid out and drawn for the whole
   * window, as much wider and taller as shares() says; with CONFIG.view.scale below 1 the finished
   * picture is only shown smaller, CONFIG.view.lift above the middle of the page (the controls are
   * below it), with its edges on whole screen pixels so that it stays crisp. → { box: the pond,
   * page: the window }
   */
  function place(winW, winH) {
    const { across, down } = shares();
    if (across >= 1 && down >= 1) {
      frame.style.transform = '';
      return { box: { x: 0, y: 0, w: winW, h: winH }, page: { w: winW, h: winH } };
    }
    const dpr = window.devicePixelRatio || 1;
    const snap = (v) => Math.round(v * dpr) / dpr;
    const style = getComputedStyle(frame);
    const fullW = parseFloat(style.width) || winW; // (winW and winH are whole numbers, the real size need not be)
    const fullH = parseFloat(style.height) || winH;
    const w = Math.max(1 / dpr, snap(fullW * across));
    const h = Math.max(1 / dpr, snap(fullH * down));
    const x = snap((fullW - w) / 2);
    const room = (fullH - h) / 2; // above it, if it sat right in the middle
    const y = snap(Math.max(Math.min(room, 16), room - CONFIG.view.lift)); // (low windows: not quite so far)
    // (scaled about its centre, so it keeps its place while the window is being dragged larger)
    frame.style.transform = `matrix(${w / fullW}, 0, 0, ${h / fullH}, ${x - (fullW - w) / 2}, ${y - (fullH - h) / 2})`;
    return { box: { x, y, w, h }, page: { w: fullW, h: fullH } };
  }

  /**
   * Size the canvas and lay it over the window. The pond's picture takes pw × ph of its pixels and
   * lies exactly in the frame; from there the canvas runs on, pixel for pixel, to the edges of the
   * window (and up to a pixel past them). → { w, h: the canvas, x, y: the pond's corner on it, pw, ph }
   */
  function spread(box, page, pw, ph) {
    const kx = pw / box.w; // pixels of the canvas per CSS pixel
    const ky = ph / box.h;
    const run = (css, k) => Math.max(0, Math.ceil(css * k - 0.02));
    const x = run(box.x, kx);
    const y = run(box.y, ky);
    const w = x + pw + run(page.w - box.x - box.w, kx);
    const h = y + ph + run(page.h - box.y - box.h, ky);
    renderer.setSize(w, h, false);
    // (In CSS it is as large as the window plus that bit, not a fixed size: so it goes along with
    // the frame while the window is being dragged to a new size, and the two do not come apart.)
    const n = (v) => +v.toFixed(5);
    const above = (page.h - box.h) / 2 - box.y; // how far the pond sits above the middle
    const style = canvas.style;
    style.left = `${n(box.x - x / kx)}px`;
    style.width = `calc(100vw + ${n(w / kx - page.w)}px)`;
    for (const tall of ['100vh', '100dvh']) { // (a browser that does not know the second stays with the first)
      style.top = `calc((${tall} - ${n(page.h)}px) * ${n(above / page.h)} + ${n(box.y - y / ky)}px)`;
      style.height = `calc(${tall} + ${n(h / ky - page.h)}px)`;
    }
    return { w, h, x, y, pw, ph };
  }

  function computeView() {
    const V = CONFIG.view;
    const C = CONFIG.camera;
    const winW = Math.max(1, frame.clientWidth || window.innerWidth);
    const winH = Math.max(1, frame.clientHeight || window.innerHeight);
    const short = Math.min(winW, winH); // (the window sets how large everything is, the koi too)
    const shortUnits = params.zoom > 0 ? short / (V.pxPerUnit * params.zoom) : clamp(short / V.pxPerUnit, V.minShort, V.maxShort);
    const unitsPerPx = shortUnits / short;
    const { wide, tall } = shares();
    const cssW = winW * wide; // …and the pond is laid out as much wider and taller than it as it is shown
    const cssH = winH * tall;
    const w = cssW * unitsPerPx;
    const h = cssH * unitsPerPx;

    let pr = Math.min(window.devicePixelRatio || 1, quality.maxPixelRatio) * quality.renderScale;
    if (cssW * cssH * pr * pr > quality.maxPixels) pr = Math.sqrt(quality.maxPixels / (cssW * cssH));
    const pw = Math.max(1, Math.floor(cssW * pr));
    const ph = Math.max(1, Math.floor(cssH * pr));
    // The canvas never has more pixels than the screen shows of it: the last pass averages the
    // pond's picture down to that size (see fx/post.js).
    const { box, page } = place(winW, winH);
    const dpr = window.devicePixelRatio || 1;
    const sheet = spread(box, page, Math.min(pw, Math.max(1, Math.round(box.w * dpr))), Math.min(ph, Math.max(1, Math.round(box.h * dpr))));
    // The stretch of water the whole canvas looks down on: the pond, and the page around it.
    const open = {
      x0: -w / 2 - (sheet.x * w) / sheet.pw,
      z0: -h / 2 - (sheet.y * h) / sheet.ph,
      w: (sheet.w * w) / sheet.pw,
      h: (sheet.h * h) / sheet.ph,
    };

    const margin = V.margin;
    const domain = { x0: -w / 2 - margin, z0: -h / 2 - margin, w: w + margin * 2, h: h + margin * 2 };
    const long = Math.max(domain.w, domain.h);
    const simLong = clamp(Math.round(long / quality.texel), 256, quality.simMax);
    const simW = Math.max(64, Math.round((simLong * domain.w) / long));
    const simH = Math.max(64, Math.round((simLong * domain.h) / long));
    // (When zoomed in for inspection, keep the camera at its normal distance so perspective is unchanged.)
    const refShort = params.zoom > 0 ? clamp(short / V.pxPerUnit, V.minShort, V.maxShort) : shortUnits;
    // (The window's own shape, not the widened or heightened pond's: a wider or taller pond only shows
    // more water, seen from where the camera always was, so koi in the air and deep down look just as
    // they did.)
    const camH = Math.max(C.heightShort * refShort, (C.heightLong * Math.max(winW, winH) * unitsPerPx * refShort) / shortUnits);

    // The waves run on past the frame, so their grid does too, cell by cell, under all of the page
    // and on to where they are soaked up, out of sight (water/ripples.js).
    const dx = domain.w / simW;
    const dz = domain.h / simH;
    const seen = open.w > w || open.h > h ? watersAbove(open, camH) : open;
    const pad = (room, d) => Math.max(0, Math.ceil((room + CONFIG.beyond.soak) / d));
    const padX = pad(domain.x0 - seen.x0, dx);
    const padZ = pad(domain.z0 - seen.z0, dz);
    const nx = padX + simW + pad(seen.x0 + seen.w - domain.x0 - domain.w, dx);
    const nz = padZ + simH + pad(seen.z0 + seen.h - domain.z0 - domain.h, dz);
    const grid = { nx, nz, padX, padZ, x0: domain.x0 - padX * dx, z0: domain.z0 - padZ * dz, w: nx * dx, h: nz * dz };

    Object.assign(ctx.view, {
      cssW, cssH, // size the pond is laid out for, in CSS pixels: the whole window, shares().wide times as
      // wide and shares().tall times as tall (CONFIG.view.wide and .tall, unless that would make the pond
      // wider or taller than the window)
      page, // the window itself { w, h }
      box, // …and where the pond is shown on it { x, y, w, h }
      sheet, // the canvas, in its own pixels { w, h }, and the pond on it { x, y, pw, ph }
      pixelRatio: pr,
      pw, ph, // size it is drawn at, in pixels
      w, h, halfW: w / 2, halfH: h / 2, // visible water rectangle (world units), centred on the origin
      unitsPerPx,
      aspect: w / h,
      camH, // camera height above the water
      dropHeight: Math.min(7.5, camH - 2.5), // where falling koi start
      margin,
      domain, // the pond's own water: visible + margin, what light and shadow are worked out for { x0, z0, w, h }
      simW, simH, // …in cells of the simulation
      open, // the stretch of water under the whole canvas { x0, z0, w, h }
      grid, // all the simulated water { nx, nz cells, x0, z0, w, h }; the pond's own starts at cell (padX, padZ)
    });
    U.uDomain.value.set(domain.x0, domain.z0, 1 / domain.w, 1 / domain.h);
  }

  function applyView() {
    makeTargets();
    water.resize(ctx.view);
    caustics.resize(ctx.view);
    shadows.resize(ctx.view);
    surface.resize(ctx.view);
    beyond.resize(ctx.view);
    for (const m of modules) if (m && m.resize) m.resize(ctx.view);
    updateCamera(0);
    ctx.events.emit('resize', ctx.view);
  }

  function layout() {
    computeView();
    applyView();
  }

  // --- camera: straight down, off-axis so the water plane stays glued to the screen ----------
  function updateCamera(dt) {
    const v = ctx.view;
    const t = ctx.time;
    let tx = 0;
    let tz = 0;
    if (params.parallax) {
      // A slow idle drift plus a lean toward the pointer: layers at different depths slide
      // against each other, which is most of what makes the pond read as deep.
      tx = Math.sin(t * 0.11) * 0.2 + Math.sin(t * 0.047 + 1.3) * 0.1;
      tz = Math.cos(t * 0.09 + 0.7) * 0.18 + Math.sin(t * 0.061) * 0.09;
      if (ctx.pointer.inside) {
        tx += ctx.pointer.nx * 0.7;
        tz += ctx.pointer.ny * 0.7;
      }
      tx *= CONFIG.camera.parallax;
      tz *= CONFIG.camera.parallax;
    }
    const k = dt > 0 ? damp(1.4, dt) : 1;
    camOffset.x += (tx - camOffset.x) * k;
    camOffset.z += (tz - camOffset.z) * k;

    const H = v.camH;
    const near = Math.max(0.5, H - CONFIG.camera.airClearance);
    const far = H + CONFIG.pond.depth + 3;
    camera.position.set(camOffset.x, H, camOffset.z);
    camera.near = near;
    camera.far = far;
    const s = near / H;
    camera.projectionMatrix.makePerspective(
      (-v.halfW - camOffset.x) * s,
      (v.halfW - camOffset.x) * s,
      (v.halfH + camOffset.z) * s,
      (-v.halfH + camOffset.z) * s,
      near,
      far,
    );
    camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert();
    camera.updateMatrixWorld(true);
  }

  // --- frame -------------------------------------------------------------------------------
  function update(dt) {
    ctx.time += dt;
    U.uTime.value = ctx.time;
    for (const m of modules) if (m && m.update) m.update(dt, ctx.time);
    updateCamera(dt);
    water.step(dt);
  }

  const deepColor = new THREE.Color().setRGB(0.02, 0.2, 0.22);
  function render() {
    caustics.render();
    shadows.render();

    renderer.setRenderTarget(underTarget);
    renderer.setClearColor(deepColor, 1);
    renderer.clear(true, true, false);
    renderer.render(ctx.scenes.underwater, camera);

    surface.update(underTarget, camera);
    renderer.setRenderTarget(sceneTarget);
    renderer.clear(true, true, false);
    renderer.render(ctx.scenes.above, camera);

    beyond.render();
    post.render(sceneTarget);
  }

  function setQuality(patch) {
    patch = { ...patch };
    if ('tier' in patch) {
      const name = tierName(patch.tier);
      if (name) Object.assign(quality, TIERS[name], { tier: name });
      delete patch.tier; // (a name that is no tier changes nothing)
    }
    Object.assign(quality, patch);
    if (!msaaSupported(quality.msaa)) quality.msaa = 0;
    resizeQueued = true; // rebuilt at the start of the next frame, never in the middle of one
    ctx.events.emit('quality', quality);
  }

  let raf = 0;
  let last = 0;
  let running = false;
  let lastLayout = -1e9;
  let contextLost = false;

  /**
   * Stop the pond where it is (true) or set it going again (false): the HUD's Pause / Play,
   * pond.pause() / resume(), ?pause=1. A paused pond is still drawn, and laid out anew when the
   * window changes, but nothing in it moves. Says 'pause' { paused } when that changes.
   */
  function setPaused(on) {
    on = !!on;
    if (on === ctx.paused) return;
    ctx.paused = on;
    ctx.events.emit('pause', { paused: on });
  }
  ctx.setPaused = setPaused;

  function tick(now) {
    raf = requestAnimationFrame(tick);
    let dt = (now - last) / 1000;
    last = now;
    if (!(dt > 0)) dt = 1 / 60;
    ctx.stats.frameMs += (dt * 1000 - ctx.stats.frameMs) * 0.05;
    ctx.stats.fps = 1000 / ctx.stats.frameMs;
    dt = Math.min(dt, 1 / 20); // never simulate more than 50 ms at once (tab switches, hitches)
    if (contextLost) return;
    // Re-layout rebuilds render targets and baked textures, so while a window is being dragged
    // to a new size it happens a few times a second, not every frame.
    if (resizeQueued && now - lastLayout > 160) {
      resizeQueued = false;
      lastLayout = now;
      layout();
    }
    if (!ctx.paused) update(dt * params.speed);
    render();
    ctx.stats.frames++;
  }

  // start()/stop() are the host's wish; a hidden tab only suspends the loop and gives it back
  // when the tab returns - but never restarts a pond the host has stopped (e.g. after an error).
  let wanted = false;

  function run() {
    if (running) return;
    running = true;
    last = performance.now();
    raf = requestAnimationFrame(tick);
  }

  function halt() {
    running = false;
    cancelAnimationFrame(raf);
  }

  function start() {
    wanted = true;
    if (!document.hidden) run();
  }

  function stop() {
    wanted = false;
    halt();
  }

  const onResize = () => {
    resizeQueued = true;
  };
  window.addEventListener('resize', onResize);
  window.addEventListener('orientationchange', onResize);
  const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(onResize) : null;
  if (observer) observer.observe(frame);

  // The device pixel ratio can change with no resize at all (the window is dragged to a monitor
  // with another scale). A media query on the current ratio fires exactly once when it stops
  // being true, so it is re-armed for the new ratio each time.
  let dprQuery = null;
  const onDpr = () => {
    resizeQueued = true;
    watchDpr();
  };
  function watchDpr() {
    if (dprQuery) dprQuery.removeEventListener('change', onDpr);
    dprQuery = null;
    if (!window.matchMedia) return;
    const mq = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
    if (!mq || !mq.addEventListener) return;
    mq.addEventListener('change', onDpr);
    dprQuery = mq;
  }
  watchDpr();

  const onVisibility = () => {
    if (document.hidden) halt();
    else if (wanted) run();
  };
  document.addEventListener('visibilitychange', onVisibility);

  // A lost GPU context (driver reset, too many tabs, a phone coming back from sleep) is survivable:
  // three re-creates its resources, the water starts calm again, modules re-bake what they baked.
  const onContextLost = (e) => {
    e.preventDefault();
    contextLost = true;
  };
  const onContextRestored = () => {
    contextLost = false;
    resizeQueued = true;
    lastLayout = -1e9;
    ctx.events.emit('contextrestored');
  };
  canvas.addEventListener('webglcontextlost', onContextLost);
  canvas.addEventListener('webglcontextrestored', onContextRestored);

  const pond = {
    ctx,
    ready: true,
    start,
    stop,
    layout,
    get paused() {
      return ctx.paused;
    },
    pause() {
      setPaused(true);
    },
    resume() {
      setPaused(false);
    },
    /** Simulate `seconds` of pond time right now in fixed steps (deterministic; for tests). */
    advance(seconds, step = 1 / 60) {
      const n = Math.max(1, Math.round(seconds / step));
      for (let i = 0; i < n; i++) update(step);
      render();
    },
    /** Change quality tier or render scale and rebuild targets. */
    setQuality,
    setDebug(name) {
      surface.material.uniforms.uDebug.value = DEBUG_VIEWS[name] || 0;
    },
    /** Drop a koi from the sky (world coordinates; defaults to a random spot). */
    dropKoi(x, z) {
      ctx.events.emit('koi:add', { x, z });
    },
    /** Poke the water. */
    ripple(x, z, strength = 1) {
      water.drop(x, z, 0.22, -0.035 * strength);
    },
    dispose() {
      stop();
      window.removeEventListener('resize', onResize);
      window.removeEventListener('orientationchange', onResize);
      document.removeEventListener('visibilitychange', onVisibility);
      canvas.removeEventListener('webglcontextlost', onContextLost);
      canvas.removeEventListener('webglcontextrestored', onContextRestored);
      if (observer) observer.disconnect();
      if (dprQuery) dprQuery.removeEventListener('change', onDpr);
      for (const m of modules) if (m && m.dispose) m.dispose();
      water.dispose();
      caustics.dispose();
      shadows.dispose();
      surface.dispose();
      beyond.dispose();
      if (underTarget) {
        underTarget.depthTexture.dispose();
        underTarget.dispose();
        sceneTarget.dispose();
      }
      renderer.dispose();
      unguardDeletes();
    },
  };

  return pond;
}
