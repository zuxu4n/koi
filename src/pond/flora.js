// Things floating on the water: lily pads, water-lily blossoms and buds, drifting petals and leaves.
//
// Contract: createFlora(ctx) → { update(dt, time), resize(view), dispose() }.
//
// WHO DOES WHAT
//   flora-layout.js    composition – where everything goes for a given frame size (deterministic)
//   flora-pads.js      lily pad mesh + shaders, and the contact decals that seat things on the water
//   flora-blossoms.js  blossom + bud meshes and shaders
//   flora-flecks.js    drifting petals / leaves
//   flora.js (here)    the little rigid-body world they live in, and the instance buffers
//
// MOTION
//   The GPU does the water: every vertex shader samples the live ripple simulation, so pads drape
//   and tilt, blossoms rock and petals bob with each ripple, for free and in perfect sync.
//   The CPU does the horizontal drift, with a few dozen bodies and no allocations per frame:
//     • pads are tethered to their anchor by a soft spring (their stalk), wander lazily, shove
//       each other, and get pushed outward when the ring of a splash passes under them;
//     • a koi landing ON a pad knocks it aside, spins it, wets it and tips off any petal resting
//       there;
//     • blossoms and buds travel with their pad;
//     • petals and leaves drift with a slow, wandering breeze, slip around pads, wrap at the
//       edges, get swept along by a finger dragged through the water and scattered by splashes;
//     • every so often a petal that has drifted out of sight comes fluttering down from above
//       instead, landing on the water with a tiny ring – or on a pad, where it rests for a while.
//
// URL switches (development): flora=1 shows the flora in the koi specimen view (hidden there by
// default), petalfall=0 turns the falling petals off.

import { CONFIG } from '../core/config.js';
import { clamp, damp } from '../core/rng.js';
import { composeFlora } from './flora-layout.js';
import { createPads } from './flora-pads.js';
import { createBlossoms } from './flora-blossoms.js';
import { createFlecks } from './flora-flecks.js';

const MAX_PADS = 44;
const MAX_BLOSSOMS = 7;
const MAX_BUDS = 4;
const MAX_FLECKS = 64;
const MAX_HALOS = MAX_PADS + MAX_BLOSSOMS + MAX_BUDS;
const MAX_SITES = 8;
const WAVES = 8; // splash rings being tracked at once
const WAVE_TTL = 3.2;
const BLOSSOM_LIFT = 0.085; // above every pad layer
const WATER_LIFT = 0.006;
const ON_PAD = 0.012; // how far a resting petal sits above its pad
const MARGIN = 0.7; // petals wrap this far outside the frame
const RESIZE_BAND = 0.08; // a resize smaller than this slides the colonies instead of re-composing

const f32 = (n) => new Float32Array(n);

