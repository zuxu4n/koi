// The koi sculpt: everything about the fish's *form* lives here.
//
// One koi is built once, procedurally, in a rest pose and then instanced:
//   • body      an anatomically informed loft: blunt lipped snout, broad flat head, raised gill
//               covers with a real crease, shoulder hump, deep flattened belly, slim tall peduncle
//   • eyes      two real sphere caps bulging dorso-laterally (both visible from straight above)
//   • barbels   two pairs of tapered tubes at the mouth
//   • fins      multi-row sheets with pleated rays and scalloped trailing edges: big fan pectorals,
//               pelvics, a long dorsal ribbon, an anal fin and a long forked butterfly tail
//
// Model space: +Z nose, +Y dorsal, +X the fish's LEFT. The nose is at z = +0.5, the tail root at
// z = TAIL_Z; the tail fin trails behind that.
//
// Vertex layout (shared by every part, see koi-shaders.js):
//   position  rest position
//   normal    rest normal
//   aUV       body: (u, v, q, 0)         u: 0 nose → 1 tail root, v: 0..1 around (0.5 = dorsal line),
//                                        q: u re-spaced so that scales have constant size in q
//             fins: (a, r, tileU, tileV) a: across the rays, r: root → tip, tile*: where the fin
//                                        joins the body (its colours bleed in from there)
//             eyes: (polar 0..1, turn, 0, 0)
//   aInfo     (part id, flex 0..1, side -1/0/+1, ray count)
//   aRoot     paired fins: hinge point · ribbon fins: foot of the ray · barbels: base · eyes: centre

import * as THREE from 'three';

export const PART = { BODY: 0, EYE: 1, BARBEL: 2, PECTORAL: 3, PELVIC: 4, DORSAL: 5, ANAL: 6, CAUDAL: 7 };

export const NOSE_Z = 0.5;
export const BODY_LEN = 0.86;
export const TAIL_Z = NOSE_Z - BODY_LEN;

// Scale lattice: SCALE_NY scales around the body, SCALE_NX lattice units from nose to tail root.
export const SCALE_NY = 22;

const PI = Math.PI;
const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const lerp = (a, b, t) => a + (b - a) * t;
const smooth = (a, b, x) => {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};
const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const mul = (a, k) => [a[0] * k, a[1] * k, a[2] * k];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (a) => {
  const l = Math.hypot(a[0], a[1], a[2]) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
};
/** Rodrigues rotation of v about unit axis k. */
const rotate = (v, k, ang) => {
  const c = Math.cos(ang);
  const s = Math.sin(ang);
  const kxv = cross(k, v);
  const kd = dot(k, v) * (1 - c);
  return [v[0] * c + kxv[0] * s + k[0] * kd, v[1] * c + kxv[1] * s + k[1] * kd, v[2] * c + kxv[2] * s + k[2] * kd];
};

// ---------------------------------------------------------------------------------------------
// Body loft
// ---------------------------------------------------------------------------------------------
// u, half width, dorsal height, ventral depth, superellipse exponent (top), (bottom)
// Chibi proportions: body length : width ≈ 2.75 : 1, the head is the first third and a touch
// oversized, the back is broad and flat-ish (so the pattern reads from above), the belly deep.
const PROFILE = [
  [0.0, 0.074, 0.054, 0.048, 2.4, 2.3],
  [0.04, 0.087, 0.065, 0.057, 2.4, 2.35],
  [0.1, 0.105, 0.083, 0.07, 2.38, 2.45],
  [0.16, 0.12, 0.099, 0.083, 2.34, 2.55],
  [0.24, 0.136, 0.119, 0.101, 2.28, 2.65],
  [0.32, 0.148, 0.137, 0.118, 2.22, 2.75],
  [0.4, 0.153, 0.148, 0.13, 2.18, 2.75],
  [0.5, 0.152, 0.147, 0.131, 2.14, 2.65],
  [0.62, 0.142, 0.135, 0.119, 2.08, 2.45],
  [0.74, 0.121, 0.115, 0.098, 2.03, 2.25],
  [0.86, 0.087, 0.09, 0.075, 1.98, 2.05],
  [0.94, 0.06, 0.072, 0.061, 1.94, 1.95],
  [1.0, 0.043, 0.061, 0.055, 1.9, 1.9],
];

