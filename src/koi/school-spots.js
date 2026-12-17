// Where and when koi land: blue-noise landing spots and the rhythm of the opening rain.

/**
 * `n` well-spread points inside the rectangle [-hw, hw] × [-hh, hh] (Mitchell's best candidate:
 * every new point is the candidate furthest from all points so far and from the rim).
 * Returns a flat Float32Array [x0, z0, x1, z1, …].
 *
 * `taken` (flat [x, z, …], the first `takenCount` points of it) are spots that are gone already:
 * the new ones keep their distance from them too. `ok(x, z)` says where a point is welcome;
 * anywhere else is only used if no candidate does better.
 */
export function scatterSpots(rng, n, hw, hh, taken = null, takenCount = 0, ok = null) {
  const out = new Float32Array(n * 2);
  for (let i = 0; i < n; i++) {
    let best = -1;
    let bx = 0;
    let bz = 0;
    const tries = Math.min(48, 18 + i);
    for (let c = 0; c < tries; c++) {
      const x = rng.range(-hw, hw);
      const z = rng.range(-hh, hh);
      // the rim counts as a (weaker) neighbour so that spots do not crowd along the edges
      const e = Math.min(hw - Math.abs(x), hh - Math.abs(z)) * 1.6 + 0.35;
      let d = e * e;
      for (let j = 0; j < i; j++) {
        const dx = x - out[j * 2];
        const dz = z - out[j * 2 + 1];
        const q = dx * dx + dz * dz;
        if (q < d) d = q;
      }
      for (let j = 0; j < takenCount; j++) {
        const dx = x - taken[j * 2];
        const dz = z - taken[j * 2 + 1];
        const q = dx * dx + dz * dz;
        if (q < d) d = q;
      }
      if (ok && !ok(x, z)) d *= 1e-4;
      if (d > best) {
        best = d;
        bx = x;
        bz = z;
      }
    }
    out[i * 2] = bx;
    out[i * 2 + 1] = bz;
  }
  return out;
}

// Fireworks pacing: quick pairs and triplets separated by breaths (multipliers of the mean gap).
const RHYTHM = [1.0, 0.72, 0.72, 1.7, 0.78, 0.72, 1.35, 0.72, 0.72, 0.72, 1.85, 0.9, 0.72, 1.45];
export const GAP_MIN = 0.12; // closer than this and two splashes read as one
export const GAP_MAX = 0.35; // the longest breath of a hurried rain (a leisurely one takes longer ones)

/** Seconds between successive landings of an `n`-koi rain that should take about `total` seconds. */
export function rainGaps(rng, n, total) {
  const gaps = new Float32Array(n);
  const mean = total / Math.max(1, n);
  const longest = Math.max(GAP_MAX, mean * 2);
  const start = rng.int(0, RHYTHM.length - 1);
  for (let i = 1; i < n; i++) {
    const g = mean * RHYTHM[(start + i) % RHYTHM.length] * rng.range(0.94, 1.06);
    gaps[i] = g < GAP_MIN ? GAP_MIN : g > longest ? longest : g;
  }
  if (n > 3) gaps[n - 1] = Math.max(GAP_MAX, mean * 1.9); // a held breath before the last one
  return gaps;
}

/**
 * Pick the next landing spot from a pool: far from the last few landings (so the rain jumps
 * around the pond like fireworks instead of sweeping across it) and clear of koi that are
 * already in the water. Returns the index of the spot, or -1 when the pool is used up.
 *
 * @param spots   flat [x, z, …]
 * @param used    Uint8Array, 1 = taken
 * @param recent  flat [x, z, …] of the latest landings, newest first (may be shorter than 3)
 * @param fish    the school (reads x, z, vx, vz, y)
 * @param ahead   seconds until the koi would land (swimmers are extrapolated that far)
 */
export function pickSpot(spots, used, recent, recentCount, fish, ahead, rng) {
  let best = -1;
  let bestScore = -1e9;
  const n = used.length;
  for (let i = 0; i < n; i++) {
    if (used[i]) continue;
    const x = spots[i * 2];
    const z = spots[i * 2 + 1];
    let score = 4.5;
    for (let r = 0; r < recentCount; r++) {
      const dx = x - recent[r * 2];
      const dz = z - recent[r * 2 + 1];
      const d = Math.sqrt(dx * dx + dz * dz) * (1 + 0.3 * r);
      if (d < score) score = d;
    }
    // …and not right next to where a koi has come down already
    for (let j = 0; j < n; j++) {
      if (!used[j]) continue;
      const dx = x - spots[j * 2];
      const dz = z - spots[j * 2 + 1];
      const q = dx * dx + dz * dz;
      if (q < 2.25) score -= (1.5 - Math.sqrt(q)) * 1.5;
    }
    score += crowding(x, z, fish, ahead) * -3 + rng.float() * 0.9;
    if (score > bestScore) {
      bestScore = score;
      best = i;
    }
  }
  return best;
}

/** How crowded a landing spot will be `ahead` seconds from now: 0 = clear, grows with every koi nearby. */
export function crowding(x, z, fish, ahead) {
  let c = 0;
  for (let k = 0; k < fish.length; k++) {
    const o = fish[k];
    // airborne koi count where they will come down
    const ox = o.y > 0.3 ? o.landX : o.x + o.vx * ahead;
    const oz = o.y > 0.3 ? o.landZ : o.z + o.vz * ahead;
    const dx = x - ox;
    const dz = z - oz;
    const d2 = dx * dx + dz * dz;
    const r = 1.05 + 0.4 * o.size;
    if (d2 < r * r) c += 1 - Math.sqrt(d2) / r;
  }
  return c;
}
