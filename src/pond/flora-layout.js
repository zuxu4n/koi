// Composition of the floating flora: where every pad, blossom, bud and petal goes.
//
// Pure, deterministic (seed + view size → layout), and aware of the frame:
//   • pads grow in a few tight colonies that hug corners and edges – a heavy one in one corner, a
//     lighter one diagonally opposite, small accents on the long edges – so they frame the pond
//     and the middle stays open for the koi and their landings;
//   • colonies are anchored to their corner / edge, so resizing the window slides them along with
//     the frame instead of reshuffling everything;
//   • the visible pad area is budgeted (≈ 10 % of the water, never more than ≈ 12 %);
//   • blossoms sit ON a big pad or nestle BETWEEN pads on the side facing the open water, and are
//     never cut off by the frame; buds poke up beside them;
//   • petals and leaves are scattered sparsely, some in loose drifts, a few resting on pads.

import { Rng, clamp, lerp } from '../core/rng.js';
import { tint, mixRgb } from './flora-shared.js';

const TAU = Math.PI * 2;

// Screen colours (see flora-shared.js → tint): [inner, outer]
const PAD_KINDS = {
  fresh: ['#6fbf3a', '#2f9237'],
  spring: ['#93cf43', '#4fa838'],
  deep: ['#4ea43c', '#1f7a3c'],
  yellowing: ['#a5c443', '#74aa39'],
  young: ['#8c9c3c', '#8a4a3b'],
};

const BLOSSOM_KINDS = {
  lotus: ['#fff3e6', '#ff5c9c'], // cream heart, hot-pink tips
  rose: ['#ff7fb0', '#ffd0e2'], // deep pink heart fading to shell pink
  white: ['#fbf4d2', '#ffffff'], // all white, a breath of yellow at the heart
  blush: ['#fff1e4', '#ffa1c0'],
  sunrise: ['#ffe09a', '#ff86a6'],
};
const BLOSSOM_ORDER = ['lotus', 'white', 'rose', 'blush', 'lotus', 'white', 'sunrise'];

const PETAL_COLOURS = ['#ffcfe0', '#ffc0d7', '#ffe3ec', '#ffb1cd', '#fff0f4'];
const LEAF_COLOURS = ['#a2d040', '#7ab93d', '#c8d046', '#dfb53a', '#8fc640'];

function jitter(rgb, rng, amount) {
  const k = 1 + (rng.float() - 0.5) * amount;
  const w = (rng.float() - 0.5) * amount * 0.6; // warm ↔ cool
  return [rgb[0] * k * (1 + w), rgb[1] * k, rgb[2] * k * (1 - w)];
}

/** Fraction of a disc that lies inside the visible rectangle (cheap 8 × 8 estimate). */
function visibleFraction(x, z, r, hw, hh) {
  if (Math.abs(x) + r <= hw && Math.abs(z) + r <= hh) return 1;
  let inside = 0;
  let total = 0;
  for (let j = 0; j < 8; j++) {
    for (let i = 0; i < 8; i++) {
      const px = ((i + 0.5) / 4 - 1) * r;
      const pz = ((j + 0.5) / 4 - 1) * r;
      if (px * px + pz * pz > r * r) continue;
      total++;
      if (Math.abs(x + px) <= hw && Math.abs(z + pz) <= hh) inside++;
    }
  }
  return total ? inside / total : 0;
}

/**
 * @param view   ctx.view
 * @param seed   integer
 * @param opts   { inspect, maxPads, maxBlossoms, maxBuds, maxFlecks, coverage, keepOut }
 *               keepOut: [{ kind, x0, z0, x1, z1 }] – rectangles on the water (world units) kept
 *               clear for the on-screen controls. Nothing grows under the 'dock'; flowers and buds
 *               also stay clear of the others (where messages appear).
 */