function hermite(col, u) {
  const T = PROFILE;
  let i = 0;
  while (i < T.length - 2 && u > T[i + 1][0]) i++;
  const p0 = T[Math.max(i - 1, 0)];
  const p1 = T[i];
  const p2 = T[i + 1];
  const p3 = T[Math.min(i + 2, T.length - 1)];
  const h = p2[0] - p1[0];
  const t = clamp((u - p1[0]) / h, 0, 1);
  const m1 = (p2[col] - p0[col]) / (p2[0] - p0[0]);
  const m2 = (p3[col] - p1[col]) / (p3[0] - p1[0]);
  const t2 = t * t;
  const t3 = t2 * t;
  return (2 * t3 - 3 * t2 + 1) * p1[col] + (t3 - 2 * t2 + t) * h * m1 + (-2 * t3 + 3 * t2) * p2[col] + (t3 - t2) * h * m2;
}

/** Cross-section radii at u (0 nose → 1 tail root), including the rounding of the snout. */
export function bodySection(u) {
  const uu = clamp(u, 0, 1);
  const round = Math.sqrt(Math.max(0, 1 - Math.pow(1 - Math.min(uu / 0.1, 1), 2.2)));
  return {
    w: hermite(1, uu) * round,
    hd: hermite(2, uu) * round,
    hv: hermite(3, uu) * round,
    nt: hermite(4, uu),
    nb: hermite(5, uu),
    yc: -0.02 * (1 - smooth(0, 0.26, uu)), // the snout dips toward the mouth
  };
}

// Rear edge of the gill cover: a crescent, furthest back on the flank.
export const GILL = { max: 0.308, curve: 0.042, peak: 1.78, span: 1.2, lo: 0.6, hi: 2.95 };
export function gillEdge(absTh) {
  const t = (clamp(absTh, GILL.lo, GILL.hi) - GILL.peak) / GILL.span;
  return GILL.max - GILL.curve * t * t;
}

export const EYE = { u: 0.156, th: 1.1, r: 0.039 };

/** Sculpted detail: how far the skin is pushed out along the section normal at (u, |theta|). */
function sculpt(u, a) {
  let d = 0;
  // gill cover: a raised plate that ends in a crisp step
  const mask = smooth(0.5, 0.95, a) * (1 - smooth(2.65, 3.05, a));
  const ue = gillEdge(a);
  d += 0.0075 * mask * smooth(0.13, 0.245, u) * (1 - smooth(ue - 0.003, ue + 0.006, u));
  // the hollow right behind it, where the pectoral fin sits
  d -= 0.0018 * mask * Math.exp(-(((u - ue - 0.022) / 0.018) ** 2));
  // brow: the skull bulges a little around each eye
  const ex = (u - EYE.u) * BODY_LEN;
  const ey = (a - EYE.th) * 0.105;
  d += 0.0055 * Math.exp(-(ex * ex + ey * ey) / (0.046 * 0.046));
  // lips: a fleshy rim around the mouth, a shallow groove behind it
  d += 0.0058 * Math.exp(-(((u - 0.013) / 0.0105) ** 2));
  d -= 0.003 * Math.exp(-(((u - 0.04) / 0.014) ** 2));
  // cheeks: chubby below the eyes
  d += 0.004 * Math.exp(-(((u - 0.2) / 0.065) ** 2)) * Math.exp(-(((a - 1.7) / 0.5) ** 2));
  // a soft keel along the top and bottom of the tail stalk
  d += 0.004 * smooth(0.78, 0.98, u) * Math.pow(Math.abs(Math.cos(a)), 6);
  return d;
}

