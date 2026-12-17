// Surface wakes: a koi cruising just below the surface disturbs it – a little hump of water
// rides along over its back and every tail beat sends out a soft ring. Only shallow fish do
// this, so the surface (and the caustics below) betray who is near the top: one more depth cue.

import { CONFIG } from '../core/config.js';

const DEEPEST = -0.85; // below this a fish leaves the surface alone
const MAX_PER_FRAME = 8; // stroke budget (the simulation takes a limited number per step)

const smooth = (a, b, x) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

export function createWakes(ctx) {
  const max = CONFIG.fish.hardMax;
  const ids = new Int32Array(max).fill(-1);
  const px = new Float32Array(max);
  const pz = new Float32Array(max);
  const ps = new Float32Array(max); // tail swing (sin of the swim phase) at the last stroke
  let cursor = 0;
  /** Tunables: overall gain, hump height and tail-beat swing (both in world units of water height). */
  const state = { gain: 1.6, hump: 0.03, beat: 0.006 };

  function update(dt) {
    const fish = ctx.school && ctx.school.fish;
    if (!fish || !(dt > 0)) return;
    const n = Math.min(fish.length, max);
    if (n === 0) return;
    let budget = MAX_PER_FRAME;
    cursor %= n;
    const start = cursor;
    for (let k = 0; k < n; k++) {
      const i = (start + k) % n;
      const f = fish[i];
      // The disturbance comes from the tail stock, where the body sweeps the most water.
      const tx = f.x - Math.cos(f.yaw) * f.size * 0.24;
      const tz = f.z - Math.sin(f.yaw) * f.size * 0.24;
      const fresh = ids[i] !== f.id;
      const jump = Math.hypot(tx - px[i], tz - pz[i]);
      if (fresh || !(f.y < -0.03) || f.y < DEEPEST || jump > 1.2) {
        ids[i] = f.id;
        px[i] = tx;
        pz[i] = tz;
        ps[i] = Math.sin(f.swimPhase || 0);
        continue;
      }
      if (budget === 0) {
        if (cursor === start) cursor = i; // carry on from here next frame
        continue; // (this fish's stroke simply gets longer)
      }
      budget--;
      const radius = 0.11 * f.size + 0.03;
      const near = smooth(DEEPEST, -0.32, f.y);
      const speed = Math.min(Math.abs(f.speed) || 0, 4.5);
      const push = Math.min(1.6, speed / 1.3);
      // Overlapping strokes add up along the path: scale the hump by how much of a footprint this one is.
      const hump = state.hump * push * Math.sqrt(push) * Math.min(1, jump / (2 * radius));
      // The tail swings water to and fro: what goes in over one half beat comes out over the next,
      // so quick beats ring the surface and lazy ones hardly show.
      const swing = Math.sin(f.swimPhase || 0);
      const beat = state.beat * Math.min(1.6, f.tailAmp || 0) * (0.35 + 0.65 * push) * (swing - ps[i]);
      const amount = state.gain * near * (hump + beat);
      if (amount !== 0) ctx.water.wake(px[i], pz[i], tx, tz, radius, amount);
      px[i] = tx;
      pz[i] = tz;
      ps[i] = swing;
    }
    if (budget > 0) cursor = 0;
  }

  return { update, state };
}
