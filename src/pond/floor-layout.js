// Pond floor – terrain shape and prop layout (pure CPU, no rendering).
//
//   terrain.ground(x, z)     analytic height of the bare sand: a shallow bowl + soft dunes
//   terrain.heightAt(x, z)   ground + smooth bumps over the 3D rocks (what the koi steer by)
//   terrain.layout(view)     places every rock and plant for the current view
//
// LAYOUT IDEA
//   Everything is positioned in "frame" coordinates: the rectangle of floor the camera can see
//   when it is centred (the visible water rectangle pushed out by perspective). Corners get a
//   boulder pile, edges get stone groups, the middle stays open for the koi.
//   Each group is a *slot* with its own fixed random stream, so the layout is a pure, continuous
//   function of the view size: resizing the window slides and scales groups smoothly instead of
//   re-rolling them (slots along an edge fade in by growing from nothing as the edge gets longer).

import { CONFIG } from '../core/config.js';
import { Rng, clamp, lerp, smoothstep } from '../core/rng.js';

const TAU = Math.PI * 2;
const TOP_LIMIT = -0.72; // no rock rises above this (world y)
const PLANT_TOP = -0.5; // …and no plant tip above this

export const PLANT = { RIBBON: 0, FROND: 1, PAD: 2 };

// Linear albedo families for the 3D river stones (they are seen through 1–3 units of water).
const ROCK_FAMILIES = [
  [0.25, 0.245, 0.23], // warm grey granite
  [0.15, 0.18, 0.24], // blue slate
  [0.38, 0.28, 0.15], // sandstone
  [0.4, 0.2, 0.1], // terracotta
  [0.175, 0.175, 0.185], // basalt
  [0.39, 0.37, 0.3], // pale limestone
  [0.3, 0.22, 0.14], // brown river stone
];

const BUMP_STRIDE = 8;