/** Point on the skin. th: angle from the dorsal line, + toward the fish's left. */
export function bodyPoint(u, th) {
  const uu = clamp(u, 0, 1);
  const s = bodySection(uu);
  const sn = Math.sin(th);
  const cs = Math.cos(th);
  const top = cs >= 0;
  const e = 2 / (top ? s.nt : s.nb);
  const h = top ? s.hd : s.hv;
  const asn = Math.abs(sn);
  const acs = Math.abs(cs);
  let x = s.w * Math.sign(sn) * Math.pow(asn, e);
  let y = h * Math.sign(cs) * Math.pow(acs, e);
  // outward direction within the section plane (gradient of the superellipse)
  let dx = (Math.sign(sn) * Math.pow(asn, 2 - e)) / Math.max(s.w, 1e-4);
  let dy = (Math.sign(cs) * Math.pow(acs, 2 - e)) / Math.max(h, 1e-4);
  const dl = Math.hypot(dx, dy) || 1;
  dx /= dl;
  dy /= dl;
  let a = Math.abs(th) % (2 * PI);
  if (a > PI) a = 2 * PI - a;
  const d = sculpt(uu, a) * Math.min(1, uu / 0.01 + 0.25);
  x += dx * d;
  y += dy * d;
  return [x, y + s.yc, NOSE_Z - uu * BODY_LEN];
}

export function bodyNormal(u, th) {
  const e = 1.5e-3;
  const du = sub(bodyPoint(Math.min(u + e, 1), th), bodyPoint(Math.max(u - e, 0), th));
  const dt = sub(bodyPoint(u, th + e), bodyPoint(u, th - e));
  const n = cross(dt, du);
  const l = Math.hypot(n[0], n[1], n[2]);
  if (l < 1e-12) return [0, 0, 1];
  return [n[0] / l, n[1] / l, n[2] / l];
}

// --- scale-space coordinate q(u) ---------------------------------------------------------------
// Scales shrink toward the tail. q is u re-spaced so that the lattice is uniform in q; the pattern
// tiles are stored in (q, v) too, so "the colour of this scale" is a single texture lookup.
const Q_N = 512;
const qTable = new Float32Array(Q_N + 1);
let qTotal = 0;
{
  const girth = (u) => {
    const s = bodySection(u);
    return s.w + 0.5 * (s.hd + s.hv);
  };
  const gMax = girth(0.42);
  const pitch = (u) => 0.5 + 0.5 * (girth(Math.max(u, 0.3)) / gMax);
  for (let i = 1; i <= Q_N; i++) {
    qTotal += 1 / pitch((i - 0.5) / Q_N) / Q_N;
    qTable[i] = qTotal;
  }
  for (let i = 0; i <= Q_N; i++) qTable[i] /= qTotal;
}
export function qOfU(u) {
  const x = clamp(u, 0, 1) * Q_N;
  const i = Math.min(Q_N - 1, Math.floor(x));
  return lerp(qTable[i], qTable[i + 1], x - i);
}
export function uOfQ(q) {
  let lo = 0;
  let hi = Q_N;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (qTable[mid] <= q) lo = mid;
    else hi = mid;
  }
  const span = qTable[lo + 1] - qTable[lo];
  return (lo + (span > 0 ? (q - qTable[lo]) / span : 0)) / Q_N;
}
// Mid-body scales should look about as long as they are wide.
export const SCALE_NX = Math.round((qTotal * SCALE_NY * BODY_LEN) / (2 * PI * 0.142) * 0.94);

// ---------------------------------------------------------------------------------------------
// Fins (rest pose). Paired fins are described for the LEFT side and mirrored.
// ---------------------------------------------------------------------------------------------
function finFrame(rootU, rootTh, inset, sweep, droop, pitch) {
  const root = bodyPoint(rootU, rootTh);
  root[0] -= inset;
  let c = norm([Math.cos(sweep) * Math.cos(droop), Math.sin(droop), -Math.sin(sweep) * Math.cos(droop)]); // central ray
  let n = norm(sub([0, 1, 0], mul(c, c[1]))); // fin plane normal (≈ up)
  let b = cross(n, c); // trailing direction (≈ back, toward the body)
  n = rotate(n, c, pitch);
  b = rotate(b, c, pitch);
  return { root, c, n, b, u: rootU, th: rootTh };
}

