// Splash effects: everything that makes a landing feel satisfying on top of the water simulation.
//
// The water surface itself (dent, rebound, expanding ripples and their caustics) is produced by
// water/ripples.js from the same 'splash' events. This module adds the rest:
//
//   fx-droplets.js   glossy lens-like water beads on ballistic arcs (+ their shadows)
//   fx-crown.js      the 3D splash crown that shoots up around the impact and tears apart
//   fx-foam.js       flash ring, churned white water, lingering foam / micro-bubbles, blup rings
//   fx-bubbles.js    underwater bubbles: dive plumes, trails, blups – they rise, wobble and pop
//   fx-sparkles.js   four-point sun glints on fresh splashes, droplet apexes and the open water
//
// Everything is pooled and animated on the GPU from per-particle spawn data: an event writes a few
// floats per particle and allocates nothing. The only per-frame CPU work is a short queue of
// "something touches the water at time t" entries, which is how a returning droplet or a popping
// bubble draws its own little ring in the simulation. All shader programs are compiled in the very
// first frame (see warmUp in fx-core.js), so the first splash does not stall.
//
// TIMELINE OF A LANDING (seconds)
//   0.00  flash ring + first sparkle            0.25–0.40  droplets at the top of their arcs
//   0.03–0.12  crown at full height, beads      0.20–0.26  rebound blob leaves the centre
//              pinch off its lip                0.50–0.90  droplets plop back (tiny rings)
//   0.05–0.40  air plume follows the dive       0.5–0.6    crown gone;  1.6–2.6  foam gone
//
// Contract: createFx(ctx) → { update(dt, time), resize(view), dispose() } (+ config, parts).
// Listens to 'splash' { x, z, power, kind, size?, dirX?, dirZ? } (kinds land / exit / blup /
// droplet), 'bubbles' { x, y, z, count, spread? } and, subtly, 'touch' (FX.touchSpray).
// Emits 'splash' kind 'droplet' when a fat droplet plops back (the payload object is re-used:
// read it, do not keep it).

import { Rng, clamp, smoothstep } from '../core/rng.js';
import { FXU, GRAVITY } from './fx-core.js';
import { createDroplets } from './fx-droplets.js';
import { createFoam, DECAL_SPLASH, DECAL_RING } from './fx-foam.js';
import { createCrowns } from './fx-crown.js';
import { createBubbles } from './fx-bubbles.js';
import { createSparkles } from './fx-sparkles.js';

const TAU = Math.PI * 2;

/** Tunables. */
export const FX = {
  droplets: 2048, // pool sizes
  bubbles: 2048,
  decals: 256, // foam patches + blup / plop rings
  crowns: 32,
  sparkles: 256,
  pokes: 384, // scheduled water touches (droplet landings, bubble pops)
  pokesPerFrame: 5, // rate limit for those
  plopsPerFrame: 2, // rate limit for emitted 'droplet' events
  ambientGlints: true, // sparse random sparkles on the open water
  touchSpray: true, // a few beads flicked up by the user's finger
  rebaseAfter: 480, // seconds before the fx clock is re-based
};

/** Event payloads come from other modules: never let a missing or broken number through. */
const num = (v, fallback) => (Number.isFinite(v) ? v : fallback);

const POKE_DROP = 0; // ctx.water.drop(x, z, radius, amount)
const POKE_PLOP = 1; // emit 'splash' kind 'droplet' (power in `amount`)

