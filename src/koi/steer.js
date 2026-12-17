// Steering maths for the koi school: smooth noise, personalities and the pond-edge avoidance.
// Everything here is pure and allocation free (results that need more than one number are written
// into the fish itself or into a shared scratch object), so it can run for every fish every frame.

export const TAU = Math.PI * 2;

// ---------------------------------------------------------------------------------------------
// Noise
// ---------------------------------------------------------------------------------------------

/** Integer lattice hash → 0..1. `s` selects an independent stream. */
export function hash1(i, s) {
  let h = (Math.imul(i | 0, 0x9e3779b1) ^ Math.imul((s | 0) + 0x632be5ab, 0x85ebca77)) | 0;
  h ^= h >>> 15;
  h = Math.imul(h, 0x2c1b3c6d);
  h ^= h >>> 12;
  h = Math.imul(h, 0x297a2d39);
  h ^= h >>> 15;
  return (h >>> 0) / 4294967296;
}

/** Smooth 1-D value noise, -1..1 (C2 continuous: quintic fade between lattice values). */
export function vnoise1(t, s) {
  const i = Math.floor(t);
  const f = t - i;
  const u = f * f * f * (f * (f * 6 - 15) + 10);
  const a = hash1(i, s);
  return (a + (hash1(i + 1, s) - a) * u) * 2 - 1;
}

/** Two octaves of value noise, about -1..1 – the "handwriting" of a fish's wandering. */
export function fnoise1(t, s) {
  return 0.68 * vnoise1(t, s) + 0.32 * vnoise1(t * 2.37 + 11.3, s + 101);
}

// ---------------------------------------------------------------------------------------------
// Personality
// ---------------------------------------------------------------------------------------------

const mix = (a, b, t) => a + (b - a) * t;
const sat = (x) => (x < 0 ? 0 : x > 1 ? 1 : x);

/**
 * Every koi is an individual: all of its habits derive from its seed (so the same-looking fish
 * always has the same character) and, a little, from its size – small koi are nimble and busy,
 * big ones stately.
 */
export function applyTraits(f) {
  const s = Math.floor(f.seed * 16777216) | 0;
  const h = (k) => hash1(s, k);
  const juvenile = sat((1.3 - f.size) / 0.45);

  f.ns = (Math.floor(h(0) * 1e9) | 0) + 17; // base of this fish's private noise streams
  f.cruise = mix(0.46, 0.86, h(1)) * (0.9 + 0.1 * (f.size / 1.25)); // relaxed speed, units / s
  f.twitch = sat(Math.pow(h(2), 1.5) * 0.8 + juvenile * 0.28); // 0 stately … 1 fidgety
  f.social = h(3); // likes company
  f.bold = h(4); // curious, hard to scare, likes to jump
  f.glideBias = h(5); // how much of its time it coasts instead of beating its tail
  f.lazy = Math.pow(h(6), 1.8); // likes to hang about, fins spread
  f.hand = h(7) < 0.5 ? -1 : 1; // favourite turning side
  f.depthPref = h(8); // 0 loves the surface … 1 hugs the floor
  f.depthRange = mix(0.2, 0.5, h(9)); // how far it strays from that
  f.wanderAmp = mix(0.34, 0.92, f.twitch) * mix(0.85, 1.15, h(12)); // path curvature, 1 / units
  f.wanderFreq = mix(0.15, 0.3, h(10)) * (1 + 0.7 * f.twitch); // how often the curvature changes, Hz
  f.maxTurn = mix(1.45, 2.5, f.twitch); // rad / s
  f.agility = mix(4.0, 7.5, f.twitch); // how quickly a turn builds up, 1 / s
  f.beatHz = 1.42 * Math.pow(1.25 / f.size, 0.55) * mix(0.92, 1.1, h(11)); // cruising tail-beat frequency
  f.turnBias = (h(13) - 0.5) * 0.5 * f.hand; // every fish drifts slightly to one side
}

// ---------------------------------------------------------------------------------------------
// The pond edge
// ---------------------------------------------------------------------------------------------
// A wall is felt from a distance that grows with the speed at which the fish approaches it, so a
// koi heading straight for the edge starts a wide, lazy arc early while one cruising alongside
// barely notices it. Each wall contributes its inward normal plus a tangential "which way round"
// component; the latter is latched per axis so a head-on approach commits to one side and never
// dithers. On top of that the speed toward a wall is capped in proportion to the remaining
// distance, which makes it impossible to run into the glass even after a panic start.

const R0 = 0.45; // walls are felt from this far, even when swimming parallel to them
const D_FULL = 0.08; // …and with full urgency this close
const TANGENT = 0.95;
const LATCH = 0.3;
const K_CAP = 2.4; // approach-speed limit: v_normal ≤ K_CAP · distance + V_MIN
const V_MIN = 0.1;

/** Result of wallSteer(): steering vector, urgency 0..1 and speed limit. Valid until the next call. */
// (initialised with non-integers so the fields are doubles from the start – see primeShape in school.js)
export const wallOut = { x: 0.5, z: 0.5, u: 0.5, cap: 0.5 };
wallOut.x = wallOut.z = wallOut.u = wallOut.cap = 0;