export const PECT = { ...finFrame(0.326, 1.93, 0.014, 0.5, -0.14, -0.2), len: 0.24, rays: 11, fan0: -0.6, fan1: 0.84 };
export const PELV = { ...finFrame(0.57, 2.5, 0.012, 0.95, -0.34, -0.3), len: 0.14, rays: 7, fan0: -0.42, fan1: 0.55 };
export const DORSAL = { u0: 0.37, u1: 0.8, h: 0.094, rays: 17 };
export const ANAL = { u0: 0.745, u1: 0.845, h: 0.09, rays: 6 };
export const CAUDAL = { len: 0.43, rootH: 0.05, spread: 0.64, rays: 17 };

const scallop = (a, rays, depth) => 1 - depth * (0.5 - 0.5 * Math.cos(2 * PI * a * rays));
const pleat = (a, r, rays, h) => h * Math.cos(2 * PI * a * rays) * Math.sin(PI * Math.min(1, r * 1.25) * 0.5) * (1 - 0.6 * r * r);

function pairedFin(F, a, r) {
  const big = F === PECT;
  const beta = lerp(F.fan0, F.fan1, a) + (big ? 0.24 : 0.16) * r * r; // tips sweep back
  const prof = big
    ? (0.8 + 0.2 * smooth(0, 0.2, a)) * lerp(1, 0.6, Math.pow(smooth(0.3, 1, a), 1.4))
    : (0.85 + 0.15 * smooth(0, 0.2, a)) * lerp(1, 0.55, Math.pow(smooth(0.15, 1, a), 1.2));
  const L = F.len * prof * (1 - (1 - scallop(a, F.rays, 0.018)) * r);
  const rho = r * L;
  const dir = add(mul(F.c, Math.cos(beta)), mul(F.b, Math.sin(beta)));
  const h = -0.16 * rho * r + 0.05 * F.len * Math.sin(PI * a) * Math.sin(PI * r * 0.9) + pleat(a, r, F.rays, big ? 0.0034 : 0.0026);
  const p = add(add(add(F.root, mul(F.b, (a - 0.5) * (big ? 0.05 : 0.035))), mul(dir, rho)), mul(F.n, h));
  return p;
}

function dorsalFin(a, r) {
  const u = lerp(DORSAL.u0, DORSAL.u1, a);
  const base = bodyPoint(u, 0);
  base[1] -= 0.007;
  const prof = Math.pow(smooth(0, 0.1, a), 0.55) * lerp(1, 0.34, Math.pow(a, 0.8)) * (1 - 0.5 * smooth(0.9, 1, a));
  const h = DORSAL.h * prof * (1 - (1 - scallop(a, DORSAL.rays, 0.02)) * r);
  const rake = 0.7 + 0.45 * a;
  return {
    p: [pleat(a, r, DORSAL.rays, 0.003), base[1] + r * h, base[2] - r * h * rake * (0.55 + 0.45 * r)],
    root: base,
    u,
  };
}

function analFin(a, r) {
  const u = lerp(ANAL.u0, ANAL.u1, a);
  const base = bodyPoint(u, PI);
  base[1] += 0.006;
  const prof = Math.pow(Math.sin(PI * Math.pow(lerp(0.06, 0.94, a), 0.62)), 0.7);
  const h = ANAL.h * prof * (1 - (1 - scallop(a, ANAL.rays, 0.02)) * r);
  const rake = 1.0 + 0.5 * a;
  return {
    p: [pleat(a, r, ANAL.rays, 0.0024), base[1] - r * h, base[2] - r * h * rake * (0.6 + 0.4 * r)],
    root: base,
    u,
  };
}