export function createTerrain(rng) {
  const ph = [];
  for (let i = 0; i < 8; i++) ph.push(rng.range(0, TAU));

  // Slot seeds are rolled once, in a fixed order, so every view size sees the same pond.
  const seeds = {
    corners: [rng.int(1, 1e9), rng.int(1, 1e9), rng.int(1, 1e9), rng.int(1, 1e9)],
    edges: [],
    accents: [],
    scatter: rng.int(1, 1e9),
    meadow: rng.int(1, 1e9),
  };
  for (let e = 0; e < 4; e++) {
    const list = [];
    for (let k = 0; k < 7; k++) list.push(rng.int(1, 1e9));
    seeds.edges.push(list);
  }
  for (let k = 0; k < 8; k++) seeds.accents.push(rng.int(1, 1e9));
  const accentSpin = rng.range(0, TAU);

  const frame = { FW: 8.4, FH: 4.7, invW: 1 / 8.4, invH: 1 / 4.7, sizeK: 1, floorScale: 1.24 };
  let bumps = new Float32Array(64 * BUMP_STRIDE);
  let bumpCount = 0;

  const BASE = -2.98;
  const RISE = 0.52;

  /** Bare sand height: a bowl that is deepest in the middle plus gentle dunes. */
  function ground(x, z) {
    const u = x * frame.invW;
    const v = z * frame.invH;
    const r2 = u * u + v * v;
    const r4 = r2 * r2;
    const bowl = r4 / (r4 + 0.32);
    const dunes =
      0.055 * Math.sin(0.83 * x + 1.1 * Math.sin(0.41 * z + ph[0]) + ph[1]) +
      0.045 * Math.sin(0.64 * z - 0.9 * Math.sin(0.52 * x + ph[2]) + ph[3]) +
      0.028 * Math.sin(1.57 * x + 1.21 * z + ph[4]) * Math.sin(1.13 * z - 0.71 * x + ph[5]);
    return BASE + RISE * bowl + dunes;
  }

  /** Floor height including the rocks as smooth, slightly oversized bumps. */
  function heightAt(x, z) {
    let sum = 0;
    for (let i = 0, o = 0; i < bumpCount; i++, o += BUMP_STRIDE) {
      const dx = x - bumps[o];
      const dz = z - bumps[o + 1];
      const ext = bumps[o + 7];
      if (dx > ext || dx < -ext || dz > ext || dz < -ext) continue;
      const c = bumps[o + 2];
      const s = bumps[o + 3];
      const lx = (c * dx + s * dz) * bumps[o + 4];
      const lz = (c * dz - s * dx) * bumps[o + 5];
      const d2 = lx * lx + lz * lz;
      if (d2 >= 1) continue;
      const t = 1 - d2;
      const h = (bumps[o + 6] * 1.15 * t * t) / (t + 0.15);
      const h2 = h * h;
      sum += h2 * h2;
    }
    const g = ground(x, z);
    return sum > 0 ? g + Math.sqrt(Math.sqrt(sum)) : g;
  }

  // -------------------------------------------------------------------------------------------
  // Layout
  // -------------------------------------------------------------------------------------------
  const out = { rocks: [], plants: [], beds: [], frame };

  function setFrame(view) {
    const depth = CONFIG.pond.depth;
    const s = (view.camH + depth) / view.camH; // how much further the floor reaches than the surface
    frame.floorScale = s;
    frame.FW = view.halfW * s;
    frame.FH = view.halfH * s;
    frame.invW = 1 / frame.FW;
    frame.invH = 1 / frame.FH;
    const short = Math.min(frame.FW, frame.FH);
    frame.sizeK = clamp(Math.pow(short / 4.7, 0.75), 0.36, 1.18);
  }

  /**
   * One river stone. r: mean footprint radius, flat: height / radius, embed: how far the centre
   * sits above (+) or below (-) the sand as a fraction of the height.
   */
  function addRock(x, z, r, o) {
    if (r < 0.035) return null;
    const aspect = o.aspect ?? 0.8;
    let sx = r / Math.sqrt(aspect);
    let sz = r * Math.sqrt(aspect);
    let sy = r * (o.flat ?? 0.6);
    const embed = o.embed ?? 0;
    const g = ground(x, z);
    // Keep the top under the limit (the tallest stones stop about 0.7 below the surface).
    const limit = (o.topLimit ?? TOP_LIMIT) - g;
    if (sy * (1 + embed) * 1.08 > limit) sy = limit / ((1 + embed) * 1.08);
    const e = 0.06;
    const gx = (ground(x + e, z) - ground(x - e, z)) / (2 * e);
    const gz = (ground(x, z + e) - ground(x, z - e)) / (2 * e);
    // Flat stones must not tip their rim out of the sand.
    const tiltMax = Math.min(0.2, (0.22 * sy) / Math.max(sx, sz) + 0.02);
    const rock = {
      x, z,
      y: g + sy * embed,
      sx, sy, sz,
      yaw: o.yaw ?? 0,
      tiltX: (o.tiltX ?? 0) * tiltMax,
      tiltZ: (o.tiltZ ?? 0) * tiltMax,
      seed: o.seed ?? 1,
      color: o.color,
      moss: o.moss ?? 0,
      ground: g, gx, gz,
      r,
      top: sy * (1 + embed), // height of the summit above the sand
    };
    out.rocks.push(rock);
    return rock;
  }

  function rockColor(rnd, family, spread = 0.1) {
    const f = ROCK_FAMILIES[family % ROCK_FAMILIES.length];
    const k = 1 + rnd.range(-spread, spread);
    const w = rnd.range(-0.03, 0.03);
    return [clamp(f[0] * k + w, 0.06, 0.6), clamp(f[1] * k, 0.06, 0.6), clamp(f[2] * k - w, 0.06, 0.6)];
  }

  // --- plants ------------------------------------------------------------------------------
  // Every plant part is one instance of a bendy strip: it leaves the root at angle th0 from the
  // vertical in direction az and curls over by kappa radians along its length.
  function tipHeight(len, th0, kappa) {
    // highest point of the arc above the root
    const end = th0 + kappa;
    const peak = end > Math.PI / 2 ? Math.PI / 2 : end;
    return Math.abs(kappa) > 1e-3 ? (len * (Math.sin(peak) - Math.sin(th0))) / kappa : len * Math.cos(th0);
  }

  function addPart(type, x, y, z, az, len, hw, th0, kappa, phase, hue, extra, tone, lo = false) {
    // Shorten anything that would reach the surface.
    const room = PLANT_TOP - y;
    const tip = tipHeight(len, th0, kappa);
    if (tip > room) len *= Math.max(0.2, room / tip);
    out.plants.push({ type, x, y, z, az, len, hw, th0, kappa, phase, hue, extra, tone, lo });
  }

  /** A fountain of ribbon grass (vallisneria). */
  function addGrass(rnd, x, z, k, lean = null) {
    const y = ground(x, z) - 0.03;
    const n = Math.round(rnd.range(13, 20));
    const hue = rnd.float();
    const tall = rnd.range(0.95, 1.95) * k;
    for (let i = 0; i < n; i++) {
      const u = rnd.float();
      let az = (i / n) * TAU + rnd.range(-0.4, 0.4);
      if (lean !== null) az = lean + angleWrap(az - lean) * 0.7; // fan toward open water
      const len = tall * lerp(0.45, 1.05, u);
      const th0 = rnd.range(0.04, 0.28);
      const kappa = rnd.range(0.6, 1.35) * lerp(1.15, 0.85, u);
      const r0 = rnd.range(0, 0.06) * k;
      addPart(
        PLANT.RIBBON,
        x + Math.cos(az) * r0, y, z + Math.sin(az) * r0,
        az, len, rnd.range(0.024, 0.036) * lerp(0.9, 1.1, k) * clamp(k * 3, 0.15, 1),
        th0, kappa, rnd.range(0, TAU), hue + rnd.range(-0.1, 0.1), rnd.range(-0.9, 0.9), 0,
      );
    }
    out.beds.push({ x, z, r: 0.34 * k });
  }

  /** Small tuft of short hair grass – ground cover that ties stones to the sand. */
  function addTuft(rnd, x, z, k) {
    const y = ground(x, z) - 0.015;
    const n = Math.round(rnd.range(5, 8));
    const hue = rnd.float();
    for (let i = 0; i < n; i++) {
      const az = (i / n) * TAU + rnd.range(-0.5, 0.5);
      addPart(
        PLANT.RIBBON,
        x, y, z,
        az, rnd.range(0.16, 0.34) * k, rnd.range(0.022, 0.03) * clamp(k * 3, 0.15, 1),
        rnd.range(0.25, 0.7), rnd.range(0.5, 1.2), rnd.range(0, TAU), hue + rnd.range(-0.1, 0.1), rnd.range(-1, 1), 1, true,
      );
    }
    out.beds.push({ x, z, r: 0.16 * k });
  }

  /** A fern-like rosette of arching fronds. */
  function addFern(rnd, x, z, k, lean = null) {
    const y = ground(x, z) - 0.02;
    const n = Math.round(rnd.range(6, 9));
    const hue = rnd.float();
    const big = rnd.range(0.62, 1.05) * k;
    const spin = rnd.range(0, TAU);
    for (let i = 0; i < n; i++) {
      let az = spin + (i / n) * TAU + rnd.range(-0.22, 0.22);
      if (lean !== null) az = lean + angleWrap(az - lean) * 0.8;
      const u = rnd.float();
      const len = big * lerp(0.62, 1, u);
      addPart(
        PLANT.FROND,
        x, y, z,
        az, len, len * rnd.range(0.17, 0.215),
        rnd.range(0.35, 0.75), rnd.range(0.75, 1.25), rnd.range(0, TAU), hue + rnd.range(-0.06, 0.06), rnd.range(7, 10.99), 0,
      );
    }
    out.beds.push({ x, z, r: 0.3 * k });
  }

  /** A few young lily leaves on curving stems, still on their way up to the surface. */
  function addLily(rnd, x, z, k, lean = null, grow = 1) {
    const y = ground(x, z) - 0.03;
    const n = Math.round(rnd.range(3, 5));
    const hue = rnd.float();
    const spin = rnd.range(0, TAU);
    for (let i = 0; i < n; i++) {
      let az = spin + (i / n) * TAU + rnd.range(-0.4, 0.4);
      if (lean !== null) az = lean + angleWrap(az - lean) * 0.6;
      const len = rnd.range(0.75, 1.75) * lerp(0.7, 1, k) * grow;
      const th0 = rnd.range(0.12, 0.4);
      const kappa = rnd.range(0.25, 0.75);
      const phase = rnd.range(0, TAU);
      const leafHue = hue + rnd.range(-0.12, 0.12);
      const radius = rnd.range(0.2, 0.34) * lerp(0.75, 1, k) * grow;
      const before = out.plants.length;
      addPart(PLANT.RIBBON, x, y, z, az, len, 0.016, th0, kappa, phase, leafHue, 0, 2); // stem
      const stem = out.plants[before];
      // The leaf rides on the stem's tip: same curve parameters, the strip becomes a disc.
      out.plants.push({
        type: PLANT.PAD, x, y, z, az, len: stem.len, hw: radius, th0, kappa, phase, hue: leafHue,
        extra: rnd.range(-0.28, 0.28), tone: rnd.range(0, TAU), lo: false,
      });
    }
    out.beds.push({ x, z, r: 0.26 * k * grow });
  }

  function angleWrap(a) {
    a %= TAU;
    if (a > Math.PI) a -= TAU;
    else if (a < -Math.PI) a += TAU;
    return a;
  }

  // --- groups ------------------------------------------------------------------------------
  /**
   * A pile: one main stone with companions leaning against it, small stones spilling toward the
   * open water and plants growing out of the gaps.
   * inward: angle (radians) from the pile toward the middle of the pond.
   */
  function pile(rnd, cx, cz, inward, k, kind, grow = 1, tall = 1) {
    const kg = k * grow; // a slot that is just appearing grows from nothing: stones and plants alike
    const family = rnd.int(0, ROCK_FAMILIES.length - 1);
    const alt = (family + rnd.int(1, 3)) % ROCK_FAMILIES.length;
    const mossy = rnd.float() < 0.55 ? rnd.range(0.45, 1) : rnd.range(0, 0.2);

    let R;
    let flat;
    let embed;
    let nMid;
    let nSmall;
    if (kind === 'boulder') {
      R = rnd.range(1.0, 1.42) * kg;
      flat = rnd.range(1.15, 1.75) * tall;
      embed = rnd.range(-0.22, -0.05);
      nMid = rnd.int(2, 4);
      nSmall = rnd.int(5, 8);
    } else if (kind === 'stone') {
      R = rnd.range(0.46, 0.8) * kg;
      flat = rnd.range(0.6, 1.0);
      embed = rnd.range(-0.12, 0.08);
      nMid = rnd.int(1, 2);
      nSmall = rnd.int(3, 6);
    } else {
      // accent: low and flat so koi glide right over it
      R = rnd.range(0.3, 0.5) * kg;
      flat = rnd.range(0.34, 0.55);
      embed = rnd.range(-0.05, 0.12);
      nMid = rnd.int(0, 1);
      nSmall = rnd.int(2, 4);
    }

    const main = addRock(cx, cz, R, {
      aspect: rnd.range(0.62, 0.95), flat, embed,
      yaw: rnd.range(0, TAU), tiltX: rnd.range(-1, 1), tiltZ: rnd.range(-1, 1),
      seed: rnd.range(1, 90), color: rockColor(rnd, family, 0.06), moss: mossy * rnd.range(0.7, 1),
    });

    // Companions: half-size stones leaning on the main one, mostly on the pond side.
    const companions = [];
    for (let i = 0; i < nMid; i++) {
      const a = inward + rnd.range(-1.9, 1.9);
      const r = R * rnd.range(0.34, 0.58) * (kind === 'boulder' ? 1 : 1.15);
      const d = R * rnd.range(0.78, 1.0) + r * rnd.range(0.45, 0.8);
      const x = cx + Math.cos(a) * d;
      const z = cz + Math.sin(a) * d;
      companions.push({ a, x, z, r });
      addRock(x, z, r, {
        aspect: rnd.range(0.6, 0.95), flat: rnd.range(0.55, 0.95), embed: rnd.range(-0.1, 0.1),
        yaw: rnd.range(0, TAU), tiltX: rnd.range(-1, 1), tiltZ: rnd.range(-1, 1),
        seed: rnd.range(1, 90), color: rockColor(rnd, rnd.float() < 0.7 ? family : alt, 0.12),
        moss: mossy * rnd.range(0.3, 1),
      });
    }

    // Spill: small stones scattered around, thinning out with distance.
    for (let i = 0; i < nSmall; i++) {
      const a = inward + rnd.range(-2.6, 2.6);
      const r = rnd.range(0.085, 0.24) * lerp(0.75, 1, k) * grow;
      const d = R * rnd.range(0.95, 1.25) + rnd.range(0.05, 1.0) * kg + r;
      addRock(cx + Math.cos(a) * d, cz + Math.sin(a) * d, r, {
        aspect: rnd.range(0.55, 0.98), flat: rnd.range(0.5, 0.85), embed: rnd.range(0.0, 0.22),
        yaw: rnd.range(0, TAU), tiltX: rnd.range(-1, 1), tiltZ: rnd.range(-1, 1),
        seed: rnd.range(1, 90), color: rockColor(rnd, rnd.float() < 0.5 ? family : rnd.int(0, 6), 0.16),
        moss: mossy * rnd.range(0, 0.6),
      });
    }

    // Plants: tucked against the main stone on the pond-facing side.
    const spot = (spread, gap) => {
      const a = inward + rnd.range(-spread, spread);
      const d = (main ? Math.min(main.sx, main.sz) : R) * rnd.range(0.86, 1.0) + gap * grow;
      return { a, x: cx + Math.cos(a) * d, z: cz + Math.sin(a) * d };
    };
    const kFull = lerp(0.7, 1, k);
    const kp = kFull * grow;
    if (kind === 'boulder') {
      let s = spot(1.5, 0.12);
      addGrass(rnd, s.x, s.z, kp * rnd.range(0.9, 1.1), s.a);
      s = spot(1.7, 0.1);
      addFern(rnd, s.x, s.z, kp * rnd.range(0.9, 1.15), s.a);
      if (rnd.float() < 0.75) {
        s = spot(1.3, 0.3);
        addLily(rnd, s.x, s.z, kFull, s.a, grow);
      }
      if (rnd.float() < 0.6) {
        s = spot(2.0, 0.1);
        addFern(rnd, s.x, s.z, kp * rnd.range(0.7, 0.95), s.a);
      }
      for (let i = 0; i < 4; i++) {
        s = spot(2.4, rnd.range(0.15, 0.9));
        addTuft(rnd, s.x, s.z, kp);
      }
    } else if (kind === 'stone') {
      const roll = rnd.float();
      let s = spot(1.6, 0.08);
      if (roll < 0.4) addFern(rnd, s.x, s.z, kp * rnd.range(0.75, 1.0), s.a);
      else if (roll < 0.75) addGrass(rnd, s.x, s.z, kp * rnd.range(0.6, 0.95), s.a);
      else addLily(rnd, s.x, s.z, kFull, s.a, grow);
      if (rnd.float() < 0.45) {
        s = spot(2.2, 0.1);
        addFern(rnd, s.x, s.z, kp * rnd.range(0.6, 0.85), s.a);
      }
      for (let i = 0; i < 3; i++) {
        s = spot(2.6, rnd.range(0.1, 0.7));
        addTuft(rnd, s.x, s.z, kp);
      }
    } else {
      for (let i = 0; i < 2; i++) {
        const s = spot(3.1, rnd.range(0.04, 0.3));
        addTuft(rnd, s.x, s.z, kp);
      }
      if (rnd.float() < 0.5) {
        const s = spot(3.1, 0.05);
        addFern(rnd, s.x, s.z, kp * rnd.range(0.5, 0.7), null);
      }
    }
  }

  // Positions along an edge: the middle first, then progressively filling the gaps.
  const EDGE_T = [0.5, 0.18, 0.82, 0.34, 0.66, 0.06, 0.94];

  function layout(view) {
    setFrame(view);
    out.rocks.length = 0;
    out.plants.length = 0;
    out.beds.length = 0;
    const { FW, FH, sizeK } = frame;
    const portrait = smoothstep(1.0, 1.35, FH / FW); // 0 landscape → 1 tall phone, blended in between

    // Corners: boulder piles, partly outside the picture.
    const signs = [[-1, -1], [1, -1], [-1, 1], [1, 1]];
    for (let i = 0; i < 4; i++) {
      const rnd = new Rng(seeds.corners[i]);
      const ax = rnd.range(0.86, 0.98);
      const az = rnd.range(0.84, 0.98);
      const k = sizeK * lerp(1, 0.82, portrait) * rnd.range(0.88, 1.1);
      const cx = signs[i][0] * FW * ax;
      const cz = signs[i][1] * FH * az;
      pile(rnd, cx, cz, Math.atan2(-cz, -cx), k, 'boulder', 1, lerp(1, 1.2, portrait));
    }

    // Edges: stone groups between the corner piles, more of them the longer the edge.
    // edge 0 = top, 1 = bottom, 2 = left, 3 = right
    for (let e = 0; e < 4; e++) {
      const horizontal = e < 2;
      const half = horizontal ? FW : FH;
      const free = (2 * half - 5.2 * sizeK) / sizeK; // room between the corner piles, in "rock units"
      const span = Math.max(0, half - 2.3 * sizeK);
      for (let kSlot = 0; kSlot < seeds.edges[e].length; kSlot++) {
        const need = 2.0 + 4.0 * kSlot;
        const grow = smoothstep(need, need + 2.2, free);
        if (grow < 0.04) continue;
        const rnd = new Rng(seeds.edges[e][kSlot]);
        let t = EDGE_T[kSlot] + rnd.range(-0.04, 0.04);
        if (e % 2 === 1) t = 1 - t; // opposite edges mirror the fill order, so the picture is not symmetric
        const along = (t * 2 - 1) * span;
        const out1 = rnd.range(0.9, 1.04) * (horizontal ? FH : FW) * (e % 2 === 0 ? -1 : 1);
        const cx = horizontal ? along : out1;
        const cz = horizontal ? out1 : along;
        const inward = Math.atan2(-cz * (horizontal ? 1 : 0.25), -cx * (horizontal ? 0.25 : 1));
        pile(rnd, cx, cz, inward, sizeK * rnd.range(0.85, 1.12), 'stone', grow);
      }
    }

    // Accents: a few low groups part-way in, to give the open sand some landmarks.
    const area = (4 * FW * FH) / (sizeK * sizeK);
    for (let kSlot = 0; kSlot < seeds.accents.length; kSlot++) {
      const need = 30 + 55 * kSlot;
      const grow = smoothstep(need, need + 28, area);
      if (grow < 0.04) continue;
      const rnd = new Rng(seeds.accents[kSlot]);
      const a = accentSpin + kSlot * 2.39996 + rnd.range(-0.3, 0.3); // golden-angle spread
      const rad = rnd.range(0.5, 0.72);
      const cx = Math.cos(a) * FW * rad;
      const cz = Math.sin(a) * FH * rad;
      pile(rnd, cx, cz, rnd.range(0, TAU), sizeK * rnd.range(0.85, 1.1), 'accent', grow);
    }

    // Loose stones along the rim (never in the middle third).
    {
      const rnd = new Rng(seeds.scatter);
      const nf = clamp(((FW + FH) * 1.5) / sizeK, 8, 40);
      for (let i = 0; i < 40; i++) {
        const side = rnd.int(0, 3);
        const t = rnd.range(-0.95, 0.95);
        const depthIn = Math.pow(rnd.float(), 1.6); // hug the rim
        const far = lerp(1.02, 0.66, depthIn);
        const x = side < 2 ? t * FW : (side === 2 ? -1 : 1) * FW * far;
        const z = side < 2 ? (side === 0 ? -1 : 1) * FH * far : t * FH;
        const r = rnd.range(0.07, 0.2) * lerp(0.8, 1, sizeK);
        const o = {
          aspect: rnd.range(0.55, 0.98), flat: rnd.range(0.48, 0.85), embed: rnd.range(0.02, 0.22),
          yaw: rnd.range(0, TAU), tiltX: rnd.range(-1, 1), tiltZ: rnd.range(-1, 1),
          seed: rnd.range(1, 90), color: rockColor(rnd, rnd.int(0, 6), 0.16), moss: rnd.float() < 0.25 ? rnd.range(0.3, 0.8) : 0,
        };
        const tuft = rnd.float() < 0.45;
        const ta = rnd.range(0, TAU);
        const sub = new Rng(rnd.int(1, 1e9));
        const grow = clamp(nf - i, 0, 1); // the newest stone grows in instead of popping
        if (grow < 0.05) continue;
        addRock(x, z, r * grow, o);
        if (tuft) addTuft(sub, x + Math.cos(ta) * (r + 0.04) * grow, z + Math.sin(ta) * (r + 0.04) * grow, lerp(0.75, 1, sizeK) * grow);
      }
    }

    // A little free-standing greenery near the rim.
    {
      const rnd = new Rng(seeds.meadow);
      const nf = clamp(((FW + FH) * 0.55) / sizeK, 3, 12);
      for (let i = 0; i < 12; i++) {
        const a = rnd.range(0, TAU);
        const rad = rnd.range(0.74, 0.93);
        // squircle so the ring follows the rectangular rim
        const c = Math.cos(a);
        const s = Math.sin(a);
        const m = Math.pow(Math.pow(Math.abs(c), 4) + Math.pow(Math.abs(s), 4), -0.25);
        const x = c * m * FW * rad;
        const z = s * m * FH * rad;
        const roll = rnd.float();
        const k0 = lerp(0.7, 1, sizeK) * rnd.range(0.7, 1);
        const sub = new Rng(rnd.int(1, 1e9));
        const grow = clamp(nf - i, 0, 1);
        if (grow < 0.05) continue;
        const k = k0 * grow;
        const inward = Math.atan2(-z, -x);
        if (roll < 0.42) addFern(sub, x, z, k * 0.9, null);
        else if (roll < 0.8) addGrass(sub, x, z, k * 0.8, null);
        else addLily(sub, x, z, k0, inward, grow);
      }
    }

    // Bumps for heightAt(): every stone tall enough to matter to a koi.
    let nb = 0;
    for (const r of out.rocks) if (r.top > 0.16) nb++;
    if (nb * BUMP_STRIDE > bumps.length) bumps = new Float32Array(nb * BUMP_STRIDE * 2);
    let o = 0;
    for (const r of out.rocks) {
      if (r.top <= 0.16) continue;
      const pad = 1.22;
      bumps[o] = r.x;
      bumps[o + 1] = r.z;
      bumps[o + 2] = Math.cos(r.yaw);
      bumps[o + 3] = Math.sin(r.yaw);
      bumps[o + 4] = 1 / (r.sx * pad + 0.08);
      bumps[o + 5] = 1 / (r.sz * pad + 0.08);
      bumps[o + 6] = r.top * 1.06;
      bumps[o + 7] = Math.max(r.sx, r.sz) * pad + 0.08;
      o += BUMP_STRIDE;
    }
    bumpCount = nb;
    return out;
  }

  return { ground, heightAt, layout, frame, result: out };
}