function urgency(d, approach, look) {
  if (d <= D_FULL) return d > 0 ? 1 : 1 + Math.min(1, -d * 0.8);
  const start = R0 + look * approach;
  if (d >= start) return 0;
  return (start - d) / (start - D_FULL);
}

const shape = (u) => (u < 1 ? u * u : u);

/**
 * @param f      fish (reads x, z, hand; keeps latchX / latchZ / wallUX / wallUZ on it)
 * @param bx,bz  half extents of the rectangle the body centre should stay in
 * @param look   look-ahead time, seconds
 * @param hx,hz  unit heading
 * @param speed  forward speed
 */
export function wallSteer(f, bx, bz, look, hx, hz, speed) {
  let nx = 0;
  let nz = 0;
  let tx = 0;
  let tz = 0;
  let cap = 1e9;

  // --- left / right ---------------------------------------------------------------------------
  const dR = bx - f.x;
  const dL = bx + f.x;
  const uR = urgency(dR, hx > 0 ? hx * speed : 0, look);
  const uL = urgency(dL, hx < 0 ? -hx * speed : 0, look);
  const uX = uR > uL ? uR : uL;
  if (uX > 0) {
    if (hz > LATCH) f.latchX = 1;
    else if (hz < -LATCH) f.latchX = -1;
    else if (f.wallUX <= 0) f.latchX = f.z > 0.4 ? -1 : f.z < -0.4 ? 1 : f.hand; // head-on: toward the middle
    const wR = shape(uR);
    const wL = shape(uL);
    nx = wL - wR;
    tz = (hx > 0 ? wR : wL) * (1 - Math.abs(hz)) * TANGENT * f.latchX;
  }
  f.wallUX = uX;
  if (hx > 0.02) cap = (K_CAP * (dR > 0 ? dR : 0) + V_MIN) / hx;
  else if (hx < -0.02) cap = (K_CAP * (dL > 0 ? dL : 0) + V_MIN) / -hx;

  // --- top / bottom (screen up = -z) ------------------------------------------------------------
  const dB = bz - f.z;
  const dT = bz + f.z;
  const uB = urgency(dB, hz > 0 ? hz * speed : 0, look);
  const uT = urgency(dT, hz < 0 ? -hz * speed : 0, look);
  const uZ = uB > uT ? uB : uT;
  if (uZ > 0) {
    if (hx > LATCH) f.latchZ = 1;
    else if (hx < -LATCH) f.latchZ = -1;
    else if (f.wallUZ <= 0) f.latchZ = f.x > 0.4 ? -1 : f.x < -0.4 ? 1 : f.hand;
    const wB = shape(uB);
    const wT = shape(uT);
    nz = wT - wB;
    tx = (hz > 0 ? wB : wT) * (1 - Math.abs(hx)) * TANGENT * f.latchZ;
  }
  f.wallUZ = uZ;
  if (hz > 0.02) {
    const c = (K_CAP * (dB > 0 ? dB : 0) + V_MIN) / hz;
    if (c < cap) cap = c;
  } else if (hz < -0.02) {
    const c = (K_CAP * (dT > 0 ? dT : 0) + V_MIN) / -hz;
    if (c < cap) cap = c;
  }

  // In a corner the "which way round" of one wall points into the other one: fade it out there.
  if (uX > 0 && uZ > 0) {
    tz *= 1 - (uZ > 1 ? 1 : uZ);
    tx *= 1 - (uX > 1 ? 1 : uX);
  }

  wallOut.x = nx + tx;
  wallOut.z = nz + tz;
  const m = Math.sqrt(nx * nx + nz * nz);
  wallOut.u = m > 1 ? 1 : m;
  wallOut.cap = cap;
}

/**
 * Bend a direction so that a straight run of `reach` units along it ends inside the rectangle.
 * Used to aim escapes and leaps. Writes the (unit) result to wallOut.x / wallOut.z.
 */
export function aimInside(x, z, dx, dz, reach, bx, bz) {
  const ex = x + dx * reach;
  const ez = z + dz * reach;
  let ax = dx;
  let az = dz;
  if (ex > bx) ax -= ((ex - bx) / reach) * 1.7;
  else if (ex < -bx) ax += ((-bx - ex) / reach) * 1.7;
  if (ez > bz) az -= ((ez - bz) / reach) * 1.7;
  else if (ez < -bz) az += ((-bz - ez) / reach) * 1.7;
  let l = Math.sqrt(ax * ax + az * az);
  if (l < 1e-4) {
    // pointing exactly at a wall from right in front of it: go for the middle of the pond
    ax = -x;
    az = -z;
    l = Math.sqrt(ax * ax + az * az);
    if (l < 1e-4) {
      ax = 1;
      az = 0;
      l = 1;
    }
  }
  wallOut.x = ax / l;
  wallOut.z = az / l;
}