function caudalFin(a, r) {
  const t = 1 - 2 * a; // +1 upper edge … -1 lower edge
  const at = Math.abs(t);
  const alpha = t * CAUDAL.spread * (1 + 0.24 * r); // lobes flare outward
  const lobe = 0.56 + 0.44 * smooth(0, 0.72, at) - 0.1 * smooth(0.8, 1, at);
  const L = CAUDAL.len * lobe;
  return [pleat(a, r, CAUDAL.rays, 0.003), t * CAUDAL.rootH + Math.sin(alpha) * r * L, TAIL_Z + 0.022 - Math.cos(alpha) * r * L];
}

// ---------------------------------------------------------------------------------------------
// Mesh assembly
// ---------------------------------------------------------------------------------------------
class Mesh {
  constructor() {
    this.pos = [];
    this.nor = [];
    this.uv = [];
    this.info = [];
    this.root = [];
    this.idx = [];
  }
  get count() {
    return this.pos.length / 3;
  }
  vert(p, n, uv, info, root) {
    this.pos.push(p[0], p[1], p[2]);
    this.nor.push(n[0], n[1], n[2]);
    this.uv.push(uv[0], uv[1], uv[2], uv[3]);
    this.info.push(info[0], info[1], info[2], info[3]);
    this.root.push(root[0], root[1], root[2]);
    return this.count - 1;
  }
  /** Triangle, re-wound if needed so that its face normal agrees with its vertex normals. */
  tri(a, b, c, orient = true) {
    if (orient) {
      const P = this.pos;
      const N = this.nor;
      const pa = [P[a * 3], P[a * 3 + 1], P[a * 3 + 2]];
      const fn = cross(sub([P[b * 3], P[b * 3 + 1], P[b * 3 + 2]], pa), sub([P[c * 3], P[c * 3 + 1], P[c * 3 + 2]], pa));
      const vn = [N[a * 3] + N[b * 3] + N[c * 3], N[a * 3 + 1] + N[b * 3 + 1] + N[c * 3 + 1], N[a * 3 + 2] + N[b * 3 + 2] + N[c * 3 + 2]];
      if (dot(fn, vn) < 0) {
        this.idx.push(a, c, b);
        return;
      }
    }
    this.idx.push(a, b, c);
  }
  grid(first, cols, rows) {
    // vertices laid out row-major: (rows + 1) × (cols + 1)
    for (let i = 0; i < rows; i++) {
      for (let j = 0; j < cols; j++) {
        const a = first + i * (cols + 1) + j;
        const b = a + cols + 1;
        this.tri(a, a + 1, b);
        this.tri(a + 1, b + 1, b);
      }
    }
  }
  toGeometry() {
    const g = new THREE.InstancedBufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(this.nor, 3));
    g.setAttribute('aUV', new THREE.Float32BufferAttribute(this.uv, 4));
    g.setAttribute('aInfo', new THREE.Float32BufferAttribute(this.info, 4));
    g.setAttribute('aRoot', new THREE.Float32BufferAttribute(this.root, 3));
    g.setIndex(this.count > 65535 ? new THREE.Uint32BufferAttribute(this.idx, 1) : new THREE.Uint16BufferAttribute(this.idx, 1));
    g.userData.triangles = this.idx.length / 3;
    return g;
  }
}

const RING_HI = [
  0, 0.004, 0.011, 0.022, 0.037, 0.056, 0.079, 0.105, 0.133, 0.162, 0.191, 0.22, 0.247, 0.27, 0.288, 0.3, 0.308, 0.317, 0.332, 0.358, 0.4, 0.45, 0.505,
  0.565, 0.625, 0.69, 0.755, 0.815, 0.87, 0.92, 0.962, 1.0,
];
const RING_MID = [0, 0.006, 0.022, 0.05, 0.09, 0.14, 0.195, 0.25, 0.296, 0.318, 0.37, 0.45, 0.54, 0.64, 0.74, 0.83, 0.91, 0.96, 1.0];
const RING_LO = [0, 0.012, 0.045, 0.1, 0.18, 0.27, 0.36, 0.47, 0.6, 0.73, 0.86, 1.0];