export function createFx(ctx) {
  const rng = new Rng(((ctx.params.seed | 0) ^ 0x51f15e) >>> 0);

  const droplets = createDroplets(ctx, FX.droplets);
  const foam = createFoam(ctx, rng, FX.decals);
  const crowns = createCrowns(ctx, foam.texture, FX.crowns);
  const bubbles = createBubbles(ctx, FX.bubbles);
  const sparkles = createSparkles(ctx, FX.sparkles);
  const pools = [droplets.pool, foam.pool, crowns.pool, bubbles.pool, sparkles.pool];

  // --- fx clock ----------------------------------------------------------------------------
  let epoch = ctx.time;
  const now = () => ctx.time - epoch;

  // --- scheduled water touches -------------------------------------------------------------
  const CAP = FX.pokes;
  const pokeT = new Float32Array(CAP);
  const pokeX = new Float32Array(CAP);
  const pokeZ = new Float32Array(CAP);
  const pokeR = new Float32Array(CAP);
  const pokeA = new Float32Array(CAP);
  const pokeK = new Uint8Array(CAP);
  let pokeCount = 0;
  let nextPoke = Infinity; // earliest scheduled time (skip the scan when nothing is due)

  function schedule(kind, t, x, z, radius, amount) {
    if (pokeCount >= CAP) return;
    const v = ctx.view;
    if (Math.abs(x) > v.halfW + 0.6 || Math.abs(z) > v.halfH + 0.6) return; // nobody would see it
    const i = pokeCount++;
    pokeT[i] = t;
    pokeX[i] = x;
    pokeZ[i] = z;
    pokeR[i] = radius;
    pokeA[i] = amount;
    pokeK[i] = kind;
    if (t < nextPoke) nextPoke = t;
  }

  // Payloads for the events we emit (rotated, so nothing is allocated per plop).
  const payloads = Array.from({ length: 8 }, () => ({ x: 0, z: 0, power: 0.5, kind: 'droplet', size: 1 }));
  let payloadIndex = 0;

  function firePokes(t) {
    if (t < nextPoke) return;
    let drops = FX.pokesPerFrame;
    let plops = FX.plopsPerFrame;
    let earliest = Infinity;
    for (let i = pokeCount - 1; i >= 0; i--) {
      if (pokeT[i] > t) {
        if (pokeT[i] < earliest) earliest = pokeT[i];
        continue;
      }
      if (pokeK[i] === POKE_PLOP && plops > 0) {
        plops--;
        const e = payloads[payloadIndex];
        payloadIndex = (payloadIndex + 1) % payloads.length;
        e.x = pokeX[i];
        e.z = pokeZ[i];
        e.power = pokeA[i];
        ctx.events.emit('splash', e);
      } else if (drops > 0) {
        // (a plop that lost the race still makes its ring)
        drops--;
        const a = pokeK[i] === POKE_PLOP ? -0.012 * pokeA[i] : pokeA[i];
        ctx.water.drop(pokeX[i], pokeZ[i], pokeR[i], a);
      }
      // swap-remove (late entries beyond the budget are simply dropped: they are tiny)
      const last = --pokeCount;
      pokeT[i] = pokeT[last];
      pokeX[i] = pokeX[last];
      pokeZ[i] = pokeZ[last];
      pokeR[i] = pokeR[last];
      pokeA[i] = pokeA[last];
      pokeK[i] = pokeK[last];
    }
    nextPoke = earliest;
  }

  // --- building blocks ---------------------------------------------------------------------

  /**
   * Throw one bead and decide what its return does to the water.
   * touch: 0 nothing, 1 a small ring in the simulation, 2 a 'droplet' event (ring + plop fx).
   */
  function bead(x, y, z, vx, vy, vz, birth, radius, fat, glint, touch) {
    const life = droplets.spawn(x, y, z, vx, vy, vz, birth, radius, rng.float(), fat, glint);
    if (touch === 1) {
      schedule(POKE_DROP, birth + life, x + vx * life, z + vz * life, 0.045 + radius * 0.8, -0.006 - radius * 0.2);
    } else if (touch === 2) {
      schedule(POKE_PLOP, birth + life, x + vx * life, z + vz * life, 0.06 + radius * 0.6, clamp(radius * 14, 0.5, 1.4));
    }
    return life;
  }

  /** Pin a glint to a bead around the top of its arc. */
  function glintOnBead(x, y, z, vx, vy, vz, birth, size) {
    const lead = 0.12;
    const dt = Math.max(0, vy / GRAVITY - lead);
    const px = x + vx * dt;
    const py = y + vy * dt - 0.5 * GRAVITY * dt * dt;
    const pz = z + vz * dt;
    sparkles.spawn(px, py + 0.02, pz, vx, vy - GRAVITY * dt, vz, birth + dt, rng.range(0.22, 0.3), size, rng.range(-0.3, 0.3), rng.float(), rng.range(0.8, 1.15));
  }

  function glint(x, y, z, delay, size, life, intensity) {
    sparkles.spawn(x, y, z, 0, 0, 0, now() + delay, life, size, rng.range(-0.35, 0.35), rng.float(), intensity);
  }

  /** One air bubble; big ones nudge the surface when they pop. */
  function bubble(x, y, z, vx, vy, vz, birth, radius) {
    const rise = 0.36 + radius * 9 + rng.range(0, 0.22);
    const T = bubbles.spawn(x, y, z, vx, vy, vz, birth, radius, rise, rng.float(), 0.008 + radius * rng.range(0.5, 1.3));
    if (radius > 0.028 && rng.float() < 0.6) schedule(POKE_DROP, birth + T, x, z, 0.05 + radius * 0.5, 0.0025 + radius * 0.05);
  }

  function bubbleSize() {
    const u = rng.float();
    return u < 0.58 ? rng.range(0.011, 0.022) : u < 0.92 ? rng.range(0.022, 0.04) : rng.range(0.04, 0.062);
  }

  function onScreen(x, z, margin) {
    const v = ctx.view;
    return Math.abs(x) < v.halfW + margin && Math.abs(z) < v.halfH + margin;
  }

  // --- recipes -----------------------------------------------------------------------------

  /** A koi hits the water. */
  function land(e) {
    const x = e.x;
    const z = e.z;
    if (!onScreen(x, z, 2.5)) return;
    const p = clamp(num(e.power, 1), 0.15, 2.4);
    const s = clamp(num(e.size, 1), 0.5, 2.2);
    const big = smoothstep(0.35, 1.7, p); // 0: a plip … 1: a belly flop
    const k = Math.sqrt(p);
    const girth = Math.max(0.7, s);
    const t0 = now();
    const R0 = (0.24 + 0.13 * p) * girth; // crater radius (matches the dent the simulation makes)

    // Direction of travel, if the school told us: the splash leans and throws further that way.
    let dx = num(e.dirX, 0);
    let dz = num(e.dirZ, 0);
    const dl = Math.hypot(dx, dz);
    const lean = dl > 1e-3 ? Math.min(1, dl) : 0;
    if (lean > 0) {
      dx /= dl;
      dz /= dl;
    }

    crowns.spawn(x, z, t0, 0.5 + 0.1 * big, R0 * 0.92, (0.24 + 0.2 * big) * girth, rng.float(), 9 + rng.int(0, 6), dx * 0.4 * lean, dz * 0.4 * lean, 0.8, 1);
    foam.spawn(x, z, t0, 1.6 + 0.75 * big + rng.range(0, 0.25), R0, 0.72 + 0.28 * big, rng.float(), DECAL_SPLASH);

    // -- the crown of beads: a few fat slow blobs, many fine fast ones --
    const n = Math.round(30 + 60 * big);
    const phase = rng.float() * TAU;
    const up = 0.84 + 0.26 * big;
    let fatLeft = 2 + Math.round(4 * big);
    let glints = 1 + Math.round(2 * big);
    for (let i = 0; i < n; i++) {
      const a = phase + ((i + rng.float()) / n) * TAU;
      const ca = Math.cos(a);
      const sa = Math.sin(a);
      const u = rng.float();
      let radius, vy, vr, fat, delay, touch;
      if (fatLeft > 0 && u < 0.1) {
        fatLeft--;
        fat = 1;
        radius = rng.range(0.058, 0.092) * (0.8 + 0.22 * s);
        vy = rng.range(2.8, 4.1) * up;
        vr = rng.range(0.3, 0.9) * k;
        delay = rng.range(0.06, 0.13);
        touch = 2;
      } else if (u < 0.4) {
        fat = 0.4;
        radius = rng.range(0.032, 0.05);
        vy = rng.range(3.2, 5.1) * up;
        vr = rng.range(0.5, 1.5) * k;
        delay = rng.range(0.04, 0.11);
        touch = rng.float() < 0.55 ? 1 : 0;
      } else {
        fat = 0;
        radius = rng.range(0.015, 0.029);
        vy = rng.range(3.5, 6.0) * up;
        vr = rng.range(0.7, 2.2) * k;
        delay = rng.range(0.03, 0.1);
        touch = rng.float() < 0.22 ? 1 : 0;
      }
      // forward throw: beads on the leading side fly further
      const fwd = lean * (0.35 + 0.65 * Math.max(0, ca * dx + sa * dz));
      const r0 = R0 * rng.range(0.82, 1.08);
      const tw = rng.range(-0.25, 0.25) * vr;
      const ox = x + ca * r0;
      const oz = z + sa * r0;
      const oy = rng.range(0.04, 0.14) * girth;
      const vx = ca * vr - sa * tw + dx * fwd * 1.1 * k;
      const vz = sa * vr + ca * tw + dz * fwd * 1.1 * k;
      bead(ox, oy, oz, vx, vy, vz, t0 + delay, radius, fat, fat > 0.9 ? 0.35 : 0, touch);
      if (fat > 0.9 && glints > 0) {
        glints--;
        glintOnBead(ox, oy, oz, vx, vy, vz, t0 + delay, 0.13 + radius * 1.4);
      }
    }

    // -- the rebound: as the crater closes it spits one blob (and its satellites) straight up --
    if (p > 0.55) {
      const tj = t0 + rng.range(0.19, 0.25);
      const vy = rng.range(3.5, 4.4) * (0.9 + 0.2 * big);
      const jr = rng.range(0.066, 0.09) * (0.8 + 0.22 * s);
      const jx = rng.range(-0.25, 0.25);
      const jz = rng.range(-0.25, 0.25);
      bead(x, 0.05, z, jx, vy, jz, tj, jr, 1, 0.5, 2);
      glintOnBead(x, 0.05, z, jx, vy, jz, tj, 0.2 + jr);
      const sat = 2 + Math.round(3 * big);
      for (let i = 0; i < sat; i++) {
        const a = rng.float() * TAU;
        const vr = rng.range(0.15, 0.6);
        bead(x, 0.05, z, Math.cos(a) * vr, vy * rng.range(0.8, 1.25), Math.sin(a) * vr, tj + rng.range(-0.02, 0.05), rng.range(0.018, 0.036), 0.3, 0, i < 2 ? 1 : 0);
      }
    }

    // -- sparkle on the very first frames (born a moment ago, so it is already open on frame one) --
    glint(x - 0.55 * R0, 0.12, z - 0.42 * R0, -0.02, (0.17 + 0.08 * big) * girth, 0.26, 1.1);
    const rimGlints = 2 + Math.round(2 * big);
    for (let i = 0; i < rimGlints; i++) {
      const a = rng.float() * TAU;
      const r = R0 * rng.range(0.85, 1.5);
      glint(x + Math.cos(a) * r, 0.12 + 0.2 * rng.float(), z + Math.sin(a) * r, rng.range(0.02, 0.16), rng.range(0.11, 0.19), rng.range(0.2, 0.32), rng.range(0.7, 1));
    }

    // -- the air the dive drags under: a plume that follows the fish down, then fizzes back up --
    const plume = Math.round(16 + 28 * big);
    const reach = (0.7 + 0.65 * big) * girth;
    for (let i = 0; i < plume; i++) {
      const f = Math.pow(rng.float(), 0.8); // 0 at the surface … 1 at the deep end of the plume
      const a = rng.float() * TAU;
      const r = R0 * 0.7 * Math.sqrt(rng.float()) * (1 - 0.5 * f);
      const sink = rng.range(1.1, 2.6) * k * (1 - 0.55 * f);
      bubble(
        x + Math.cos(a) * r + dx * lean * f * 0.5,
        -0.06 - f * reach,
        z + Math.sin(a) * r + dz * lean * f * 0.5,
        Math.cos(a) * 0.45 + dx * lean * 0.8,
        -sink,
        Math.sin(a) * 0.45 + dz * lean * 0.8,
        t0 + 0.02 + f * 0.36 + rng.range(0, 0.06),
        bubbleSize(),
      );
    }
  }

  /** A koi bursts out of the water: a column of spray that goes with it, and drips. */
  function exit(e) {
    const x = e.x;
    const z = e.z;
    if (!onScreen(x, z, 2)) return;
    const p = clamp(num(e.power, 1), 0.15, 2);
    const s = clamp(num(e.size, 1), 0.5, 2.2);
    const big = smoothstep(0.3, 1.5, p);
    const k = Math.sqrt(p);
    const girth = Math.max(0.7, s);
    const t0 = now();
    const R0 = (0.17 + 0.08 * p) * girth;
    let dx = num(e.dirX, 0);
    let dz = num(e.dirZ, 0);
    let dl = Math.hypot(dx, dz);
    if (dl < 1e-3) {
      // no direction given: pick one so the drips still trail off somewhere
      const a = rng.float() * TAU;
      dx = Math.cos(a) * 0.35;
      dz = Math.sin(a) * 0.35;
      dl = 0.35;
    }
    const lean = Math.min(1, dl);
    dx /= dl;
    dz /= dl;

    crowns.spawn(x, z, t0, 0.4, R0, (0.2 + 0.12 * big) * girth, rng.float(), 7 + rng.int(0, 4), dx * 0.7 * lean, dz * 0.7 * lean, 0.45, 0.9);
    foam.spawn(x, z, t0, 1.1 + 0.4 * big, R0 * 0.85, 0.5 + 0.2 * big, rng.float(), DECAL_SPLASH);

    const n = Math.round(14 + 22 * big);
    for (let i = 0; i < n; i++) {
      const a = rng.float() * TAU;
      const fine = rng.float() < 0.7;
      const vr = rng.range(0.15, 1.0) * k;
      const along = rng.range(0.3, 1.5) * lean * k;
      bead(
        x + Math.cos(a) * R0 * rng.range(0.3, 0.9), rng.range(0.03, 0.12), z + Math.sin(a) * R0 * rng.range(0.3, 0.9),
        Math.cos(a) * vr + dx * along, rng.range(3.3, 5.8) * (0.85 + 0.2 * big), Math.sin(a) * vr + dz * along,
        t0 + rng.range(0.0, 0.07), fine ? rng.range(0.014, 0.027) : rng.range(0.03, 0.048), fine ? 0 : 0.4, 0, rng.float() < 0.3 ? 1 : 0,
      );
    }
    // Drips: they leave with the fish and come down one after another along its path.
    const drips = 4 + Math.round(3 * big);
    for (let i = 0; i < drips; i++) {
      const f = (i + rng.float()) / drips;
      const vh = (0.7 + 1.9 * f) * (0.5 + 0.5 * lean) * k;
      const side = rng.range(-0.25, 0.25);
      const vx = dx * vh - dz * side;
      const vz = dz * vh + dx * side;
      const vy = 2.4 + 2.8 * f + rng.range(-0.2, 0.2);
      const radius = rng.range(0.034, 0.062);
      bead(x, 0.1, z, vx, vy, vz, t0 + 0.03 + 0.05 * rng.float(), radius, radius > 0.05 ? 1 : 0.5, 0.2, i % 2 ? 2 : 1);
      if (i === drips - 1) glintOnBead(x, 0.1, z, vx, vy, vz, t0 + 0.05, 0.16);
    }
    glint(x, 0.15, z, -0.02, 0.2 * girth, 0.26, 1);
    // air sucked up behind the tail
    const nb = 4 + Math.round(5 * big);
    for (let i = 0; i < nb; i++) {
      const a = rng.float() * TAU;
      const r = R0 * 0.6 * Math.sqrt(rng.float());
      bubble(x + Math.cos(a) * r, -rng.range(0.1, 0.5), z + Math.sin(a) * r, 0, rng.range(0.2, 0.9), 0, t0 + rng.range(0, 0.15), bubbleSize());
    }
  }

  /** A koi kisses the surface from below. */
  function blup(e) {
    const x = e.x;
    const z = e.z;
    if (!onScreen(x, z, 0.5)) return;
    const p = clamp(num(e.power, 0.6), 0.1, 1.5);
    const t0 = now();
    foam.spawn(x, z, t0, 0.75 + 0.25 * p, 0.17 + 0.1 * p, 0.85, rng.float(), DECAL_RING);
    const nb = 2 + Math.round(rng.float() * 2 * p);
    for (let i = 0; i < nb; i++) {
      bubble(x + rng.range(-0.08, 0.08), -rng.range(0.07, 0.24), z + rng.range(-0.08, 0.08), 0, 0.2, 0, t0 + rng.range(0, 0.12), rng.range(0.014, 0.034));
    }
    const nd = 1 + Math.round(rng.float() * 2 * p);
    for (let i = 0; i < nd; i++) {
      const a = rng.float() * TAU;
      const vr = rng.range(0.1, 0.45);
      bead(x, 0.02, z, Math.cos(a) * vr, rng.range(1.5, 2.5), Math.sin(a) * vr, t0 + rng.range(0.02, 0.07), rng.range(0.015, 0.026), 0, 0, 0);
    }
    if (rng.float() < 0.5) glint(x + rng.range(-0.05, 0.05), 0.06, z + rng.range(-0.05, 0.05), 0.03, rng.range(0.1, 0.15), 0.3, 0.8);
  }

  /** A droplet falls back into the water (ours, or anybody's). */
  function plop(e) {
    const x = e.x;
    const z = e.z;
    if (!onScreen(x, z, 0.3)) return;
    const p = clamp(num(e.power, 0.5), 0.1, 1.5);
    const t0 = now();
    foam.spawn(x, z, t0, 0.4 + 0.12 * p, 0.075 + 0.07 * p, 0.5 + 0.3 * p, rng.float(), DECAL_RING);
    if (p > 0.7) {
      const nd = 2 + Math.round(rng.float() * 2);
      for (let i = 0; i < nd; i++) {
        const a = rng.float() * TAU;
        const vr = rng.range(0.25, 0.6);
        bead(x, 0.02, z, Math.cos(a) * vr, rng.range(1.2, 2.2), Math.sin(a) * vr, t0 + 0.02, rng.range(0.011, 0.018), 0, 0, 0);
      }
    }
  }

  /** Underwater bubble burst requested by the school (dive trails, blups). */
  function burst(e) {
    if (!e || !Number.isFinite(e.x) || !Number.isFinite(e.z)) return;
    if (!onScreen(e.x, e.z, 1)) return;
    const count = clamp(Math.round(num(e.count, 6)), 1, 48);
    const spread = clamp(num(e.spread, 0.15), 0.01, 1.2);
    const y = clamp(num(e.y, -0.3), -2.6, -0.04);
    const t0 = now();
    for (let i = 0; i < count; i++) {
      const a = rng.float() * TAU;
      const r = spread * Math.sqrt(rng.float());
      bubble(
        e.x + Math.cos(a) * r, y + rng.range(-0.6, 0.35) * spread, e.z + Math.sin(a) * r,
        Math.cos(a) * 0.3, rng.range(-0.5, 0.1), Math.sin(a) * 0.3,
        t0 + rng.range(0, 0.1), bubbleSize(),
      );
    }
  }

  // The user's finger: a poke flicks up a few beads, a fast drag leaves a sparse spray.
  // Each finger is followed on its own (two fingers apart are not one finger teleporting).
  const lastTouch = new Map(); // pointer id -> { t, x, z }
  function touchOf(id, t0) {
    let L = lastTouch.get(id);
    if (!L) {
      if (lastTouch.size >= 12) for (const [k, v] of lastTouch) if (t0 - v.t > 1) lastTouch.delete(k);
      if (lastTouch.size >= 24) lastTouch.clear();
      L = { t: -1, x: 0, z: 0 };
      lastTouch.set(id, L);
    }
    return L;
  }
  function touch(e) {
    if (!FX.touchSpray || !e || !Number.isFinite(e.x) || !Number.isFinite(e.z)) return;
    const t0 = now();
    const strength = clamp(num(e.strength, 1), 0, 1.5);
    if (e.kind === 'down') {
      const nd = 4 + Math.round(3 * strength);
      for (let i = 0; i < nd; i++) {
        const a = rng.float() * TAU;
        const vr = rng.range(0.25, 0.9);
        bead(e.x + Math.cos(a) * 0.1, 0.02, e.z + Math.sin(a) * 0.1, Math.cos(a) * vr, rng.range(1.8, 3.4), Math.sin(a) * vr, t0 + rng.range(0.02, 0.08), rng.range(0.015, 0.032), 0, 0, i < 2 ? 1 : 0);
      }
      glint(e.x, 0.06, e.z, 0.02, 0.17, 0.3, 0.9);
      const L = touchOf(e.id, t0);
      L.t = t0;
      L.x = e.x;
      L.z = e.z;
    } else if (e.kind === 'drag') {
      const L = touchOf(e.id, t0);
      const dt = t0 - L.t;
      const mx = e.x - L.x;
      const mz = e.z - L.z;
      const dist = Math.hypot(mx, mz);
      if (dt < 0.07 && dist < 0.35) return; // at most ~14 puffs a second (per finger)
      L.t = t0;
      L.x = e.x;
      L.z = e.z;
      if (dt > 0.4 || dist > 2.5 || dist < 1e-3) return; // a new stroke: no direction yet
      const speed = dist / Math.max(dt, 1 / 120);
      if (speed < 2.2) return; // slow strokes only ripple
      const nd = speed > 7 ? 3 : speed > 4 ? 2 : 1;
      const ux = mx / dist;
      const uz = mz / dist;
      for (let i = 0; i < nd; i++) {
        const side = rng.range(-0.9, 0.9);
        const fwd = Math.min(speed, 9) * rng.range(0.12, 0.3);
        bead(e.x, 0.02, e.z, ux * fwd - uz * side, rng.range(1.6, 3.2), uz * fwd + ux * side, t0 + rng.range(0, 0.04), rng.range(0.014, 0.028), 0, 0, i === 0 ? 1 : 0);
      }
      if (rng.float() < 0.12) glint(e.x, 0.05, e.z, 0, 0.12, 0.26, 0.7);
    }
  }

  // --- wiring ------------------------------------------------------------------------------
  const unsubscribe = [
    ctx.events.on('splash', (e) => {
      if (!e || !Number.isFinite(e.x) || !Number.isFinite(e.z)) return;
      const kind = e.kind || 'land';
      if (kind === 'land') land(e);
      else if (kind === 'exit') exit(e);
      else if (kind === 'blup') blup(e);
      else if (kind === 'droplet') plop(e);
    }),
    ctx.events.on('bubbles', burst),
    ctx.events.on('touch', touch),
  ];

  function syncView() {
    const v = ctx.view;
    if (!v || !v.h) return;
    FXU.uFxView.value.set(v.ph / v.h, 1 / v.w, 1 / v.h);
    FXU.uFxRes.value.set(v.pw, v.ph);
  }
  syncView();

  let glintTimer = 1.5;

  return {
    /** Live tunables (pool sizes are read once at creation). */
    config: FX,
    /** The sub-systems (for debugging / inspection). */
    parts: { droplets, foam, crowns, bubbles, sparkles },

    update(dt) {
      let t = now();
      if (t > FX.rebaseAfter) {
        // Keep `uFxTime - birth` precise: slide the clock (and every stored time) back to zero.
        const shift = t;
        epoch += shift;
        for (const pool of pools) pool.rebase(shift);
        for (let i = 0; i < pokeCount; i++) pokeT[i] -= shift;
        nextPoke -= shift;
        for (const L of lastTouch.values()) L.t -= shift;
        t = now();
      }
      FXU.uFxTime.value = t;
      syncView(); // cheap, and robust against quality / render-scale changes that do not resize

      const under = ctx.targets && ctx.targets.under;
      FXU.tFxUnder.value = under ? under.texture : null;
      FXU.uFxUnder.value = under ? 1 : 0;

      firePokes(t);

      // Kira-kira: now and then the open water throws a glint back at the sun.
      if (FX.ambientGlints) {
        glintTimer -= dt;
        if (glintTimer <= 0) {
          const v = ctx.view;
          glintTimer = rng.range(0.5, 1.5) * clamp(100 / (v.w * v.h), 0.6, 2.5);
          glint(rng.range(-v.halfW, v.halfW) * 0.94, 0.03, rng.range(-v.halfH, v.halfH) * 0.94, 0, rng.range(0.09, 0.17), rng.range(0.45, 0.8), rng.range(0.45, 0.85));
        }
      }

      droplets.update(t);
      foam.update(t);
      crowns.update(t);
      bubbles.update(t);
      sparkles.update(t);
    },

    resize() {
      syncView();
    },

    dispose() {
      for (const off of unsubscribe) if (typeof off === 'function') off();
      droplets.dispose();
      foam.dispose();
      crowns.dispose();
      bubbles.dispose();
      sparkles.dispose();
    },
  };
}