export function createFlora(ctx) {
  const rng = ctx.rng.fork();
  const layoutSeed = rng.int(1, 0x7fffffff);
  const q = new URLSearchParams(window.location.search);
  const hidden = ctx.params.specimen && q.get('flora') !== '1'; // keep the koi specimen sheet clean
  const inspect = ctx.params.zoom > 0;
  const petalFall = q.get('petalfall') !== '0' && !inspect;

  const pads = createPads(ctx, MAX_PADS, MAX_HALOS);
  const blossoms = createBlossoms(ctx, MAX_BLOSSOMS, MAX_BUDS);
  const flecks = createFlecks(ctx, MAX_FLECKS);

  // --- state (struct of arrays) ----------------------------------------------------------------
  const P = {
    n: 0, x: f32(MAX_PADS), z: f32(MAX_PADS), ax: f32(MAX_PADS), az: f32(MAX_PADS), vx: f32(MAX_PADS), vz: f32(MAX_PADS),
    rot: f32(MAX_PADS), rot0: f32(MAX_PADS), vr: f32(MAX_PADS), r: f32(MAX_PADS), lift: f32(MAX_PADS), wet: f32(MAX_PADS),
    ph: f32(MAX_PADS), inv: f32(MAX_PADS), blossom: new Int8Array(MAX_PADS), site: new Uint8Array(MAX_PADS),
    guests: new Uint8Array(MAX_PADS), // petals resting on it
  };
  const B = {
    n: 0, x: f32(MAX_BLOSSOMS), z: f32(MAX_BLOSSOMS), ax: f32(MAX_BLOSSOMS), az: f32(MAX_BLOSSOMS), vx: f32(MAX_BLOSSOMS), vz: f32(MAX_BLOSSOMS),
    rot: f32(MAX_BLOSSOMS), rot0: f32(MAX_BLOSSOMS), r: f32(MAX_BLOSSOMS), open: f32(MAX_BLOSSOMS), wet: f32(MAX_BLOSSOMS),
    spin: f32(MAX_BLOSSOMS), turn: f32(MAX_BLOSSOMS), // set turning by a koi landing on it: rate, angle turned so far
    host: new Int8Array(MAX_BLOSSOMS), on: new Uint8Array(MAX_BLOSSOMS), site: new Uint8Array(MAX_BLOSSOMS),
  };
  const D = {
    n: 0, x: f32(MAX_BUDS), z: f32(MAX_BUDS), ax: f32(MAX_BUDS), az: f32(MAX_BUDS), dir: f32(MAX_BUDS), dir0: f32(MAX_BUDS),
    len: f32(MAX_BUDS), host: new Int8Array(MAX_BUDS), site: new Uint8Array(MAX_BUDS),
  };
  const F = {
    n: 0, x: f32(MAX_FLECKS), z: f32(MAX_FLECKS), vx: f32(MAX_FLECKS), vz: f32(MAX_FLECKS), rot: f32(MAX_FLECKS), rot0: f32(MAX_FLECKS),
    spin: f32(MAX_FLECKS), spin0: f32(MAX_FLECKS), size: f32(MAX_FLECKS), drift: f32(MAX_FLECKS), ph: f32(MAX_FLECKS),
    hx: f32(MAX_FLECKS), hz: f32(MAX_FLECKS), lift: f32(MAX_FLECKS), host: new Int8Array(MAX_FLECKS), kind: new Uint8Array(MAX_FLECKS),
    rest: f32(MAX_FLECKS), // seconds a resting petal still stays on its pad
    air: f32(MAX_FLECKS), fall: f32(MAX_FLECKS), tum: f32(MAX_FLECKS), ox: f32(MAX_FLECKS), oz: f32(MAX_FLECKS), // falling from above
  };
  const wave = { x: f32(WAVES), z: f32(WAVES), age: f32(WAVES), pow: f32(WAVES), live: new Uint8Array(WAVES) };
  const siteFx = f32(MAX_SITES); // where each colony is anchored, as a fraction of the half frame
  const siteFz = f32(MAX_SITES);

  let layout = null;
  let wind = 0;
  let halfW = 6;
  let halfH = 4;
  let boundX = 8;
  let boundZ = 5;
  let baseW = 0; // the frame the current layout was composed for
  let baseH = 0;
  let fallTimer = 4;
  let lcg = (layoutSeed ^ 0x9e3779b9) >>> 0;
  const rand = () => {
    lcg = (Math.imul(lcg, 1664525) + 1013904223) >>> 0;
    return lcg / 4294967296;
  };
  const touch = { x: 0, z: 0, t: -10 };
  const info = { pads: 0, blossoms: 0, buds: 0, flecks: 0, triangles: 0, coverage: 0 };

  // --- layout → state ------------------------------------------------------------------------------
  function build(view) {
    // the parts the on-screen controls would cover if the pond filled the window, as rectangles on the
    // water (shown smaller it sits above them, but the planting is the same at any size); they are
    // centred on the window, and so is the pond, however much wider than it the pond is laid out, and
    // they are as far up from the foot of the window as from the foot of the pond, however much taller
    const keepOut = [];
    const zones = ctx.hud && ctx.hud.zones ? ctx.hud.zones() : [];
    const cx = (view.page ? view.page.w : view.cssW) / 2;
    const foot = view.page ? view.page.h : view.cssH;
    for (const k of zones) {
      keepOut.push({
        kind: k.kind,
        x0: (k.x - cx) * view.unitsPerPx,
        z0: (k.y - foot) * view.unitsPerPx + view.halfH,
        x1: (k.x + k.w - cx) * view.unitsPerPx,
        z1: (k.y + k.h - foot) * view.unitsPerPx + view.halfH,
      });
    }
    layout = composeFlora(view, layoutSeed, {
      inspect,
      maxPads: MAX_PADS,
      maxBlossoms: MAX_BLOSSOMS,
      maxBuds: MAX_BUDS,
      maxFlecks: MAX_FLECKS,
      keepOut,
    });
    if (hidden) layout.pads.length = layout.blossoms.length = layout.buds.length = layout.flecks.length = 0;
    wind = layout.wind;
    halfW = view.halfW;
    halfH = view.halfH;
    boundX = halfW + MARGIN;
    boundZ = halfH + MARGIN;
    baseW = view.w;
    baseH = view.h;
    for (let s = 0; s < MAX_SITES; s++) {
      const site = layout.sites[s];
      siteFx[s] = site ? site.ax / halfW : 0;
      siteFz[s] = site ? site.az / halfH : 0;
    }

    P.n = layout.pads.length;
    for (let i = 0; i < P.n; i++) {
      const p = layout.pads[i];
      P.x[i] = P.ax[i] = p.x;
      P.z[i] = P.az[i] = p.z;
      P.vx[i] = P.vz[i] = P.vr[i] = 0;
      P.rot[i] = P.rot0[i] = p.rot;
      P.r[i] = p.r;
      P.lift[i] = p.lift;
      P.wet[i] = 0;
      P.ph[i] = p.seed * 60;
      P.inv[i] = Math.pow(0.45 / p.r, 1.3);
      P.blossom[i] = p.blossom;
      P.site[i] = p.site;
      P.guests[i] = 0;
    }
    B.n = layout.blossoms.length;
    for (let i = 0; i < B.n; i++) {
      const b = layout.blossoms[i];
      B.x[i] = B.ax[i] = b.x;
      B.z[i] = B.az[i] = b.z;
      B.vx[i] = B.vz[i] = 0;
      B.spin[i] = B.turn[i] = 0;
      B.rot[i] = B.rot0[i] = b.rot;
      B.r[i] = b.r;
      B.open[i] = b.open;
      B.wet[i] = 0;
      B.host[i] = b.host;
      B.on[i] = b.on ? 1 : 0;
      B.site[i] = b.site;
    }
    D.n = layout.buds.length;
    for (let i = 0; i < D.n; i++) {
      const d = layout.buds[i];
      D.x[i] = D.ax[i] = d.x;
      D.z[i] = D.az[i] = d.z;
      D.dir[i] = D.dir0[i] = d.dir;
      D.len[i] = d.len;
      D.host[i] = d.host;
      D.site[i] = d.host >= 0 ? layout.pads[d.host].site : 0;
    }
    F.n = layout.flecks.length;
    for (let i = 0; i < F.n; i++) {
      const f = layout.flecks[i];
      F.x[i] = f.x;
      F.z[i] = f.z;
      F.vx[i] = F.vz[i] = 0;
      F.rot[i] = F.rot0[i] = f.rot;
      F.spin0[i] = F.spin[i] = (f.seed - 0.5) * 0.3;
      F.size[i] = f.size;
      F.drift[i] = 0.55 + f.seed * 0.9;
      F.ph[i] = f.seed * 50;
      F.kind[i] = f.kind;
      F.host[i] = f.host;
      F.hx[i] = f.hx;
      F.hz[i] = f.hz;
      F.lift[i] = f.host >= 0 ? layout.pads[f.host].lift + ON_PAD : WATER_LIFT;
      F.rest[i] = 25 + 70 * f.seed;
      F.air[i] = F.fall[i] = F.tum[i] = F.ox[i] = F.oz[i] = 0;
      if (f.host >= 0) P.guests[f.host]++;
    }
    wave.live.fill(0);
    fallTimer = 3 + 4 * rand();

    writeStatic();
    writeDynamic(true);
    pads.setCount(P.n);
    pads.setHaloCount(P.n + B.n + D.n);
    blossoms.setCount(B.n, D.n);
    flecks.setCount(F.n);

    info.pads = P.n;
    info.blossoms = B.n;
    info.buds = D.n;
    info.flecks = F.n;
    info.coverage = layout.coverage;
    info.triangles = Math.round(
      P.n * pads.triangles + (P.n + B.n + D.n) * 2 + B.n * blossoms.triangles + D.n * blossoms.budTriangles + F.n * flecks.triangles,
    );
  }

  // A small change of the frame (a window edge being dragged, a browser bar sliding away): the
  // colonies keep their shape and simply follow the corner / edge they are anchored to.
  function slide(view) {
    const dw = view.halfW - halfW;
    const dh = view.halfH - halfH;
    halfW = view.halfW;
    halfH = view.halfH;
    boundX = halfW + MARGIN;
    boundZ = halfH + MARGIN;
    if (dw === 0 && dh === 0) return;
    for (let i = 0; i < P.n; i++) {
      const dx = siteFx[P.site[i]] * dw;
      const dz = siteFz[P.site[i]] * dh;
      P.x[i] += dx;
      P.ax[i] += dx;
      P.z[i] += dz;
      P.az[i] += dz;
    }
    for (let i = 0; i < B.n; i++) {
      const dx = siteFx[B.site[i]] * dw;
      const dz = siteFz[B.site[i]] * dh;
      B.x[i] += dx;
      B.ax[i] += dx;
      B.z[i] += dz;
      B.az[i] += dz;
    }
    for (let i = 0; i < D.n; i++) {
      const dx = siteFx[D.site[i]] * dw;
      const dz = siteFz[D.site[i]] * dh;
      D.x[i] += dx;
      D.ax[i] += dx;
      D.z[i] += dz;
      D.az[i] += dz;
    }
    for (let i = 0; i < F.n; i++) {
      const h = F.host[i];
      if (h < 0) continue;
      F.x[i] += siteFx[P.site[h]] * dw;
      F.z[i] += siteFz[P.site[h]] * dh;
    }
    writeDynamic(false);
  }

  // Everything that never changes after layout.
  function writeStatic() {
    const a = pads.attrs;
    for (let i = 0; i < P.n; i++) {
      const p = layout.pads[i];
      const k = i * 4;
      a.iA.array[k + 2] = p.r;
      a.iB.array[k] = p.lift;
      a.iB.array[k + 1] = p.seed;
      a.iB.array[k + 3] = p.curl;
      a.iC.array[k] = p.notch;
      a.iC.array[k + 1] = p.ell;
      a.iC.array[k + 2] = p.curlAng;
      a.iC.array[k + 3] = p.fillet;
      a.iD.array[k + 3] = p.beads;
      a.iE.array[k] = p.inner[0];
      a.iE.array[k + 1] = p.inner[1];
      a.iE.array[k + 2] = p.inner[2];
      a.iE.array[k + 3] = p.yellow;
      a.iF.array[k] = p.outer[0];
      a.iF.array[k + 1] = p.outer[1];
      a.iF.array[k + 2] = p.outer[2];
      a.iF.array[k + 3] = p.red;
    }
    const b = blossoms.attrs;
    for (let i = 0; i < B.n; i++) {
      const s = layout.blossoms[i];
      const k = i * 4;
      b.iA.array[k + 2] = BLOSSOM_LIFT;
      b.iA.array[k + 3] = s.r;
      b.iB.array[k + 1] = s.open;
      b.iB.array[k + 2] = s.seed;
      b.iC.array[k] = s.base[0];
      b.iC.array[k + 1] = s.base[1];
      b.iC.array[k + 2] = s.base[2];
      b.iD.array[k] = s.tip[0];
      b.iD.array[k + 1] = s.tip[1];
      b.iD.array[k + 2] = s.tip[2];
    }
    const d = blossoms.budAttrs;
    for (let i = 0; i < D.n; i++) {
      const s = layout.buds[i];
      const k = i * 4;
      d.iA.array[k + 2] = 0.03;
      d.iA.array[k + 3] = s.len;
      d.iB.array[k + 1] = s.tilt;
      d.iB.array[k + 2] = s.seed;
      d.iB.array[k + 3] = s.plump;
      d.iC.array[k] = s.base[0];
      d.iC.array[k + 1] = s.base[1];
      d.iC.array[k + 2] = s.base[2];
      d.iD.array[k] = s.tip[0];
      d.iD.array[k + 1] = s.tip[1];
      d.iD.array[k + 2] = s.tip[2];
    }
    const f = flecks.attrs;
    for (let i = 0; i < F.n; i++) {
      const s = layout.flecks[i];
      const k = i * 4;
      f.fA.array[k + 3] = s.size;
      f.fB.array[k] = s.kind;
      f.fB.array[k + 1] = s.seed;
      f.fC.array[k] = s.col[0];
      f.fC.array[k + 1] = s.col[1];
      f.fC.array[k + 2] = s.col[2];
    }
    const h = pads.hattrs;
    for (let i = 0; i < P.n; i++) {
      const p = layout.pads[i];
      const k = i * 4;
      h.hA.array[k + 2] = p.r;
      h.hB.array[k] = p.lift;
      h.hB.array[k + 1] = p.seed;
      h.hB.array[k + 2] = 0;
      h.hB.array[k + 3] = 1;
      h.hC.array[k] = p.notch;
      h.hC.array[k + 1] = p.ell;
      h.hC.array[k + 2] = p.r * 0.6;
      h.hC.array[k + 3] = p.fillet;
      h.hD.array[k] = p.curl;
      h.hD.array[k + 1] = p.curlAng;
    }
    for (let i = 0; i < B.n; i++) {
      const s = layout.blossoms[i];
      const k = (P.n + i) * 4;
      h.hA.array[k + 2] = s.r * (0.45 + 0.55 * s.open);
      h.hA.array[k + 3] = 0;
      h.hB.array[k] = 0.004;
      h.hB.array[k + 1] = s.seed;
      h.hB.array[k + 2] = 1;
      h.hB.array[k + 3] = 1;
      h.hC.array[k] = 0;
      h.hC.array[k + 1] = 0;
      h.hC.array[k + 2] = s.r * 0.55;
      h.hC.array[k + 3] = 0;
      h.hD.array[k] = 0;
      h.hD.array[k + 1] = 0;
    }
    for (let i = 0; i < D.n; i++) {
      const s = layout.buds[i];
      const k = (P.n + B.n + i) * 4;
      h.hA.array[k + 2] = s.len * 0.5;
      h.hA.array[k + 3] = 0;
      h.hB.array[k] = 0.004;
      h.hB.array[k + 1] = s.seed;
      h.hB.array[k + 2] = 1;
      h.hB.array[k + 3] = 0.75;
      h.hC.array[k] = 0;
      h.hC.array[k + 1] = 0;
      h.hC.array[k + 2] = s.len * 0.4;
      h.hC.array[k + 3] = 0;
      h.hD.array[k] = 0;
      h.hD.array[k + 1] = 0;
    }
  }

  // Everything the simulation moves.
  function writeDynamic(all) {
    const a = pads.attrs;
    const h = pads.hattrs;
    for (let i = 0; i < P.n; i++) {
      const k = i * 4;
      a.iA.array[k] = P.x[i];
      a.iA.array[k + 1] = P.z[i];
      a.iA.array[k + 3] = P.rot[i];
      a.iB.array[k + 2] = P.wet[i];
      const bi = P.blossom[i];
      if (bi >= 0) {
        a.iD.array[k] = B.x[bi];
        a.iD.array[k + 1] = B.z[bi];
        a.iD.array[k + 2] = B.r[bi] * (0.5 + 0.5 * B.open[bi]);
      } else {
        a.iD.array[k + 2] = 0;
      }
      h.hA.array[k] = P.x[i];
      h.hA.array[k + 1] = P.z[i];
      h.hA.array[k + 3] = P.rot[i];
    }
    const b = blossoms.attrs;
    for (let i = 0; i < B.n; i++) {
      const k = i * 4;
      b.iA.array[k] = B.x[i];
      b.iA.array[k + 1] = B.z[i];
      b.iB.array[k] = B.rot[i];
      b.iB.array[k + 3] = B.wet[i];
      const hk = (P.n + i) * 4;
      h.hA.array[hk] = B.x[i];
      h.hA.array[hk + 1] = B.z[i];
    }
    const d = blossoms.budAttrs;
    for (let i = 0; i < D.n; i++) {
      const k = i * 4;
      d.iA.array[k] = D.x[i];
      d.iA.array[k + 1] = D.z[i];
      d.iB.array[k] = D.dir[i];
      const hk = (P.n + B.n + i) * 4;
      h.hA.array[hk] = D.x[i] + Math.cos(D.dir[i]) * D.len[i] * 0.28;
      h.hA.array[hk + 1] = D.z[i] + Math.sin(D.dir[i]) * D.len[i] * 0.28;
    }
    const f = flecks.attrs;
    for (let i = 0; i < F.n; i++) {
      const k = i * 4;
      f.fA.array[k] = F.x[i] + F.ox[i];
      f.fA.array[k + 1] = F.z[i] + F.oz[i];
      f.fA.array[k + 2] = F.rot[i];
      f.fB.array[k + 2] = F.lift[i];
      f.fB.array[k + 3] = F.tum[i];
      f.fC.array[k + 3] = F.air[i];
    }
    pads.commit(all);
    blossoms.commit(all);
    flecks.commit(all);
  }

  // --- events --------------------------------------------------------------------------------------
  function onSplash(e) {
    if (!e || !layout || !(e.kind === 'land' || e.kind === 'exit')) return;
    if (!Number.isFinite(e.x) || !Number.isFinite(e.z)) return;
    const power = clamp((e.power ?? 1) * (e.kind === 'exit' ? 0.45 : 1), 0.1, 1.5);
    // remember the ring so it can push things as it spreads
    let slot = 0;
    let oldest = -1;
    for (let i = 0; i < WAVES; i++) {
      if (!wave.live[i]) {
        slot = i;
        break;
      }
      if (wave.age[i] > oldest) {
        oldest = wave.age[i];
        slot = i;
      }
    }
    wave.x[slot] = e.x;
    wave.z[slot] = e.z;
    wave.age[slot] = 0;
    wave.pow[slot] = power;
    wave.live[slot] = 1;
    if (e.kind !== 'land') return;

    // a koi coming down on (or right next to) a pad: knock it aside, spin it, soak it
    const reach = 1.5 * power + 0.4;
    for (let i = 0; i < P.n; i++) {
      let dx = P.x[i] - e.x;
      let dz = P.z[i] - e.z;
      let d = Math.hypot(dx, dz);
      const wet = 1 - (d - P.r[i]) / reach;
      if (wet > P.wet[i]) P.wet[i] = Math.min(1, wet);
      if (d > P.r[i] + 0.12) continue;
      if (d < 0.02) {
        const a = rand() * Math.PI * 2;
        dx = Math.cos(a);
        dz = Math.sin(a);
        d = 1;
      }
      const kick = (0.45 + 0.4 * power) * Math.min(1.3, P.inv[i]);
      P.vx[i] += (dx / d) * kick;
      P.vz[i] += (dz / d) * kick;
      P.vr[i] += (rand() < 0.5 ? -1 : 1) * (0.5 + 0.7 * rand()) * power;
      if (!P.guests[i]) continue;
      for (let j = 0; j < F.n; j++) {
        if (F.host[j] !== i) continue; // the petal resting here is tipped into the water
        F.host[j] = -1;
        F.vx[j] = (dx / d) * kick * 1.2 + (rand() - 0.5) * 0.6;
        F.vz[j] = (dz / d) * kick * 1.2 + (rand() - 0.5) * 0.6;
        F.spin[j] = (rand() - 0.5) * 5;
      }
      P.guests[i] = 0;
    }
    for (let i = 0; i < B.n; i++) {
      let dx = B.x[i] - e.x;
      let dz = B.z[i] - e.z;
      let d = Math.hypot(dx, dz);
      const wet = 1 - (d - B.r[i]) / reach;
      if (wet > B.wet[i]) B.wet[i] = Math.min(1, wet);
      if (d > B.r[i] + 0.15) continue;
      // a koi coming down on the flower itself: it is shoved aside and sent turning
      if (d < 0.02) {
        const a = rand() * Math.PI * 2;
        dx = Math.cos(a);
        dz = Math.sin(a);
        d = 1;
      }
      B.spin[i] += (rand() < 0.5 ? -1 : 1) * (1.1 + 1.3 * rand()) * power;
      const h = B.host[i];
      const kick = 0.5 + 0.45 * power;
      if (!B.on[i] || h < 0) {
        B.vx[i] += (dx / d) * kick;
        B.vz[i] += (dz / d) * kick;
      } else if (Math.hypot(P.x[h] - e.x, P.z[h] - e.z) > P.r[h] + 0.12) {
        // it rides a pad the koi itself missed: the pad takes the shove (and carries the flower along)
        const k = kick * Math.min(1.3, P.inv[h]);
        P.vx[h] += (dx / d) * k;
        P.vz[h] += (dz / d) * k;
        P.vr[h] += (rand() < 0.5 ? -1 : 1) * 0.4 * power;
      }
    }
  }

  function onTouch(e) {
    if (!e || !layout || !Number.isFinite(e.x) || !Number.isFinite(e.z)) return;
    const now = ctx.time;
    const s = clamp(e.strength ?? 1, 0, 1.5) * (e.kind === 'hover' ? 0.35 : 1);
    let mx = 0;
    let mz = 0;
    if (e.kind !== 'down') {
      if (Number.isFinite(e.dx) && Number.isFinite(e.dz)) {
        // the pointer's own motion since its last report (several fingers never get mixed up)
        mx = clamp(e.dx, -0.6, 0.6);
        mz = clamp(e.dz, -0.6, 0.6);
      } else if (now - touch.t < 0.3) {
        mx = clamp(e.x - touch.x, -0.6, 0.6);
        mz = clamp(e.z - touch.z, -0.6, 0.6);
      }
    }
    touch.x = e.x;
    touch.z = e.z;
    touch.t = now;
    const down = e.kind === 'down' ? 0.3 * s : 0;
    // petals are swept along by the finger's wake (and nudged outward by a tap)
    for (let i = 0; i < F.n; i++) {
      if (F.host[i] >= 0 || F.air[i] > 0) continue;
      const dx = F.x[i] - e.x;
      const dz = F.z[i] - e.z;
      const d2 = dx * dx + dz * dz;
      if (d2 > 1.2) continue;
      const w = Math.exp(-d2 / 0.2);
      const d = Math.sqrt(d2) + 0.05;
      F.vx[i] += mx * 2.0 * w + (dx / d) * down * w;
      F.vz[i] += mz * 2.0 * w + (dz / d) * down * w;
      F.spin[i] += (mx * dz - mz * dx) * 5 * w;
    }
    // pads are heavy: they only budge
    for (let i = 0; i < P.n; i++) {
      const dx = P.x[i] - e.x;
      const dz = P.z[i] - e.z;
      const d = Math.hypot(dx, dz);
      const R = P.r[i] + 0.35;
      if (d > R) continue;
      const w = (1 - d / R) * P.inv[i];
      P.vx[i] += mx * 0.55 * w + (dx / (d + 0.1)) * down * 0.4 * w;
      P.vz[i] += mz * 0.55 * w + (dz / (d + 0.1)) * down * 0.4 * w;
      P.vr[i] += (dx * mz - dz * mx) * 1.4 * w;
    }
  }

  const offSplash = ctx.events.on('splash', onSplash);
  const offTouch = ctx.events.on('touch', onTouch);

  // --- petals from above ------------------------------------------------------------------------------
  // A petal that has drifted out of sight (it is in the wrap margin) is quietly taken up and let
  // fall over the pond instead. Returns false when there is none to spare right now.
  function releasePetal(wx, wz) {
    let pick = -1;
    const start = (rand() * F.n) | 0;
    for (let k = 0; k < F.n; k++) {
      const i = (start + k) % F.n;
      if (F.kind[i] !== 0 || F.host[i] >= 0 || F.air[i] > 0) continue;
      if (Math.abs(F.x[i]) > halfW + 0.3 || Math.abs(F.z[i]) > halfH + 0.3) {
        pick = i;
        break;
      }
    }
    if (pick < 0) return false;
    // where it will come down: now and then on a big pad, otherwise somewhere on the open water
    let tx = 0;
    let tz = 0;
    let ok = false;
    if (P.n > 0 && rand() < 0.3) {
      const p = (rand() * P.n) | 0;
      if (P.r[p] >= 0.38 && P.blossom[p] < 0 && !P.guests[p] && Math.abs(P.x[p]) < halfW - 0.4 && Math.abs(P.z[p]) < halfH - 0.4) {
        const a = rand() * Math.PI * 2;
        const d = P.r[p] * (0.12 + 0.4 * rand());
        tx = P.x[p] + Math.cos(a) * d;
        tz = P.z[p] + Math.sin(a) * d;
        ok = true;
      }
    }
    for (let t = 0; t < 8 && !ok; t++) {
      tx = (rand() * 2 - 1) * halfW * 0.88;
      tz = (rand() * 2 - 1) * halfH * 0.86;
      ok = true;
      for (let b = 0; b < B.n; b++) {
        if (Math.hypot(B.x[b] - tx, B.z[b] - tz) < B.r[b] + 0.12) ok = false;
      }
    }
    if (!ok) return false;
    const i = pick;
    const air = 3.4 + 1.2 * rand();
    const fall = 0.62 + 0.2 * rand();
    const T = air / fall; // the breeze carries it this long: start upwind of the landing spot
    F.x[i] = tx - wx * 1.6 * T;
    F.z[i] = tz - wz * 1.6 * T;
    F.vx[i] = F.vz[i] = 0;
    F.air[i] = air;
    F.fall[i] = fall;
    F.tum[i] = rand() * 6.28;
    F.lift[i] = WATER_LIFT;
    return true;
  }

  function landPetal(i, wx, wz) {
    F.air[i] = 0;
    F.ox[i] = F.oz[i] = 0;
    F.vx[i] = wx * 0.5;
    F.vz[i] = wz * 0.5;
    for (let p = 0; p < P.n; p++) {
      const dx = F.x[i] - P.x[p];
      const dz = F.z[i] - P.z[p];
      if (dx * dx + dz * dz > P.r[p] * P.r[p] * 0.6 || P.blossom[p] >= 0) continue;
      // caught by a pad: it stays a while
      const dr = P.rot[p] - P.rot0[p];
      const c = Math.cos(dr);
      const s = Math.sin(dr);
      F.host[i] = p;
      F.hx[i] = c * dx + s * dz;
      F.hz[i] = -s * dx + c * dz;
      F.rot0[i] = F.rot[i] - dr;
      F.lift[i] = P.lift[p] + ON_PAD;
      F.rest[i] = 30 + 50 * rand();
      P.guests[p]++;
      return;
    }
    if (ctx.water && ctx.water.drop) ctx.water.drop(F.x[i], F.z[i], 0.07, -0.007); // the faintest ring
  }

  // --- simulation --------------------------------------------------------------------------------------
  const C = CONFIG.water.waveSpeed;

  function update(dt, time) {
    if (!layout || dt <= 0) return;

    // spreading splash rings
    let anyWave = false;
    for (let w = 0; w < WAVES; w++) {
      if (!wave.live[w]) continue;
      wave.age[w] += dt;
      if (wave.age[w] > WAVE_TTL) wave.live[w] = 0;
      else anyWave = true;
    }

    // ---- pads ----
    for (let i = 0; i < P.n; i++) {
      const ph = P.ph[i];
      // lazy wander around the anchor; the stalk is a soft, well-damped spring
      const tx = P.ax[i] + 0.05 * Math.sin(time * 0.13 + ph) + 0.025 * Math.sin(time * 0.31 + ph * 2.1);
      const tz = P.az[i] + 0.05 * Math.cos(time * 0.11 + ph * 1.7) + 0.025 * Math.sin(time * 0.27 + ph * 0.6);
      let fx = (tx - P.x[i]) * 1.5 - P.vx[i] * 1.8;
      let fz = (tz - P.z[i]) * 1.5 - P.vz[i] * 1.8;
      if (anyWave) {
        for (let w = 0; w < WAVES; w++) {
          if (!wave.live[w]) continue;
          const dx = P.x[i] - wave.x[w];
          const dz = P.z[i] - wave.z[w];
          const d = Math.sqrt(dx * dx + dz * dz) + 1e-4;
          const band = 1 - Math.abs(d - (0.25 + C * wave.age[w])) / 0.55;
          if (band <= 0) continue;
          const a = (wave.pow[w] * 1.5 * band * Math.exp(-d * 0.45) * Math.min(1.5, P.inv[i])) / d;
          fx += dx * a;
          fz += dz * a;
          P.vr[i] += (((i * 7 + w * 3) & 1) ? 1 : -1) * a * d * 0.3 * dt;
        }
      }
      P.vx[i] += fx * dt;
      P.vz[i] += fz * dt;
      P.x[i] += P.vx[i] * dt;
      P.z[i] += P.vz[i] * dt;
      const tr = P.rot0[i] + 0.08 * Math.sin(time * 0.071 + ph * 1.3);
      P.vr[i] += ((tr - P.rot[i]) * 1.1 - P.vr[i] * 1.5) * dt;
      P.rot[i] += P.vr[i] * dt;
      if (P.wet[i] > 0) P.wet[i] = Math.max(0, P.wet[i] - dt / 10);
    }
    // pads shove each other apart (they overlap only in passing, and then by stacking order)
    for (let i = 0; i < P.n; i++) {
      for (let j = i + 1; j < P.n; j++) {
        const dx = P.x[j] - P.x[i];
        const dz = P.z[j] - P.z[i];
        const min = P.r[i] + P.r[j] + 0.012;
        const d2 = dx * dx + dz * dz;
        if (d2 >= min * min || d2 < 1e-8) continue;
        const d = Math.sqrt(d2);
        const nx = dx / d;
        const nz = dz / d;
        const wi = P.inv[i] / (P.inv[i] + P.inv[j]);
        const push = (min - d) * Math.min(1, 9 * dt);
        P.x[i] -= nx * push * wi;
        P.z[i] -= nz * push * wi;
        P.x[j] += nx * push * (1 - wi);
        P.z[j] += nz * push * (1 - wi);
        const rel = (P.vx[j] - P.vx[i]) * nx + (P.vz[j] - P.vz[i]) * nz;
        if (rel < 0) {
          // closing: share the momentum, lose a little
          P.vx[i] += nx * rel * wi * 0.9;
          P.vz[i] += nz * rel * wi * 0.9;
          P.vx[j] -= nx * rel * (1 - wi) * 0.9;
          P.vz[j] -= nz * rel * (1 - wi) * 0.9;
        }
      }
    }

    // ---- blossoms: on a pad → carried rigidly; beside one → follow it on a spring ----
    for (let i = 0; i < B.n; i++) {
      const h = B.host[i];
      if (B.wet[i] > 0) B.wet[i] = Math.max(0, B.wet[i] - dt / 8);
      if (B.spin[i] !== 0) {
        B.turn[i] += B.spin[i] * dt;
        B.spin[i] *= Math.exp(-1.5 * dt);
        if (Math.abs(B.spin[i]) < 0.004) B.spin[i] = 0;
      }
      if (h < 0) continue;
      const dr = P.rot[h] - P.rot0[h]; // how far its pad has turned; the flower's own turning comes on top
      if (B.on[i]) {
        const c = Math.cos(dr);
        const s = Math.sin(dr);
        const ox = B.ax[i] - P.ax[h];
        const oz = B.az[i] - P.az[h];
        B.x[i] = P.x[h] + c * ox - s * oz;
        B.z[i] = P.z[h] + s * ox + c * oz;
        B.rot[i] = B.rot0[i] + dr + B.turn[i];
      } else {
        const tx = B.ax[i] + (P.x[h] - P.ax[h]);
        const tz = B.az[i] + (P.z[h] - P.az[h]);
        B.vx[i] += ((tx - B.x[i]) * 5 - B.vx[i] * 3.6) * dt;
        B.vz[i] += ((tz - B.z[i]) * 5 - B.vz[i] * 3.6) * dt;
        B.x[i] += B.vx[i] * dt;
        B.z[i] += B.vz[i] * dt;
        B.rot[i] = B.rot0[i] + dr * 0.4 + B.turn[i];
      }
    }
    for (let i = 0; i < D.n; i++) {
      const h = D.host[i];
      if (h < 0) continue;
      const dr = P.rot[h] - P.rot0[h];
      const c = Math.cos(dr);
      const s = Math.sin(dr);
      const ox = D.ax[i] - P.ax[h];
      const oz = D.az[i] - P.az[h];
      D.x[i] = P.x[h] + c * ox - s * oz;
      D.z[i] = P.z[h] + s * ox + c * oz;
      D.dir[i] = D.dir0[i] + dr;
    }

    // ---- petals and leaves ----
    const wa = wind + 0.4 * Math.sin(time * 0.023) + 0.2 * Math.sin(time * 0.057 + 1.7);
    const ws = 0.085 * (0.75 + 0.25 * Math.sin(time * 0.041 + 0.6));
    const cwa = Math.cos(wa);
    const swa = Math.sin(wa);
    const wx = cwa * ws;
    const wz = swa * ws;
    const relax = damp(0.85, dt);
    const spinRelax = damp(1.1, dt);

    if (petalFall && F.n > 0) {
      fallTimer -= dt;
      if (fallTimer <= 0) fallTimer = releasePetal(wx, wz) ? 6 + 8 * rand() : 1.5;
    }

    for (let i = 0; i < F.n; i++) {
      // fluttering down: a side-to-side rocking fall that settles onto its path as it nears the water
      if (F.air[i] > 0) {
        const t = time * 1.9 + F.ph[i];
        F.air[i] -= F.fall[i] * (0.72 + 0.28 * Math.cos(t * 2)) * dt;
        F.x[i] += wx * 1.6 * dt;
        F.z[i] += wz * 1.6 * dt;
        const sway = Math.min(1, F.air[i] / 1.2);
        F.ox[i] = 0.3 * Math.sin(t) * sway;
        F.oz[i] = 0.22 * Math.sin(t * 0.83 + 1.3) * sway;
        F.tum[i] += (2.4 + 1.1 * Math.sin(t)) * dt;
        F.rot[i] += 0.7 * dt;
        if (F.air[i] <= 0) landPetal(i, wx, wz);
        continue;
      }
      const h = F.host[i];
      if (h >= 0) {
        // resting on a pad: carried along, until a breath of wind slides it off
        const dr = P.rot[h] - P.rot0[h];
        const c = Math.cos(dr);
        const s = Math.sin(dr);
        F.x[i] = P.x[h] + c * F.hx[i] - s * F.hz[i];
        F.z[i] = P.z[h] + s * F.hx[i] + c * F.hz[i];
        F.rot[i] = F.rot0[i] + dr;
        F.rest[i] -= dt;
        if (F.rest[i] <= 0) {
          F.host[i] = -1;
          F.vx[i] = wx * 2;
          F.vz[i] = wz * 2;
          if (P.guests[h]) P.guests[h]--;
        }
        continue;
      }
      const ph = F.ph[i];
      const k = F.drift[i];
      const m = 0.03 * Math.sin(time * 0.19 + ph); // each one meanders a little on its own
      const tvx = wx * k - swa * m;
      const tvz = wz * k + cwa * m;
      F.vx[i] += (tvx - F.vx[i]) * relax;
      F.vz[i] += (tvz - F.vz[i]) * relax;
      if (anyWave) {
        for (let w = 0; w < WAVES; w++) {
          if (!wave.live[w]) continue;
          const dx = F.x[i] - wave.x[w];
          const dz = F.z[i] - wave.z[w];
          const d = Math.sqrt(dx * dx + dz * dz) + 1e-4;
          const band = 1 - Math.abs(d - (0.25 + C * wave.age[w])) / 0.55;
          if (band <= 0) continue;
          const a = (wave.pow[w] * 2.6 * band * Math.exp(-d * 0.45) * dt) / d;
          F.vx[i] += dx * a;
          F.vz[i] += dz * a;
          F.spin[i] += ((i & 1) ? 1 : -1) * a * d * 3;
        }
      }
      let x = F.x[i] + F.vx[i] * dt;
      let z = F.z[i] + F.vz[i] * dt;
      // slip around pads (one that finds itself ON a pad slides off it, riding on top meanwhile)
      let lift = WATER_LIFT;
      for (let p = 0; p < P.n; p++) {
        const dx = x - P.x[p];
        const dz = z - P.z[p];
        const R = P.r[p] + F.size[i] * 0.4;
        const d2 = dx * dx + dz * dz;
        if (d2 >= R * R || d2 < 1e-8) continue;
        const d = Math.sqrt(d2);
        const nx = dx / d;
        const nz = dz / d;
        const pen = R - d;
        const out = pen * Math.min(1, (pen > 0.1 ? 1.8 : 10) * dt);
        x += nx * out;
        z += nz * out;
        const vn = F.vx[i] * nx + F.vz[i] * nz;
        if (vn < 0) {
          F.vx[i] -= vn * nx;
          F.vz[i] -= vn * nz;
        }
        lift = P.lift[p] + ON_PAD;
      }
      F.lift[i] = lift;
      const shove = Math.min(1, 10 * dt);
      for (let b = 0; b < B.n; b++) {
        const dx = x - B.x[b];
        const dz = z - B.z[b];
        const R = B.r[b] * 0.85;
        const d2 = dx * dx + dz * dz;
        if (d2 >= R * R || d2 < 1e-8) continue;
        const d = Math.sqrt(d2);
        x += (dx / d) * (R - d) * shove;
        z += (dz / d) * (R - d) * shove;
      }
      // wrap around, re-entering somewhere new so the pattern never visibly repeats
      if (x > boundX) {
        x -= 2 * boundX;
        z = (rand() * 2 - 1) * boundZ;
      } else if (x < -boundX) {
        x += 2 * boundX;
        z = (rand() * 2 - 1) * boundZ;
      }
      if (z > boundZ) {
        z -= 2 * boundZ;
        x = (rand() * 2 - 1) * boundX;
      } else if (z < -boundZ) {
        z += 2 * boundZ;
        x = (rand() * 2 - 1) * boundX;
      }
      F.x[i] = x;
      F.z[i] = z;
      F.spin[i] += (F.spin0[i] - F.spin[i]) * spinRelax;
      F.rot[i] += F.spin[i] * dt;
    }

    writeDynamic(false);
  }

  return {
    update,
    resize(view) {
      const small =
        layout && !inspect && baseW > 0 &&
        Math.abs(view.w - baseW) <= RESIZE_BAND * baseW &&
        Math.abs(view.h - baseH) <= RESIZE_BAND * baseH &&
        view.w >= view.h === baseW >= baseH;
      if (small) slide(view);
      else build(view);
    },
    /** Counts for the HUD / debugging: pads, blossoms, buds, flecks, triangles, coverage. */
    info,
    /**
     * What floats at (x, z): 0 = open water, 1 = a lily pad, 2 = a blossom or a bud.
     * `margin` widens every plant (world units), e.g. by the size of the splash about to land.
     */
    coverAt(x, z, margin = 0) {
      for (let i = 0; i < B.n; i++) {
        const r = B.r[i] + margin;
        const dx = B.x[i] - x;
        const dz = B.z[i] - z;
        if (dx * dx + dz * dz < r * r) return 2;
      }
      for (let i = 0; i < D.n; i++) {
        const r = 0.2 + margin;
        const dx = D.x[i] - x;
        const dz = D.z[i] - z;
        if (dx * dx + dz * dz < r * r) return 2;
      }
      for (let i = 0; i < P.n; i++) {
        const r = P.r[i] + margin;
        const dx = P.x[i] - x;
        const dz = P.z[i] - z;
        if (dx * dx + dz * dz < r * r) return 1;
      }
      return 0;
    },
    get layout() {
      return layout;
    },
    /** The meshes, for debugging: { pads, blossoms, flecks }. */
    parts: { pads, blossoms, flecks },
    dispose() {
      offSplash();
      offTouch();
      pads.dispose();
      blossoms.dispose();
      flecks.dispose();
    },
  };
}