function addBody(m, rings, seg) {
  const first = m.count;
  const gillWin = (u) => smooth(GILL.max - 0.09, GILL.max, u) * (1 - smooth(GILL.max, GILL.max + 0.1, u));
  for (let i = 0; i < rings.length; i++) {
    for (let j = 0; j <= seg; j++) {
      const v = j / seg;
      const th = (v - 0.5) * 2 * PI;
      // mesh lines follow the crescent of the gill cover so its crease stays crisp
      const u = clamp(rings[i] + (gillEdge(Math.abs(th)) - GILL.max) * gillWin(rings[i]), 0, 1);
      const p = bodyPoint(u, th);
      let n;
      if (i === 0) {
        const r = bodyNormal(0.01, th);
        n = norm([r[0] * 0.2, r[1] * 0.2 - 0.1, 1]);
      } else n = bodyNormal(u, th);
      m.vert(p, n, [u, v, qOfU(u), 0], [PART.BODY, 0, 0, 0], [0, 0, 0]);
    }
  }
  m.grid(first, seg, rings.length - 1);
  // close the tail stalk (hidden under the root of the tail fin)
  const s = bodySection(1);
  const c = m.vert([0, s.yc, TAIL_Z - 0.006], [0, 0, -1], [1, 0.5, 1, 0], [PART.BODY, 0, 0, 0], [0, 0, 0]);
  const last = first + (rings.length - 1) * (seg + 1);
  for (let j = 0; j < seg; j++) m.tri(last + j, c, last + j + 1, false);
}

export function eyeFrame(side) {
  const P = bodyPoint(EYE.u, side * EYE.th);
  const N = bodyNormal(EYE.u, side * EYE.th);
  const axis = norm([N[0] + 0.0, N[1] + 0.42, N[2] + 0.02]); // bulge up-and-out so both eyes show from above
  const centre = sub(P, mul(axis, EYE.r * 0.36));
  // The pupil looks a little more skyward than the bulge itself: the fish "looks at you".
  const pupil = norm([axis[0] * 0.78, axis[1] + 0.3, axis[2] + 0.1]);
  return { centre, axis, pupil };
}

function addEye(m, side, seg, rings) {
  const { centre, axis } = eyeFrame(side);
  const t1 = norm(cross(axis, [0, 0, 1]));
  const t2 = cross(axis, t1);
  const first = m.count;
  const maxPolar = 1.95;
  for (let i = 0; i <= rings; i++) {
    const polar = (i / rings) * maxPolar;
    for (let j = 0; j <= seg; j++) {
      const turn = (j / seg) * 2 * PI;
      const n = add(mul(axis, Math.cos(polar)), mul(add(mul(t1, Math.cos(turn)), mul(t2, Math.sin(turn))), Math.sin(polar)));
      m.vert(add(centre, mul(n, EYE.r)), n, [i / rings, j / seg, 0, 0], [PART.EYE, 0, side, 0], centre);
    }
  }
  m.grid(first, seg, rings);
}

function addBarbel(m, side, long, sides, segs) {
  const b0 = long ? bodyPoint(0.052, side * 2.02) : bodyPoint(0.017, side * 1.62);
  const s = side;
  const b1 = add(b0, long ? [0.04 * s, -0.004, 0.016] : [0.02 * s, -0.001, 0.014]);
  const b2 = add(b0, long ? [0.07 * s, -0.03, -0.014] : [0.034 * s, -0.012, 0.034]);
  const r0 = long ? 0.0068 : 0.0056;
  const r1 = long ? 0.003 : 0.0027;
  const first = m.count;
  for (let i = 0; i <= segs; i++) {
    const t = i / segs;
    const c = add(add(mul(b0, (1 - t) * (1 - t)), mul(b1, 2 * t * (1 - t))), mul(b2, t * t));
    const tan = norm(add(mul(sub(b1, b0), 2 * (1 - t)), mul(sub(b2, b1), 2 * t)));
    const n1 = norm(cross(tan, [0, 1, 0]));
    const n2 = cross(tan, n1);
    const rad = lerp(r0, r1, Math.pow(t, 0.8)) * (i === segs ? 0.55 : 1);
    for (let j = 0; j <= sides; j++) {
      const a = (j / sides) * 2 * PI;
      const n = add(mul(n1, Math.cos(a)), mul(n2, Math.sin(a)));
      m.vert(add(c, mul(n, rad)), i === segs ? norm(add(n, mul(tan, 0.8))) : n, [t, j / sides, 0, 0], [PART.BARBEL, t, side, long ? 1 : 0], b0);
    }
  }
  m.grid(first, sides, segs);
}