export function composeFlora(view, seed, opts = {}) {
  const rng = new Rng(seed);
  const hw = view.halfW;
  const hh = view.halfH;
  const area = view.w * view.h;
  const inspect = !!opts.inspect;
  const maxPads = opts.maxPads ?? 44;
  const maxBlossoms = opts.maxBlossoms ?? 7;
  const maxBuds = opts.maxBuds ?? 4;
  const maxFlecks = opts.maxFlecks ?? 64;
  const coverage = opts.coverage ?? (inspect ? 0.3 : 0.1);
  const keepOut = inspect ? [] : (opts.keepOut ?? []);
  const dockOnly = keepOut.filter((k) => k.kind === 'dock');
  /** Does a disc reach under the controls? (`all`: every zone, otherwise only the dock) */
  const underHud = (x, z, r, all) => {
    for (const k of all ? keepOut : dockOnly) {
      const dx = Math.max(k.x0 - x, 0, x - k.x1);
      const dz = Math.max(k.z0 - z, 0, z - k.z1);
      if (dx * dx + dz * dz < r * r) return true;
    }
    return false;
  };
  /** The nearest spot where such a disc is clear of the dock: toward the corner, or into the pond. */
  const clearOfDock = (x, z, r) => {
    if (!underHud(x, z, r, false)) return [x, z];
    for (let t = 0.05; t < 5; t += 0.05) {
      const sx = x + (x >= 0 ? t : -t);
      if (Math.abs(sx) <= hw - r * 0.3 && !underHud(sx, z, r, false)) return [sx, z];
      const sz = z + (z >= 0 ? -t : t);
      if (!underHud(x, sz, r, false)) return [x, sz];
    }
    return [x, z];
  };

  const pads = [];
  const blossoms = [];
  const buds = [];
  const flecks = [];

  // --- sites -----------------------------------------------------------------------------------
  const wide = view.w >= view.h;
  const halfLong = wide ? hw : hh;
  const halfShort = wide ? hh : hw;
  const long = halfLong * 2;
  const short = halfShort * 2;
  const pl = rng.sign(); // which end of the long axis the main colony takes
  const ps = rng.sign(); // …and which side
  const toXZ = (l, s) => (wide ? [l, s] : [s, l]);
  const squarish = long / short < 1.3;
  const big = !inspect && long > 16; // a large desktop: the other two corners get a few pads too

  const sites = [];
  const addSite = (l, s, rl, rs, share, heroR, maxR, corner) => {
    let [ax, az] = toXZ(l, s);
    const [rx, rz] = toXZ(rl, rs);
    if (!corner) {
      // an accent on the edge the dock sits on moves along that edge, out of the dock's stretch of it
      for (const k of dockOnly) {
        const m = 0.62 * rx;
        const sameEdge = Math.abs(az) > hh - 1e-6 && (az > 0 ? k.z1 > hh - 1.2 : k.z0 < -hh + 1.2);
        if (sameEdge && ax > k.x0 - m && ax < k.x1 + m) {
          const to = ax >= (k.x0 + k.x1) / 2 ? k.x1 + m : k.x0 - m;
          ax = clamp(to, -hw * 0.86, hw * 0.86);
        }
      }
    }
    sites.push({ ax, az, rx, rz, share, heroR, maxR, corner, ph: rng.range(0, TAU), pads: [], blossoms: 0, used: 0 });
  };
  const k = inspect ? 1.25 : 1;
  // main colony (corner), its counterweight (opposite corner), two accents on the long edges
  addSite(pl * halfLong, ps * halfShort, clamp(0.31 * long, 2.7, 5.4) * k, clamp(0.4 * short, 2.4, 4.1) * k, big ? 0.38 : 0.45, rng.range(0.63, 0.7), 0.6, true);
  addSite(-pl * halfLong, -ps * halfShort, clamp(0.22 * long, 2.1, 3.9) * k, clamp(0.31 * short, 1.8, 3.1) * k, big ? 0.25 : 0.29, rng.range(0.52, 0.6), 0.52, true);
  if (!inspect) {
    addSite(-pl * halfLong * rng.range(0.18, 0.46), ps * halfShort, rng.range(1.5, 2.1), rng.range(1.15, 1.5), squarish ? 0.26 : 0.15, rng.range(0.4, 0.48), 0.42, false);
    if (!squarish) addSite(pl * halfLong * rng.range(0.12, 0.42), -ps * halfShort, rng.range(1.4, 1.9), rng.range(1.0, 1.35), 0.11, rng.range(0.34, 0.42), 0.38, false);
    if (big) {
      addSite(pl * halfLong, -ps * halfShort, rng.range(1.9, 2.5), rng.range(1.5, 1.9), 0.09, rng.range(0.42, 0.5), 0.44, true);
      addSite(-pl * halfLong, ps * halfShort, rng.range(1.7, 2.2), rng.range(1.3, 1.7), 0.07, rng.range(0.36, 0.44), 0.4, true);
    }
  }
  let shareSum = 0;
  for (const s of sites) shareSum += s.share;
  const budget = Math.min(coverage * area, maxPads * 0.52); // (0.52 ≈ area of an average pad)

  // blossoms per site
  const nBlossoms = inspect ? Math.min(3, maxBlossoms) : clamp(Math.round(area / 17), 3, maxBlossoms);
  {
    const split = [0.42, 0.28, 0.15, 0.1, 0.05, 0.05];
    let left = nBlossoms;
    for (let i = 0; i < sites.length && left > 0; i++) {
      const n = i === sites.length - 1 ? left : Math.min(left, Math.max(1, Math.round(nBlossoms * split[i])));
      sites[i].blossoms = n;
      left -= n;
    }
    if (left > 0) sites[0].blossoms += left;
  }

  // --- helpers ---------------------------------------------------------------------------------
  const kx = hw * 0.58;
  const kz = hh * 0.5;
  const inRegion = (site, x, z) => {
    const dx = (x - site.ax) / site.rx;
    const dz = (z - site.az) / site.rz;
    const th = Math.atan2(dz, dx);
    const wob = 1 + 0.15 * Math.sin(th * 3 + site.ph) + 0.09 * Math.sin(th * 5 + site.ph * 2.3);
    return Math.sqrt(dx * dx + dz * dz) <= wob;
  };
  const padFits = (site, x, z, r) => {
    if (Math.abs(x) > hw + r * 0.3 || Math.abs(z) > hh + r * 0.3) return false; // must show most of itself
    if (!inRegion(site, x, z)) return false;
    if (!inspect) {
      const m = 1 + r / Math.min(kx, kz);
      if ((x / kx) ** 2 + (z / kz) ** 2 < m * m) return false; // the middle belongs to the koi
    }
    if (underHud(x, z, r * 0.9, false)) return false; // …and nothing hides under the controls
    for (const p of pads) {
      const d = Math.hypot(p.x - x, p.z - z);
      if (d < p.r + r + 0.014) return false;
    }
    for (const b of blossoms) {
      const d = Math.hypot(b.x - x, b.z - z);
      if (d < r + b.r * 0.34) return false;
    }
    return true;
  };

  let youngLeft = 3;
  let yellowLeft = 2;
  let rollLeft = 5;

  const addPad = (site, x, z, r, hero) => {
    let kind = 'fresh';
    const roll = rng.float();
    if (hero) kind = 'fresh';
    else if (r < 0.335 && youngLeft > 0 && roll < 0.42) {
      kind = 'young';
      youngLeft--;
    } else if (r >= 0.36 && yellowLeft > 0 && roll < 0.14) {
      kind = 'yellowing';
      yellowLeft--;
    } else if (roll < 0.5) kind = 'fresh';
    else if (roll < 0.76) kind = 'spring';
    else kind = 'deep';
    const [ci, co] = PAD_KINDS[kind];
    let curl = 0;
    let curlAng = Math.PI;
    if (r >= 0.4 && rollLeft > 0 && rng.float() < (hero ? 0.7 : 0.3)) {
      curl = rng.range(0.7, 1);
      curlAng = rng.range(1.1, TAU - 1.1);
      rollLeft--;
    }
    const pad = {
      x, z, r,
      rot: rng.range(0, TAU),
      seed: rng.float(),
      notch: rng.range(0.13, 0.3),
      ell: rng.range(0, 0.05),
      fillet: rng.range(0.12, 0.2),
      curl,
      curlAng,
      kind,
      inner: jitter(tint(ci), rng, 0.16),
      outer: jitter(tint(co), rng, 0.16),
      yellow: kind === 'yellowing' ? rng.range(0.6, 0.95) : rng.float() < 0.15 ? rng.range(0.12, 0.3) : 0,
      red: kind === 'young' ? 1 : rng.float() < 0.3 ? rng.range(0.25, 0.6) : 0,
      beads: rng.float() < 0.75 ? rng.range(0.25, 0.9) : 0.06,
      layer: 0,
      lift: 0,
      site: sites.indexOf(site),
      blossom: -1,
    };
    pads.push(pad);
    site.pads.push(pad);
    site.used += Math.PI * r * r * visibleFraction(x, z, r, hw, hh);
    return pad;
  };

  const addBlossom = (site, hero) => {
    if (blossoms.length >= maxBlossoms || !site.pads.length) return null;
    const rb = hero ? rng.range(0.44, 0.48) : rng.range(0.33, 0.42);
    let best = null;
    let bestScore = -1e9;
    for (let t = 0; t < 90; t++) {
      // prefer the larger pads of the colony as hosts
      const host = site.pads[Math.floor(Math.pow(rng.float(), 1.8) * site.pads.length)];
      const on = host.r > rb * 1.3 && host.blossom < 0 && rng.float() < 0.45;
      const toCentre = Math.atan2(-host.z, -host.x);
      const ang = toCentre + rng.range(-1.5, 1.5);
      const d = on ? host.r * rng.range(0, 0.22) : host.r + rb * rng.range(0.3, 0.62);
      const x = host.x + Math.cos(ang) * d;
      const z = host.z + Math.sin(ang) * d;
      if (Math.abs(x) > hw - rb - 0.1 || Math.abs(z) > hh - rb - 0.1) continue; // never cut by the frame
      if (underHud(x, z, rb + 0.08, true)) continue; // nor hidden behind the controls
      let ok = true;
      for (const b of blossoms) {
        if (Math.hypot(b.x - x, b.z - z) < (b.r + rb) * 1.08 + 0.3) ok = false;
      }
      if (!ok) continue;
      for (const p of pads) {
        if (p === host) continue;
        if (Math.hypot(p.x - x, p.z - z) < p.r + rb * (on ? 0.1 : 0.34)) ok = false;
      }
      if (!ok) continue;
      // a flower wants to be seen: lean toward the open water, away from the frame
      const edge = Math.min(hw - Math.abs(x), hh - Math.abs(z));
      const score = Math.min(edge, 1.6) * 0.9 + (on ? 0.25 : 0) + rng.float() * 0.6;
      if (score > bestScore) {
        bestScore = score;
        best = { x, z, host, on };
      }
    }
    if (!best) return null;
    const name = BLOSSOM_ORDER[blossoms.length % BLOSSOM_ORDER.length];
    const [cb, ct] = BLOSSOM_KINDS[name];
    const index = blossoms.length;
    const blossom = {
      x: best.x, z: best.z, r: rb,
      rot: rng.range(0, TAU),
      // most are wide open; now and then one is still a cup
      open: hero ? 1 : index % 4 === 2 ? rng.range(0.58, 0.7) : rng.range(0.84, 1),
      seed: rng.float(),
      kind: name,
      base: tint(cb),
      tip: tint(ct),
      host: pads.indexOf(best.host),
      on: best.on,
      site: sites.indexOf(site),
    };
    if (best.on) best.host.blossom = index;
    blossoms.push(blossom);
    return blossom;
  };

  const pickRadius = (site, count) => {
    const u = rng.float();
    let r;
    if (count < 3) r = lerp(0.4, site.maxR, rng.float());
    else if (u < 0.5) r = rng.range(0.25, 0.35);
    else if (u < 0.9) r = rng.range(0.35, 0.48);
    else r = rng.range(0.48, 0.6);
    return Math.min(r, site.maxR);
  };

  // --- grow the colonies -------------------------------------------------------------------------
  for (const site of sites) {
    if (pads.length >= maxPads) break;
    const share = (budget * site.share) / shareSum;
    const cap = Math.max(2, Math.round((maxPads * site.share) / shareSum));
    // hero pad, tucked into the corner / against the edge
    const hr = site.heroR;
    let hx;
    let hz;
    if (site.corner) {
      hx = site.ax - Math.sign(site.ax) * hr * rng.range(0.8, 1.2);
      hz = site.az - Math.sign(site.az) * hr * rng.range(0.7, 1.1);
    } else {
      const onX = Math.abs(Math.abs(site.ax) - hw) < 1e-6; // sits on a left / right edge
      hx = onX ? site.ax - Math.sign(site.ax) * hr * rng.range(0.5, 0.95) : site.ax + rng.range(-0.3, 0.3);
      hz = onX ? site.az + rng.range(-0.3, 0.3) : site.az - Math.sign(site.az) * hr * rng.range(0.5, 0.95);
    }
    [hx, hz] = clearOfDock(hx, hz, hr * 0.9);
    addPad(site, hx, hz, hr, site === sites[0]);

    let fails = 0;
    let placed = 0;
    const blossomAt = [2, 5, 9, 13];
    let nextBlossom = 0;
    while (site.used < share && site.pads.length < cap && pads.length < maxPads && fails < 320) {
      if (nextBlossom < site.blossoms && site.pads.length > blossomAt[nextBlossom]) {
        addBlossom(site, site === sites[0] && nextBlossom === 0);
        nextBlossom++;
      }
      const parent = site.pads[Math.floor(Math.pow(rng.float(), 1.4) * site.pads.length)];
      const r = pickRadius(site, site.pads.length);
      const ang = rng.range(0, TAU);
      const gap = rng.float() < 0.82 ? rng.range(0.016, 0.06) : rng.range(0.1, 0.34);
      const x = parent.x + Math.cos(ang) * (parent.r + r + gap);
      const z = parent.z + Math.sin(ang) * (parent.r + r + gap);
      if (!padFits(site, x, z, r)) {
        fails++;
        continue;
      }
      addPad(site, x, z, r, false);
      placed++;
    }
    while (nextBlossom < site.blossoms) {
      addBlossom(site, site === sites[0] && nextBlossom === 0);
      nextBlossom++;
    }
    void placed;
  }
  // any blossoms that found no room in their own colony try the others
  for (let guard = 0; blossoms.length < nBlossoms && guard < 8; guard++) {
    addBlossom(sites[guard % sites.length], false);
  }

  // --- stacking order: neighbours get different lifts so jostling pads never z-fight ------------
  for (let i = 0; i < pads.length; i++) {
    const used = [false, false, false, false, false, false];
    for (let j = 0; j < i; j++) {
      const d = Math.hypot(pads[i].x - pads[j].x, pads[i].z - pads[j].z);
      if (d < pads[i].r + pads[j].r + 0.7) used[pads[j].layer] = true;
    }
    let layer = 0;
    while (layer < 5 && used[layer]) layer++;
    pads[i].layer = layer;
    pads[i].lift = 0.004 + layer * 0.013;
  }
  // each pad remembers the blossom that shades it
  for (const p of pads) {
    let bestD = 1e9;
    p.blossom = -1;
    for (let b = 0; b < blossoms.length; b++) {
      const d = Math.hypot(blossoms[b].x - p.x, blossoms[b].z - p.z) - p.r - blossoms[b].r * 1.15;
      if (d < 0 && d < bestD) {
        bestD = d;
        p.blossom = b;
      }
    }
  }

  // --- buds --------------------------------------------------------------------------------------
  const nBuds = inspect ? Math.min(2, maxBuds) : clamp(Math.round(nBlossoms * 0.6), 2, maxBuds);
  for (let t = 0; t < 400 && buds.length < nBuds && pads.length; t++) {
    // beside a blossom's host pad if possible – buds and flowers come from the same plant
    const b = blossoms.length ? blossoms[(buds.length + t) % blossoms.length] : null;
    const host = b && t < 200 ? pads[b.host] : pads[Math.floor(rng.float() * pads.length)];
    const ang = rng.range(0, TAU);
    const len = rng.range(0.27, 0.36);
    const d = host.r + rng.range(0.03, 0.12);
    const x = host.x + Math.cos(ang) * d;
    const z = host.z + Math.sin(ang) * d;
    if (Math.abs(x) > hw - 0.4 || Math.abs(z) > hh - 0.4) continue;
    if (underHud(x, z, 0.3, true)) continue;
    let ok = true;
    for (const p of pads) if (p !== host && Math.hypot(p.x - x, p.z - z) < p.r + 0.1) ok = false;
    for (const o of blossoms) if (Math.hypot(o.x - x, o.z - z) < o.r * 0.95 + 0.12) ok = false;
    for (const o of buds) if (Math.hypot(o.x - x, o.z - z) < 0.8) ok = false;
    if (!ok) continue;
    const name = b ? b.kind : 'lotus';
    const [cb, ct] = BLOSSOM_KINDS[name === 'white' ? 'blush' : name];
    buds.push({
      x, z, len,
      dir: ang + rng.range(-0.5, 0.5), // leans away from its pad
      tilt: rng.range(0.62, 0.98),
      seed: rng.float(),
      plump: rng.range(0.25, 0.29),
      base: mixRgb(tint(cb), tint(ct), 0.35),
      tip: tint(name === 'rose' ? '#ff5c9c' : ct),
      host: pads.indexOf(host),
    });
  }

  // --- drifting petals and leaves ------------------------------------------------------------------
  const wind = (pl > 0 ? Math.PI : 0) + rng.range(-0.45, 0.45); // drifts away from the main colony's end… or toward it
  const nFlecks = inspect ? 14 : clamp(Math.round(area * 0.37), 25, Math.min(60, maxFlecks));
  const bx = hw + 0.7;
  const bz = hh + 0.7;
  const groups = [];
  for (let i = 0; i < 4; i++) groups.push([rng.range(-hw, hw) * 0.8, rng.range(-hh, hh) * 0.8]);
  const bigPads = pads.filter((p) => p.r >= 0.42 && p.blossom < 0 && Math.abs(p.x) < hw - 0.2 && Math.abs(p.z) < hh - 0.2);
  const nResting = Math.min(bigPads.length, inspect ? 2 : Math.round(nFlecks * 0.1));
  for (let i = 0; i < nFlecks; i++) {
    const leaf = i % 5 === 4; // one in five is a little leaf
    const f = {
      x: 0, z: 0,
      rot: rng.range(0, TAU),
      size: leaf ? rng.range(0.17, 0.25) : rng.range(0.105, 0.16),
      kind: leaf ? 1 : 0,
      seed: rng.float(),
      col: jitter(tint(rng.pick(leaf ? LEAF_COLOURS : PETAL_COLOURS)), rng, 0.1),
      host: -1,
      hx: 0, hz: 0,
    };
    if (i < nResting && !leaf) {
      // resting on a pad
      const p = bigPads[i];
      const a = rng.range(0, TAU);
      const d = p.r * rng.range(0.15, 0.55);
      f.host = pads.indexOf(p);
      f.hx = Math.cos(a) * d;
      f.hz = Math.sin(a) * d;
      f.x = p.x + f.hx;
      f.z = p.z + f.hz;
    } else {
      for (let t = 0; t < 30; t++) {
        if (rng.float() < 0.45) {
          const g = groups[i % groups.length];
          const along = rng.gauss() * 1.0;
          const across = rng.gauss() * 0.45;
          f.x = g[0] + Math.cos(wind) * along - Math.sin(wind) * across;
          f.z = g[1] + Math.sin(wind) * along + Math.cos(wind) * across;
        } else {
          f.x = rng.range(-bx, bx);
          f.z = rng.range(-bz, bz);
        }
        let clear = Math.abs(f.x) < bx && Math.abs(f.z) < bz;
        for (const p of pads) if (Math.hypot(p.x - f.x, p.z - f.z) < p.r + 0.12) clear = false;
        for (const b of blossoms) if (Math.hypot(b.x - f.x, b.z - f.z) < b.r + 0.1) clear = false;
        if (clear) break;
      }
    }
    flecks.push(f);
  }

  // --- bookkeeping ---------------------------------------------------------------------------------
  let padArea = 0;
  for (const p of pads) padArea += Math.PI * p.r * p.r * visibleFraction(p.x, p.z, p.r, hw, hh);

  return { pads, blossoms, buds, flecks, wind, bounds: { x: bx, z: bz }, coverage: padArea / area, sites };
}
