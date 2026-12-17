// Small deterministic RNG + scalar helpers used on the CPU side.

export function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export class Rng {
  constructor(seed = 1) {
    this.next = mulberry32(seed);
  }
  /** Uniform in [0, 1). */
  float() {
    return this.next();
  }
  /** Uniform in [a, b). */
  range(a, b) {
    return a + (b - a) * this.next();
  }
  /** Integer in [a, b]. */
  int(a, b) {
    return a + Math.floor(this.next() * (b - a + 1));
  }
  /** -1 or 1. */
  sign() {
    return this.next() < 0.5 ? -1 : 1;
  }
  /** Approximately normal(0, 1). */
  gauss() {
    return (this.next() + this.next() + this.next() + this.next() - 2) * 1.7320508;
  }
  pick(list) {
    return list[Math.floor(this.next() * list.length)];
  }
  /** Independent child stream. */
  fork() {
    return new Rng(Math.floor(this.next() * 4294967296));
  }
}

export const clamp = (x, a, b) => (x < a ? a : x > b ? b : x);
export const lerp = (a, b, t) => a + (b - a) * t;
export const saturate = (x) => (x < 0 ? 0 : x > 1 ? 1 : x);
export const smoothstep = (a, b, x) => {
  const t = saturate((x - a) / (b - a));
  return t * t * (3 - 2 * t);
};
/** Frame-rate independent exponential approach: returns the blend factor for `dt`. */
export const damp = (rate, dt) => 1 - Math.exp(-rate * dt);
/** Shortest signed angular difference a → b, in (-π, π]. */
export const angleDelta = (a, b) => {
  let d = (b - a) % (Math.PI * 2);
  if (d > Math.PI) d -= Math.PI * 2;
  else if (d <= -Math.PI) d += Math.PI * 2;
  return d;
};