/** Generic fin sheet. fn(a, r) → { p, root, tile, flex }. Normals come from the sheet itself. */
function addSheet(m, cols, rows, part, side, rays, fn, ref) {
  const first = m.count;
  const e = 1e-3;
  for (let i = 0; i <= rows; i++) {
    const r = i / rows;
    for (let j = 0; j <= cols; j++) {
      const a = j / cols;
      const s = fn(a, r);
      const da = sub(fn(Math.min(a + e, 1), r).p, fn(Math.max(a - e, 0), r).p);
      const dr = sub(fn(a, Math.min(r + e, 1)).p, fn(a, Math.max(r - e, 0)).p);
      let n = norm(cross(da, dr));
      if (dot(n, ref) < 0) n = mul(n, -1);
      m.vert(s.p, n, [a, r, s.tile[0], s.tile[1]], [part, s.flex === undefined ? r : s.flex, side, rays], s.root);
    }
  }
  m.grid(first, cols, rows);
}

const vOfTh = (th) => 0.5 + th / (2 * PI);
const mirror = (p, side) => [p[0] * side, p[1], p[2]];

// Fin tessellation per level of detail: [columns per ray, rows] (ribbon fins and the tail give columns directly).
const FIN_LOD = {
  high: { k: 2, anal: 4, pelvic: 5, caudal: [CAUDAL.rays * 2, 11], pectoral: 7, dorsal: [DORSAL.rays * 2, 5] },
  mid: { k: 1, anal: 2, pelvic: 3, caudal: [CAUDAL.rays, 6], pectoral: 4, dorsal: [DORSAL.rays, 3] },
  low: { k: 1, anal: 2, pelvic: 2, caudal: [10, 4], pectoral: 3, dorsal: [9, 2] },
};

function addFins(m, lod) {
  const L = FIN_LOD[lod];
  const k = L.k; // two columns per ray (ray + membrane) is what makes the pleats
  // Drawn bottom-up so that translucent fins blend over the ones beneath them.
  addSheet(m, ANAL.rays * k, L.anal, PART.ANAL, 0, ANAL.rays, (a, r) => {
    const f = analFin(a, r);
    return { p: f.p, root: f.root, tile: [qOfU(f.u), 0.02] };
  }, [1, 0, 0]);
  for (const side of [1, -1]) {
    addSheet(m, PELV.rays * k, L.pelvic, PART.PELVIC, side, PELV.rays, (a, r) => ({
      p: mirror(pairedFin(PELV, a, r), side),
      root: mirror(PELV.root, side),
      tile: [qOfU(PELV.u), vOfTh(side * PELV.th)],
    }), [0, 1, 0]);
  }
  addSheet(m, L.caudal[0], L.caudal[1], PART.CAUDAL, 0, CAUDAL.rays, (a, r) => ({
    p: caudalFin(a, r),
    root: [0, 0, TAIL_Z],
    tile: [0.992, 0.5 + 0.47 * a],
  }), [1, 0, 0]);
  for (const side of [1, -1]) {
    addSheet(m, PECT.rays * k, L.pectoral, PART.PECTORAL, side, PECT.rays, (a, r) => ({
      p: mirror(pairedFin(PECT, a, r), side),
      root: mirror(PECT.root, side),
      tile: [qOfU(PECT.u), vOfTh(side * PECT.th)],
    }), [0, 1, 0]);
  }
  addSheet(m, L.dorsal[0], L.dorsal[1], PART.DORSAL, 0, DORSAL.rays, (a, r) => {
    const f = dorsalFin(a, r);
    return { p: f.p, root: f.root, tile: [qOfU(f.u), 0.5] };
  }, [1, 0, 0]);
}

/**
 * Build the koi meshes.
 *   body / fins        full detail: opaque parts (skin, eyes, barbels) and the translucent fin sheets
 *   bodyMid / finsMid  the same fish at a third of the triangles, for koi that are small on screen
 *   shadow             a light version of everything for the shadow mask
 * Fin sheets are ordered bottom-up inside their mesh.
 */
export function buildKoiGeometry() {
  const body = new Mesh();
  addBody(body, RING_HI, 24);
  for (const side of [1, -1]) addEye(body, side, 14, 7);
  for (const side of [1, -1]) {
    addBarbel(body, side, true, 5, 6);
    addBarbel(body, side, false, 5, 5);
  }
  const fins = new Mesh();
  addFins(fins, 'high');

  const bodyMid = new Mesh();
  addBody(bodyMid, RING_MID, 14);
  for (const side of [1, -1]) addEye(bodyMid, side, 9, 4);
  for (const side of [1, -1]) {
    addBarbel(bodyMid, side, true, 3, 3);
    addBarbel(bodyMid, side, false, 3, 3);
  }
  const finsMid = new Mesh();
  addFins(finsMid, 'mid');

  const shadow = new Mesh();
  addBody(shadow, RING_LO, 10);
  addFins(shadow, 'low');

  return {
    body: body.toGeometry(),
    fins: fins.toGeometry(),
    bodyMid: bodyMid.toGeometry(),
    finsMid: finsMid.toGeometry(),
    shadow: shadow.toGeometry(),
  };
}

const v3 = (a) => `vec3(${a.map((x) => x.toFixed(5)).join(', ')})`;
const f1 = (x) => x.toFixed(5);

/** Constants the shaders share with the sculpt. */
export function koiGeometryGLSL() {
  const eye = eyeFrame(1);
  return /* glsl */ `
const float KOI_TAIL_Z = ${f1(TAIL_Z)};
const float KOI_BODY_LEN = ${f1(BODY_LEN)};
const vec2 KOI_SCALE_N = vec2(${f1(SCALE_NX)}, ${f1(SCALE_NY)});
const vec3 KOI_PECT_N = ${v3(PECT.n)};
const vec3 KOI_PECT_B = ${v3(PECT.b)};
const vec3 KOI_PELV_N = ${v3(PELV.n)};
const vec3 KOI_PELV_B = ${v3(PELV.b)};
const vec3 KOI_PECT_ROOT = ${v3(PECT.root)};
const vec3 KOI_PELV_ROOT = ${v3(PELV.root)};
const vec3 KOI_EYE_C = ${v3(eye.centre)};
const vec3 KOI_EYE_PUPIL = ${v3(eye.pupil)};
const float KOI_EYE_R = ${f1(EYE.r)};
const float KOI_EYE_U = ${f1(EYE.u)};
const float KOI_EYE_TH = ${f1(EYE.th)};
const vec3 KOI_NOSTRIL = ${v3(bodyPoint(0.07, 0.5))};
const float KOI_Q_HEAD = ${f1(qOfU(0.3) / 0.3)};
const float KOI_MOUTH_Y = ${f1(bodySection(0.02).yc - 0.017)};
const float KOI_CAUDAL_LEN = ${f1(CAUDAL.len)};
const float KOI_DORSAL_H = ${f1(DORSAL.h)};
// rear edge of the gill cover (u) at |theta| a
float koiGillEdge(float a) {
  float t = (clamp(a, ${f1(GILL.lo)}, ${f1(GILL.hi)}) - ${f1(GILL.peak)}) / ${f1(GILL.span)};
  return ${f1(GILL.max)} - ${f1(GILL.curve)} * t * t;
}
`;
}
