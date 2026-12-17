// Koi behaviour: the school. Simulates every koi as an individual and publishes its pose for
// the koi renderer.
//
// FISH STATE (plain object in school.fish[]) – this contract is final, the renderer reads exactly
// these fields every frame:
//   id         int, stable for the life of the fish
//   seed       0..1, never changes – the renderer derives variety / pattern / fin genes from it
//   size       body length in world units (≈ 0.8 … 1.7)
//   x, y, z    world position of the body centre. Water surface is y = 0; y > 0 is in the air
//   yaw        heading, radians. forward = (cos yaw, 0, sin yaw). Screen: +X right, +Z down, so
//              yaw grows clockwise on screen. The fish's right-hand side is (-sin yaw, 0, cos yaw)
//   pitch      radians, positive = nose up
//   roll       radians, positive = banks toward its right-hand side
//   speed      forward speed, units / s
//   swimPhase  radians, monotonically increasing tail-beat phase (one beat = 2π)
//   tailAmp    0 … ~1.6 tail-beat amplitude (1 = cruising, ~0.25 = gliding, >1.2 = sprint / flop)
//   bend       -1 … 1 body curvature from steering; positive = curving toward +yaw (its right)
//   bendLag    -1 … 1 delayed copy of bend – drives the follow-through of the tail
//   finSpread  0 … 1 pectoral fins flared out (braking / hovering) vs. tucked (cruising)
//   stretch    squash & stretch, 1 = neutral (> 1 longer + thinner, < 1 shorter + fatter)
//   wet        0 … 1 freshness of its last contact with air (1 while airborne) – drives gloss
//   state      'fall' | 'dive' | 'swim' | 'dart' | 'leap' | 'rise'   (informational)
//
// MODULE CONTRACT
//   createSchool(ctx) → { fish, update(dt, time), add(x?, z?), setCount(n), count, dispose }
//   Emits 'splash' / 'bubbles' (see core/events.js); listens to 'koi:add', 'touch', 'resize' and
//   'ready' (the opening rain waits for it).
//
// HOW A KOI THINKS (one step)
//   1. neighbours()   one pass over all pairs: personal space, predicted collisions (resolved by
//                     changing depth first, then by steering aside and by yielding speed), company
//   2. intent         a desired direction = its own meandering + where it is roaming to + company
//                     + fear / curiosity + neighbours, overruled near the pond edge (steer.js)
//   3. body           the heading follows that direction through a rate-limited, eased turn; the
//                     gait (beat / glide / burst / hover) drives thrust → speed; depth follows a
//                     slowly drifting preference; bend, roll, pitch, tail and fins all derive from
//                     the same motion, so the body always agrees with the path
//   Scripted moments (falling in, the plunge, surface kisses, leaps) temporarily take over 3.

import { CONFIG } from '../core/config.js';
import { clamp, damp, angleDelta, lerp, saturate, smoothstep } from '../core/rng.js';
import { TAU, vnoise1, fnoise1, applyTraits, wallSteer, wallOut, aimInside } from './steer.js';
import { scatterSpots, rainGaps, pickSpot, crowding } from './school-spots.js';

const GRAVITY = 15; // stylised, units / s²
const FADE_IN = 0.14; // s a dropped koi takes to fade into view at the top of its fall
const MAX_STEP = 1 / 40; // longer frames are simulated in several steps
const OPENING = 1.2; // s from the start of the pond until the first koi of the opening rain comes into view

// steering
const KP = 2.4; // heading error (rad) → yaw rate (rad / s)
const W_WALL = 2.6;
const W_SEP = 1.6;
const LOOK_SWIM = 0.9; // seconds of look-ahead toward the pond edge
const LOOK_DART = 0.45;
const HARD_INSET = 0.1; // the body centre can never get closer to the visible edge than this
const DEEP = -1.5; // koi only land (drop, leap) where the floor is at least this far down
const LAND_INSET = 1.05; // landing spots keep this far from the edge
const SHOW_INSET = 0.7; // …or this far, where somebody else chose the spot: the splash must be on screen

// neighbours
const NEAR2 = 3.0 * 3.0;
const T_PRED = 1.4; // seconds of look-ahead toward other koi

// locomotion
const DRAG = 0.95; // 1 / s while swimming
const DRAG_GLIDE = 0.5; // …streamlined, tail still
const STRETCH_K = 230; // squash & stretch spring
const STRETCH_C = 11.5;

// body outline for contact tests: circles at head / middle / tail root (offset along the spine, radius; × size)
const BODY_OFF = [0.3, 0.0, -0.28];
const BODY_RAD = [0.19, 0.21, 0.15];

// gaits
const BEAT = 0;
const GLIDE = 1;
const BURST = 2;
const HOVER = 3;

// scripted behaviours while state === 'rise'
const NONE = 0;
const KISS = 1;
const LEAP = 2;

// Every koi is built by this one constructor, field by field, so that all of them share a single
// hidden class. (An object literal this large would be created in dictionary mode by V8 and each
// koi would end up with a shape of its own, which makes the hot loops several times slower.)
// create() in the school fills in what is random.
class Koi {
  constructor(id, x, z, yaw, floorY) {
    // ---- public (see FISH STATE above) ----
    this.id = id;
    this.seed = 0.5;
    this.size = 1;
    this.x = x;
    this.y = -1;
    this.z = z;
    this.yaw = yaw;
    this.pitch = 0;
    this.roll = 0;
    this.speed = 0.5;
    this.swimPhase = 0;
    this.tailAmp = 1;
    this.bend = 0;
    this.bendLag = 0;
    this.finSpread = 0.3;
    this.stretch = 1;
    this.wet = 0;
    this.fade = 1; // 0 → 1 while a freshly dropped koi fades into view
    this.state = 'swim';
    // ---- private ----
    // personality (filled by applyTraits)
    this.ns = 0; this.cruise = 0.6; this.twitch = 0.3; this.social = 0.5; this.bold = 0.5; this.glideBias = 0.5;
    this.lazy = 0.2; this.hand = 1;
    this.depthPref = 0.5; this.depthRange = 0.3; this.wanderAmp = 0.5; this.wanderFreq = 0.2; this.maxTurn = 1.8;
    this.agility = 5;
    this.beatHz = 1.4; this.turnBias = 0;
    // motion
    this.hx = Math.cos(yaw); this.hz = Math.sin(yaw); this.vx = 0; this.vy = 0; this.vz = 0;
    this.yawRate = 0; this.thrust = 0.5; this.tailRate = 9; this.stretchV = 0; this.stretchT = 1;
    this.nt = 0; // private noise clock
    // gait
    this.gait = BEAT; this.gaitT = 1; this.speedMod = 1;
    // steering memory
    this.uturn = 0; this.latchX = 1; this.latchZ = 1; this.wallUX = 0; this.wallUZ = 0; this.wallU = 0;
    this.roamX = 0; this.roamZ = 0; this.roamT = 0;
    // neighbours (rebuilt every step)
    this.solid = true; this.sepX = 0; this.sepZ = 0; this.pushY = 0; this.brake = 0; this.boost = 0;
    this.capN = 1e9; this.nudgeX = 0; this.nudgeZ = 0; this.aliX = 0; this.aliZ = 0; this.cohX = 0; this.cohZ = 0;
    this.nbr = 0; this.press = 0;
    this.avoidY = 0; this.brakeS = 0;
    // fear
    this.fearX = 0; this.fearZ = 0; this.alert = 0; this.scareT = 0; this.scareX = 0; this.scareZ = 0;
    this.scareP = 0;
    this.fleeYaw = 0; this.dartT = 0; this.dartDur = 1; this.dartP = 0;
    // company
    this.leader = null; this.followT = 0; this.socialT = 5;
    // scripted moments
    this.mode = NONE; this.phase = 0; this.phaseT = 0; this.stateT = 0; this.kisses = 0; this.restUntil = 0;
    // in the air
    this.tLand = 0; this.landX = x; this.landZ = z; this.warned = true; this.contactY = 0; this.flop = 0;
    this.tumP = 0; this.tumR = 0; this.pitchRate = 0; this.rollRate = 0; this.entryPitch = -1; this.entryRoll = 0;
    this.entryYaw = yaw; this.yawOff = 0;
    this.airT = 0; this.airDur = 1; this.vh = 0; this.leapVy = 0; this.leapVh = 0; this.leapV = 0;
    this.leapPitch = 1; this.leapStyle = 0; this.leapSide = 1; this.lastLeap = -100;
    // the plunge
    this.diveK = 3; this.bubbleT = 0; this.bubbleN = 0;
    // floor under / ahead of it
    this.floorHere = floorY; this.floorAhead = floorY; this.floorSlope = 0; this.floorRun = 0; this.rockU = 0;
    this.rockSide = 1; this.surf = 0;
    // lifecycle
    this.leaving = false; this.exitX = 0; this.exitZ = 0; this.gone = false;
    this.rain = false; // one of the opening rain (the counter counts it when it lands)
  }
}

export function createSchool(ctx) {
  const rng = ctx.rng.fork();
  const events = ctx.events;
  const view = ctx.view;
  const params = ctx.params;
  const P = CONFIG.pond;
  const HARD_MAX = CONFIG.fish.hardMax;

  const fish = [];
  const pending = []; // scheduled drops, sorted by spawn time: { t, land, x, z, fixed, seed, size }
  const debug = { bumps: 0, rescues: 0, darts: 0, kisses: 0, leaps: 0, landings: 0 };

  let nextId = 1;
  let clock = 0;
  let tick = 0;
  let lastAddLanding = -10; // when the latest koi that was asked for (add()) comes down
  // The opening rain is there to be seen: its koi wait in the sky while the loading veil is up,
  // until the pond says 'ready' (main.js, as the veil lifts).
  let rainHeld = !!params.intro;
  let lastLanding = -10;
  let nextKiss = rng.range(2.5, 5);
  let nextLeap = rng.range(7, 13);
  let lastScare = -100;
  let anyGone = false;

  // landing-spot pool of the opening rain
  let pool = null;
  let poolUsed = null;
  const recent = new Float32Array(6); // the last three landing spots, newest first
  let recentCount = 0;
  const spots = new Float32Array(HARD_MAX * 2); // every landing spot of the current rain
  let spotCount = 0;
  const spot = { x: 0, z: 0 }; // result of findSpot()
  const landHalf = { w: 0, h: 0 }; // the rectangle koi are being aimed into (half sizes)
  let filled = false; // the pond has been given its first koi (see onResize)
  let planting = null; // the layout of the plants that everybody was last given a place in

  // pointer curiosity
  let interest = 0;
  let pointerStill = 0;
  let lastPX = 0;
  let lastPZ = 0;

  // -------------------------------------------------------------------------------------------
  // small helpers
  // -------------------------------------------------------------------------------------------
  function floorAt(x, z) {
    const y = ctx.floorHeightAt(x, z);
    return y === y ? y : -P.depth;
  }

  /**
   * What is in the way where a koi would come down: 0 open water, 1 a lily pad (or the on-screen
   * controls, which would hide the splash), 2 a blossom. `soon`: also count a line of text that
   * may be up above the controls by the time a koi dropped now gets there.
   */
  function coverAt(x, z, soon) {
    const flora = ctx.flora;
    const c = flora && flora.coverAt ? flora.coverAt(x, z, 0.4) : 0;
    if (c) return c;
    const hud = ctx.hud;
    return hud && hud.covers && hud.covers(x, z, 0.4, soon) ? 1 : 0;
  }

  const insetOf = (f) => 0.24 + 0.1 * f.size;
  const topOf = (f) => Math.min(P.swimTop, -0.27 * f.size);

  /** Body-centre height at which a koi pitched by `pitch` meets the water. */
  function contactHeight(size, pitch) {
    const s = Math.abs(Math.sin(pitch));
    const c = Math.abs(Math.cos(pitch));
    return Math.max(0.5 * size * s, 0.19 * size * c) * 0.85;
  }

  function rememberLanding(x, z) {
    if (spotCount < HARD_MAX) {
      spots[spotCount * 2] = x;
      spots[spotCount * 2 + 1] = z;
      spotCount++;
    }
    recent[4] = recent[2];
    recent[5] = recent[3];
    recent[2] = recent[0];
    recent[3] = recent[1];
    recent[0] = x;
    recent[1] = z;
    if (recentCount < 3) recentCount++;
  }

  function setGait(f, gait, duration) {
    f.gait = gait;
    f.gaitT = duration;
    if (gait === BEAT) f.speedMod = rng.range(0.72, 1.28);
  }

  function nextGait(f) {
    const r = rng.float();
    const g = f.gait;
    if (g === BEAT) {
      const pGlide = 0.44 + 0.4 * f.glideBias;
      const pBurst = 0.04 + 0.08 * f.twitch;
      const pHover = 0.03 + 0.2 * f.lazy;
      if (r < pGlide) setGait(f, GLIDE, rng.range(0.8, 2.1) * (0.7 + 0.6 * f.glideBias));
      else if (r < pGlide + pBurst) setGait(f, BURST, rng.range(0.35, 0.7));
      else if (r < pGlide + pBurst + pHover && f.alert < 0.2) setGait(f, HOVER, rng.range(2, 5.5));
      else setGait(f, BEAT, rng.range(1.4, 3.6));
    } else if (g === GLIDE) {
      if (r < 0.06 + 0.1 * f.twitch) setGait(f, BURST, rng.range(0.35, 0.65));
      else setGait(f, BEAT, rng.range(1.3, 4.2) * (1.25 - 0.5 * f.glideBias));
    } else if (g === BURST) {
      if (r < 0.65) setGait(f, GLIDE, rng.range(0.9, 1.8));
      else setGait(f, BEAT, rng.range(1.5, 3.5));
    } else {
      setGait(f, BEAT, rng.range(2, 5));
    }
  }

  function newRoam(f) {
    // Destinations lean toward the rim: koi that travel between uniformly random spots would
    // crowd the middle of the pond (every path crosses it) and leave the edges of the screen empty.
    const hw = Math.max(0.4, view.halfW - 0.85);
    const hh = Math.max(0.4, view.halfH - 0.85);
    let x = rng.range(-1, 1);
    let z = rng.range(-1, 1);
    if (rng.float() < 0.6) {
      if (rng.float() * (hw + hh) < hh) x = rng.sign() * (1 - 0.3 * rng.float() * rng.float());
      else z = rng.sign() * (1 - 0.3 * rng.float() * rng.float());
    }
    f.roamX = x * hw;
    f.roamZ = z * hh;
    f.roamT = rng.range(9, 24);
  }

  // -------------------------------------------------------------------------------------------
  // creation
  // -------------------------------------------------------------------------------------------
  function create(x, z, seed, size) {
    const yaw = rng.range(-Math.PI, Math.PI);
    const f = new Koi(nextId++, x, z, yaw, -P.depth);
    f.seed = seed === undefined ? rng.float() : seed;
    f.size = size === undefined ? rollSize() : size;
    f.swimPhase = rng.range(0, TAU);
    f.nt = rng.range(0, 1000);
    f.gaitT = rng.range(0.5, 3.5);
    f.speedMod = rng.range(0.75, 1.25);
    f.socialT = rng.range(3, 12);
    applyTraits(f);
    newRoam(f);
    fish.push(f);
    return f;
  }

  const rollSize = () => 0.85 + Math.pow(rng.float(), 1.7) * 0.8;

  // One hidden class for every koi from the very first frame. The JIT specialises code on the
  // shape of the fish object – including "this field has only ever held small integers / has
  // never been reassigned / has only ever been null". Without this, the first minute (the
  // opening rain!) is spent de- and re-optimising as fields see their first real values.
  // So: touch every field of one throw-away koi with a value of the kind it will hold later.
  const INTEGER_FIELDS = { id: 1, gait: 1, mode: 1, phase: 1, kisses: 1, uturn: 1, leapStyle: 1, bubbleN: 1 };
  function primeShape() {
    const p = create(0, 0, 0.5, 1);
    fish.pop();
    nextId--;
    for (const k in p) {
      const v = p[k];
      if (typeof v === 'number') p[k] = INTEGER_FIELDS[k] === 1 ? v + 1 : v + 0.5;
      else if (typeof v === 'boolean') p[k] = !v;
      else if (typeof v === 'string') p[k] = 'dive';
      else if (v === null) {
        p[k] = p;
        p[k] = null;
      }
    }
  }

  /**
   * The koi that are at home already (no entrance) take their places: all over the pond, out in
   * the open where they are seen, swimming along as if they had always been there.
   */
  function settle() {
    const home = fish.filter((f) => f.state === 'swim');
    const at = scatterSpots(rng, home.length, Math.max(0.5, view.halfW - 0.9), Math.max(0.5, view.halfH - 0.9), null, 0, isOpen);
    for (let i = 0; i < home.length; i++) {
      const f = home[i];
      f.x = at[i * 2];
      f.z = at[i * 2 + 1];
      newRoam(f);
      f.floorHere = f.floorAhead = floorAt(f.x, f.z);
      const top = topOf(f);
      const bottom = Math.max(P.swimBottom, f.floorHere + 0.3 * f.size + 0.06);
      f.y = bottom < top ? clamp(lerp(top, P.swimBottom, f.depthPref), bottom, top) : top;
      f.speed = f.cruise * rng.range(0.6, 1.1);
      f.thrust = DRAG * f.speed;
      f.tailRate = TAU * f.beatHz;
      if (rng.float() < 0.3) setGait(f, GLIDE, rng.range(0.4, 1.6));
    }
  }

  /** A koi dropped from the sky so that it meets the water at (x, z) after `fall` seconds. */
  function createFalling(x, z, fall, seed, size) {
    const f = create(x, z, seed, size);
    const drop = Math.max(3, view.dropHeight || 7.5);
    fall = clamp(fall, 0.5, 1.1);

    // Entry attitude: mostly clean nose-first dives, now and then a happy belly flop.
    f.flop = rng.float() < 0.16 ? rng.range(0.55, 1) : rng.range(0, 0.22);
    f.entryPitch = -lerp(1.12, 0.4, f.flop) + rng.range(-0.1, 0.1);
    f.entryRoll = rng.range(-0.2, 0.2);
    f.contactY = contactHeight(f.size, f.entryPitch);

    // A little sideways travel, biased toward open water, so it enters at an angle and has
    // somewhere to go afterwards.
    const edge = saturate(Math.max(Math.abs(x) / Math.max(1, view.halfW), Math.abs(z) / Math.max(1, view.halfH)) * 1.5 - 0.5);
    const dir = Math.atan2(-z, -x) + rng.range(-1, 1) * lerp(Math.PI, 1.0, edge);
    const hs = rng.range(0.35, 1.25);
    f.vx = Math.cos(dir) * hs;
    f.vz = Math.sin(dir) * hs;
    f.vh = hs;
    f.entryYaw = dir;
    f.yawOff = rng.range(-1.3, 1.3);
    f.yaw = dir + f.yawOff;
    f.hx = Math.cos(f.yaw);
    f.hz = Math.sin(f.yaw);

    // Back-solve the start so the body meets the water exactly at (x, z), exactly `fall` s from now.
    const h = drop - f.contactY;
    f.vy = (0.5 * GRAVITY * fall * fall - h) / fall;
    if (f.vy > -0.2) {
      // (only when the drop height is unusually small) fall a little faster instead of floating
      f.vy = -0.2;
      fall = (f.vy + Math.sqrt(f.vy * f.vy + 2 * GRAVITY * h)) / GRAVITY;
    }
    const nose = 0.4 * f.size * Math.cos(f.entryPitch) * (1 - f.flop);
    f.x = x - f.vx * fall - Math.cos(dir) * nose;
    f.z = z - f.vz * fall - Math.sin(dir) * nose;
    f.y = drop;
    f.landX = x;
    f.landZ = z;
    f.tLand = clock + fall;
    f.warned = false;

    // slight random tumble on the way down
    f.tumP = rng.range(-0.7, 0.2);
    f.pitchRate = rng.range(-1.5, 0.5);
    f.tumR = rng.range(-0.75, 0.75);
    f.rollRate = rng.range(-2.6, 2.6);
    f.pitch = f.tumP;
    f.roll = f.tumR;

    f.state = 'fall';
    f.solid = false;
    f.wet = 1;
    f.fade = 0; // it starts close under the camera, several times life size: let it fade in, not pop up
    f.speed = hs;
    f.tailAmp = 1.45;
    f.tailRate = TAU * 4.1 * Math.pow(1.25 / f.size, 0.4);
    f.finSpread = 0.9;
    f.thrust = 0;
    return f;
  }

  // -------------------------------------------------------------------------------------------
  // drops: the opening rain, add(), setCount()
  // -------------------------------------------------------------------------------------------
  function schedule(p) {
    let i = pending.length;
    while (i > 0 && pending[i - 1].t > p.t) i--;
    pending.splice(i, 0, p);
  }

  /** Take the measure of the landing rectangle. Returns whether it changed. */
  function measure() {
    const w = Math.max(0.3, view.halfW - LAND_INSET);
    const h = Math.max(0.3, view.halfH - LAND_INSET);
    const changed = w !== landHalf.w || h !== landHalf.h;
    landHalf.w = w;
    landHalf.h = h;
    return changed;
  }

  /** Spots for the next `n` koi of the opening rain, evenly spread between those already used. */
  function scatterPool(n) {
    // (a third more spots than koi, so a spot that is busy when its turn comes can be swapped)
    const m = n + Math.ceil(n * 0.35) + 2;
    pool = scatterSpots(rng, m, landHalf.w, landHalf.h, spots, spotCount);
    poolUsed = new Uint8Array(m);
  }

  /** Sizes for `n` koi, the biggest one last: the opening rain ends with it. */
  function rollSizes(n) {
    const sizes = [];
    for (let i = 0; i < n; i++) sizes.push(rollSize());
    let big = 0;
    for (let i = 1; i < n; i++) if (sizes[i] > sizes[big]) big = i;
    if (n > 0) sizes.push(sizes.splice(big, 1)[0]);
    return sizes;
  }

  /** Koi of these sizes rain into the pond one after the other, paced like fireworks. */
  function planRain(sizes, delay) {
    const n = sizes.length;
    if (n <= 0) return;
    spotCount = 0;
    scatterPool(n);
    // unhurried: every landing gets its moment (a big school is hurried along so it does not take for ever)
    const gaps = rainGaps(rng, n, clamp(n * CONFIG.fish.rainGap, 2.2, CONFIG.fish.rainMax));

    let land = clock + delay + 0.88;
    for (let i = 0; i < n; i++) {
      land += gaps[i];
      const fall = rng.range(0.84, 0.9);
      schedule({ t: land - fall, land, x: 0, z: 0, fixed: false, pooled: true, seed: rng.float(), size: sizes[i] });
    }
  }

  /** Is (x, z) deep water with nothing over it that would hide a splash? */
  const isOpen = (x, z) => floorAt(x, z) < DEEP && coverAt(x, z, true) === 0;

  /** …and with nobody about `fall` seconds from now? */
  const isClear = (x, z, fall) => crowding(x, z, fish, fall) < 0.35 && isOpen(x, z);

  /**
   * The best of a handful of candidates to come down on in `fall` seconds: clear water, away from
   * the latest landings. The first `near` candidates are drawn around (x, z), the others anywhere
   * in the pond. The result is in `spot`.
   *
   * Whatever would hide the splash - a lily pad, the controls, worst of all a blossom - loses to
   * open water however busy that water is, so cover is compared first and the score only after it.
   * And should every one of the handful be covered (a small pond can be half plants and buttons,
   * and a crowded one on a phone used to talk itself into a spot under the dock now and then),
   * the search goes on across the whole pond until one is not.
   */
  function findSpot(x, z, near, tries, fall) {
    const hw = landHalf.w;
    const hh = landHalf.h;
    let best = -1e9;
    let bestCover = 9;
    for (let c = 0; c < tries || (bestCover > 0 && c < tries + 48); c++) {
      const cx = c < near ? clamp(x + rng.range(-1.1, 1.1), -hw, hw) : rng.range(-hw, hw);
      const cz = c < near ? clamp(z + rng.range(-1.1, 1.1), -hh, hh) : rng.range(-hh, hh);
      const cover = coverAt(cx, cz, true);
      let score = -3 * crowding(cx, cz, fish, fall);
      if (floorAt(cx, cz) > DEEP) score -= 6; // a rock just under the surface: not there
      for (let r = 0; r < recentCount; r++) {
        const d = Math.hypot(cx - recent[r * 2], cz - recent[r * 2 + 1]);
        if (d < 3) score -= (3 - d) * 0.8;
      }
      for (let r = 0; r < spotCount; r++) {
        // not where a splash has been already
        const d = Math.hypot(cx - spots[r * 2], cz - spots[r * 2 + 1]);
        if (d < 1.7) score -= (1.7 - d) * 2;
      }
      if (cover < bestCover || (cover === bestCover && score > best)) {
        best = score;
        bestCover = cover;
        spot.x = cx;
        spot.z = cz;
      }
    }
  }

  function spawnDrop(p) {
    const fall = p.land - clock;
    let x = p.x;
    let z = p.z;
    if (p.fixed) {
      // the user chose the spot: honour it (just keep the splash on screen)
      x = clamp(x, -(view.halfW - SHOW_INSET), view.halfW - SHOW_INSET);
      z = clamp(z, -(view.halfH - SHOW_INSET), view.halfH - SHOW_INSET);
    } else {
      let found = false;
      if (p.pooled && pool) {
        let i = -1;
        if (recentCount === 0) {
          // open in the middle of the pond: the spot nearest to it that is free
          let best = 1e9;
          for (let k = 0; k < poolUsed.length; k++) {
            const px = pool[k * 2];
            const pz = pool[k * 2 + 1];
            const d = px * px + pz * pz + (isClear(px, pz, fall) ? 0 : 1e6);
            if (!poolUsed[k] && d < best) {
              best = d;
              i = k;
            }
          }
        } else {
          i = pickSpot(pool, poolUsed, recent, recentCount, fish, fall, rng);
        }
        if (i >= 0) {
          poolUsed[i] = 1;
          x = pool[i * 2];
          z = pool[i * 2 + 1];
          found = isClear(x, z, fall);
        }
      }
      if (!found) {
        // (a koi of the rain stays close to its planned spot if it can: that keeps the spread even)
        if (p.pooled) findSpot(x, z, 6, 10, fall);
        else findSpot(x, z, 0, 16, fall);
        x = spot.x;
        z = spot.z;
      }
    }
    rememberLanding(x, z);
    createFalling(x, z, fall, p.seed, p.size).rain = p.pooled === true;
  }

  /**
   * The window has another size or was turned over while koi are on their way in: the rest of the
   * opening rain gets new spots, spread over the pond as it is now, and koi that are in the air
   * come down where they can be seen. Runs when the plants and the controls have found their new
   * places.
   */
  function onResize() {
    const changed = measure();
    const replanted = ctx.flora.layout !== planting;
    planting = ctx.flora.layout;
    if (!filled) {
      // the very first layout: everything has its place now, so the koi can have theirs
      filled = true;
      populate();
      return;
    }
    if (!changed || params.specimen) return; // (a change of quality re-lays everything at the same size)
    // A window that is still opening: nobody is to start outside the pond as it turns out to be.
    // (Only when the plants were set out anew too, and all of the picture is another one. When a
    // window grows or shrinks by a little they just move along with its edges, and the koi, in
    // view already, stay where they are.)
    if (clock < OPENING && replanted) settle();
    for (let i = 0; i < fish.length; i++) {
      const f = fish[i];
      if (f.state !== 'fall') continue;
      const x = f.landX;
      const z = f.landZ;
      const shown = Math.abs(x) <= view.halfW - SHOW_INSET && Math.abs(z) <= view.halfH - SHOW_INSET;
      if (shown && isOpen(x, z)) continue;
      // the nearest place inside if that is open water, or else the best of some others
      const fall = Math.max(0, f.tLand - clock);
      f.landX = f.landZ = 1e4; // (it is not in its own way)
      spot.x = clamp(x, -landHalf.w, landHalf.w);
      spot.z = clamp(z, -landHalf.h, landHalf.h);
      if (!isClear(spot.x, spot.z, fall)) findSpot(spot.x, spot.z, 8, 16, fall);
      f.x += spot.x - x;
      f.z += spot.z - z;
      f.landX = spot.x;
      f.landZ = spot.z;
      f.warned = false; // somebody else is underneath now
      rememberLanding(spot.x, spot.z);
    }
    let waiting = 0;
    for (let i = 0; i < pending.length; i++) if (pending[i].pooled) waiting++;
    if (waiting) scatterPool(waiting);
  }

  function add(x, z) {
    if (params.specimen) return false;
    if (fish.length + pending.length >= HARD_MAX) return false;
    const fixed = Number.isFinite(x) && Number.isFinite(z);
    const fall = rng.range(0.84, 0.9);
    let land = clock + fall;
    if (!fixed) {
      // Several requests at once arrive as a little shower, not as a clump. (They do not queue
      // up behind the opening rain: a koi that is asked for comes now.)
      land = Math.max(land, lastAddLanding + rng.range(0.14, 0.3));
      lastAddLanding = land;
    }
    schedule({ t: land - fall, land, x: fixed ? x : 0, z: fixed ? z : 0, fixed, pooled: false, seed: rng.float(), size: rollSize() });
    return true;
  }

  function population() {
    let n = pending.length;
    for (let i = 0; i < fish.length; i++) if (!fish[i].leaving) n++;
    return n;
  }

  /**
   * The number for the counter. A koi that was asked for counts at once (the press is answered),
   * a koi of the opening rain when it hits the water - so the counter ticks up with the splashes
   * instead of announcing the whole school before the first one has arrived.
   */
  function arrived() {
    let n = 0;
    for (let i = 0; i < pending.length; i++) if (!pending[i].pooled) n++;
    for (let i = 0; i < fish.length; i++) {
      const f = fish[i];
      if (!f.leaving && !(f.rain && f.state === 'fall')) n++;
    }
    return n;
  }

  /** Send a koi away: it swims off across the nearest edge and is removed once out of sight. */
  function dismiss(f) {
    f.leaving = true;
    f.leader = null;
    let best = 1e9;
    const sides = [1, 0, -1, 0, 0, 1, 0, -1];
    for (let k = 0; k < 4; k++) {
      const nx = sides[k * 2];
      const nz = sides[k * 2 + 1];
      const d = nx !== 0 ? view.halfW - f.x * nx : view.halfH - f.z * nz;
      const cost = d - 1.3 * (f.hx * nx + f.hz * nz);
      if (cost < best) {
        best = cost;
        f.exitX = nx;
        f.exitZ = nz;
      }
    }
  }

  function setCount(n) {
    n = clamp(Math.round(Number(n) || 0), 0, HARD_MAX);
    if (params.specimen) {
      fish.length = 0;
      populateSpecimens(n);
      return;
    }
    let have = population();
    // fewer: cancel drops that have not started, then ask swimmers to leave
    while (have > n && pending.length) {
      pending.pop();
      have--;
    }
    while (have > n) {
      let pick = null;
      let best = 1e9;
      for (let i = 0; i < fish.length; i++) {
        const f = fish[i];
        if (f.leaving) continue;
        const edge = Math.min(view.halfW - Math.abs(f.x), view.halfH - Math.abs(f.z));
        const cost = edge + (f.state === 'swim' ? 0 : 6);
        if (cost < best) {
          best = cost;
          pick = f;
        }
      }
      if (!pick) break;
      dismiss(pick);
      have--;
    }
    // more: call back koi that are still on their way out, then drop new ones
    for (let i = 0; i < fish.length && have < n; i++) {
      const f = fish[i];
      if (f.leaving && Math.abs(f.x) < view.halfW && Math.abs(f.z) < view.halfH) {
        f.leaving = false;
        newRoam(f);
        have++;
      }
    }
    while (have < n) {
      if (!add()) break;
      have++;
    }
  }

  // Development aid (?specimen=1): koi hold position in a grid so their look can be inspected.
  // Rows sit at increasing depth; seeds are spread evenly so every variety shows up.
  function populateSpecimens(n) {
    const v = ctx.view;
    const cols = Math.max(1, Math.ceil(Math.sqrt(n * v.aspect * 0.55)));
    const rows = Math.max(1, Math.ceil(n / cols));
    for (let i = 0; i < n; i++) {
      const c = i % cols;
      const r = Math.floor(i / cols);
      const f = create(((c + 0.5) / cols - 0.5) * v.w * 0.92, ((r + 0.5) / rows - 0.5) * v.h * 0.9);
      f.seed = (i + 0.5) / n;
      f.size = 1.25;
      f.y = ctx.params.air ? 0.7 : rows > 1 ? -0.4 - (1.6 * r) / (rows - 1) : -0.5;
      f.yaw = c % 2 ? 0.35 : -0.35;
      f.state = 'specimen';
      f.homeYaw = f.yaw;
      f.index = i;
    }
  }

  function updateSpecimen(f, dt, time) {
    f.swimPhase += 6.5 * dt;
    f.tailAmp = 1;
    f.bend = 0.75 * Math.sin(time * 0.9 + f.index * 1.7);
    f.bendLag += (f.bend - f.bendLag) * damp(2.5, dt);
    f.yaw = f.homeYaw + f.bend * 0.25;
    f.roll = f.bend * 0.2;
    f.pitch = 0.12 * Math.sin(time * 0.6 + f.index);
    f.finSpread = 0.5 + 0.5 * Math.sin(time * 0.7 + f.index * 0.9);
    f.wet = ctx.params.air ? 1 : 0;
    f.speed = 0.6;
  }

  /** The koi the pond starts with: most of them are in the water already, the last few fall in. */
  function populate() {
    if (params.specimen) return populateSpecimens(params.fish ?? 12);
    const n = clamp(Math.round(params.fish ?? ctx.defaultFishCount()), 0, HARD_MAX);
    const rain = params.intro ? clamp(Math.round(CONFIG.fish.rainCount), 0, n) : 0;
    const sizes = rollSizes(n);
    for (let i = 0; i < n - rain; i++) create(0, 0, undefined, sizes[i]);
    settle();
    planRain(sizes.slice(n - rain), n > rain ? OPENING : 0.3); // (time to see who is there before the first splash)
  }

  // -------------------------------------------------------------------------------------------
  // fear
  // -------------------------------------------------------------------------------------------
  const canReact = (f) =>
    f.state === 'swim' || f.state === 'dart' || (f.state === 'rise' && f.mode === KISS) || (f.state === 'dive' && f.stateT > 0.55);

  /** Something startling happened at (x, z). power 0..1; the reaction comes after `delay` s. */
  function scare(f, x, z, power, delay) {
    if (!canReact(f)) return;
    if (power < 0.24) {
      // only a flinch: lean away, pick up the pace
      const dx = f.x - x;
      const dz = f.z - z;
      const d = Math.sqrt(dx * dx + dz * dz) + 1e-3;
      f.fearX += (dx / d) * (0.5 + power * 2);
      f.fearZ += (dz / d) * (0.5 + power * 2);
      f.alert = Math.max(f.alert, 0.3 + power);
      if (f.state === 'swim' && f.gait !== BURST) setGait(f, BURST, 0.3 + power);
      return;
    }
    if (f.scareT > 0 && f.scareP >= power) return;
    if (f.state === 'dart' && f.dartT < 0.35 && f.dartP >= power) return;
    f.scareT = Math.max(delay, 1e-3);
    f.scareX = x;
    f.scareZ = z;
    f.scareP = power > 1 ? 1 : power;
  }

  function beginDart(f) {
    const p = f.scareP;
    let ax = f.x - f.scareX;
    let az = f.z - f.scareZ;
    let l = Math.sqrt(ax * ax + az * az);
    if (l < 0.05) {
      const a = rng.range(-Math.PI, Math.PI);
      ax = Math.cos(a);
      az = Math.sin(a);
      l = 1;
    }
    // mostly away from the threat, never in a perfectly straight line, with some of its own momentum
    const j = rng.range(-0.5, 0.5);
    const cj = Math.cos(j);
    const sj = Math.sin(j);
    const bx = (ax * cj - az * sj) / l + f.hx * 0.35;
    const bz = (az * cj + ax * sj) / l + f.hz * 0.35;
    l = Math.sqrt(bx * bx + bz * bz) + 1e-6;
    const inset = insetOf(f) + 0.35;
    aimInside(f.x, f.z, bx / l, bz / l, 1.5 + 1.7 * p, view.halfW - inset, view.halfH - inset);
    f.fleeYaw = Math.atan2(wallOut.z, wallOut.x);

    f.state = 'dart';
    f.mode = NONE;
    f.stateT = 0;
    f.dartT = 0;
    f.dartP = p;
    f.dartDur = lerp(0.55, 1.2, p) * rng.range(0.9, 1.15);
    f.leader = null;
    f.uturn = 0;
    f.gait = BEAT;
    f.gaitT = 2;
    f.alert = Math.max(f.alert, 0.55 + 0.45 * p);
    f.avoidY = Math.max(-0.8, f.avoidY - 0.45 * p); // …and down, away from whatever came from above
    f.stretchV += 0.6 * p;
    lastScare = clock;
    debug.darts++;
    if (p > 0.55) {
      if (f.y > -0.6) events.emit('splash', { kind: 'blup', x: f.x, z: f.z, power: 0.5 + 0.5 * p, size: f.size });
      if (rng.float() < 0.7) events.emit('bubbles', { x: f.x, y: f.y + 0.05, z: f.z, count: rng.int(2, 4), spread: 0.1 * f.size });
    }
  }

  function onTouch(e) {
    if (!e || params.specimen || !Number.isFinite(e.x) || !Number.isFinite(e.z)) return;
    const s = clamp(e.strength === undefined ? 1 : Number(e.strength) || 0, 0, 1.5);
    const kind = e.kind || 'down';
    if (kind === 'down') {
      lastScare = clock;
      const R = 1.2 + 0.85 * s; // ≈ 2 units for a firm poke
      for (let i = 0; i < fish.length; i++) {
        const f = fish[i];
        const dx = f.x - e.x;
        const dz = f.z - e.z;
        const d2 = dx * dx + dz * dz;
        if (d2 > R * R) continue;
        const d = Math.sqrt(d2);
        const power = Math.pow(1 - d / R, 0.6) * (0.5 + 0.55 * s) * (1.14 - 0.3 * f.bold);
        scare(f, e.x, e.z, power, 0.02 + d * 0.055 + rng.float() * 0.05); // the fright spreads outward
      }
    } else if (kind === 'drag') {
      lastScare = clock;
      const R = 1.5;
      for (let i = 0; i < fish.length; i++) {
        const f = fish[i];
        if (!canReact(f)) continue;
        const dx = f.x - e.x;
        const dz = f.z - e.z;
        const d2 = dx * dx + dz * dz;
        if (d2 > R * R) continue;
        const d = Math.sqrt(d2) + 1e-3;
        const k = 1 - d / R;
        const push = k * (0.3 + 0.8 * s) * (1.15 - 0.4 * f.bold);
        f.fearX += (dx / d) * push;
        f.fearZ += (dz / d) * push;
        const m = Math.sqrt(f.fearX * f.fearX + f.fearZ * f.fearZ);
        if (m > 1.3) {
          f.fearX *= 1.3 / m;
          f.fearZ *= 1.3 / m;
        }
        f.alert = Math.max(f.alert, 0.25 + 0.4 * k);
        if (d < 0.6 && s > 0.4 && f.state !== 'dart') scare(f, e.x, e.z, 0.45 + 0.3 * s, 0.02);
      }
    } else if (s > 0.6) {
      // a fast hover: only koi right under the cursor shy away a little
      for (let i = 0; i < fish.length; i++) {
        const f = fish[i];
        if (!canReact(f)) continue;
        const dx = f.x - e.x;
        const dz = f.z - e.z;
        const d2 = dx * dx + dz * dz;
        if (d2 > 0.5) continue;
        const d = Math.sqrt(d2) + 1e-3;
        f.fearX += (dx / d) * 0.25;
        f.fearZ += (dz / d) * 0.25;
      }
    }
  }

  /** A koi is about to come down at (a.landX, a.landZ): whoever is underneath makes room. */
  function warnLanding(a) {
    a.warned = true;
    for (let i = 0; i < fish.length; i++) {
      const f = fish[i];
      if (f === a || !canReact(f)) continue;
      const R = 0.8 + 0.45 * a.size + 0.25 * f.size;
      const dx = f.x - a.landX;
      const dz = f.z - a.landZ;
      const d2 = dx * dx + dz * dz;
      if (d2 < R * R) scare(f, a.landX, a.landZ, lerp(0.42, 0.85, 1 - Math.sqrt(d2) / R), rng.range(0, 0.08));
    }
  }

  // -------------------------------------------------------------------------------------------
  // entering the water (after a fall or a leap)
  // -------------------------------------------------------------------------------------------
  function enterWater(f, vImpact) {
    const hs = Math.sqrt(f.vx * f.vx + f.vz * f.vz);
    let dirX = f.hx;
    let dirZ = f.hz;
    if (hs > 0.05) {
      dirX = f.vx / hs;
      dirZ = f.vz / hs;
    }
    const total = Math.sqrt(vImpact * vImpact + hs * hs);
    const power = clamp((0.3 + 0.052 * total) * (0.72 + 0.28 * f.size) * (1 + 0.22 * f.flop), 0.35, 1.6);
    const sx = f.landX;
    const sz = f.landZ;
    events.emit('splash', { kind: 'land', x: sx, z: sz, power, size: f.size, dirX, dirZ });
    events.emit('bubbles', { x: sx, y: -0.12, z: sz, count: Math.round(6 + 9 * power), spread: 0.26 * f.size });
    debug.landings++;
    lastLanding = clock;

    // attitude: undo whole turns left over from flips and rolls (invisible), settle the rest
    f.pitch -= TAU * Math.round(f.pitch / TAU);
    f.roll -= TAU * Math.round(f.roll / TAU);

    f.state = 'dive';
    f.fade = 1;
    f.mode = NONE;
    f.solid = true;
    f.stateT = 0;
    f.wet = 1;
    f.floorHere = f.floorAhead = floorAt(f.x, f.z);

    // The plunge: the water takes most of the momentum at once (that is the splash), the rest
    // bleeds off exponentially so the koi sinks to a chosen depth and levels out there.
    // (a slow entry – a leap – keeps nearly all of its speed, a drop from the sky loses over half)
    f.vy = -vImpact * clamp(1.15 - 0.048 * vImpact, 0.44, 0.95) * (1 - 0.3 * f.flop);
    let yEnd = -clamp(0.42 + 0.078 * vImpact, 0.8, 1.7) * (1 - 0.3 * f.flop) * rng.range(0.88, 1.1);
    yEnd = Math.min(yEnd, topOf(f) - 0.22); // …properly under water
    yEnd = Math.max(yEnd, f.floorHere + 0.34 * f.size + 0.12); // …but not into the ground
    yEnd = Math.min(yEnd, topOf(f));
    f.diveK = clamp(-f.vy / Math.max(0.3, f.y - yEnd), 1.5, 14);
    f.speed = hs * 0.6;
    f.vh = 0;
    f.thrust = 0;
    f.yawRate = 0;
    f.uturn = 0;
    f.stretchV = -(1.5 + 0.3 * vImpact) * (1 + 0.3 * f.flop); // squash
    f.stretchT = 1;
    f.bubbleT = 0.06;
    f.bubbleN = 7;
    f.alert = Math.max(f.alert, 0.5);
    f.avoidY = 0;
    setGait(f, BEAT, rng.range(1.6, 3));
    f.speedMod = 1.3;
    newRoam(f);

    // neighbours flinch from the splash
    const R = 1.5 + 0.6 * power;
    for (let i = 0; i < fish.length; i++) {
      const o = fish[i];
      if (o === f || !canReact(o) || o.state === 'dart' || o.scareT > 0) continue;
      const dx = o.x - sx;
      const dz = o.z - sz;
      const d2 = dx * dx + dz * dz;
      if (d2 < R * R) scare(o, sx, sz, 0.21 * (1 - Math.sqrt(d2) / R) * power, 0);
    }
  }

  // -------------------------------------------------------------------------------------------
  // per-step preparation + the pair pass
  // -------------------------------------------------------------------------------------------
  function prepare() {
    for (let i = 0; i < fish.length; i++) {
      const f = fish[i];
      f.hx = Math.cos(f.yaw);
      f.hz = Math.sin(f.yaw);
      if (f.state === 'fall' || f.state === 'leap') {
        f.solid = false; // in the air: vx / vz hold its flight velocity
      } else {
        f.solid = true;
        f.vx = f.hx * f.speed;
        f.vz = f.hz * f.speed;
      }
      f.sepX = f.sepZ = f.pushY = f.brake = f.boost = 0;
      f.capN = 1e9;
      f.nudgeX = f.nudgeZ = 0;
      f.aliX = f.aliZ = f.cohX = f.cohZ = f.nbr = f.press = 0;
    }
  }

  function neighbours() {
    const n = fish.length;
    for (let i = 0; i < n - 1; i++) {
      const a = fish[i];
      if (!a.solid) continue;
      for (let j = i + 1; j < n; j++) {
        const b = fish[j];
        if (!b.solid) continue;
        const dx = b.x - a.x;
        const dz = b.z - a.z;
        const d2 = dx * dx + dz * dz;
        if (d2 > NEAR2) continue;
        const d = Math.sqrt(d2) + 1e-5;
        const S = a.size + b.size;
        const dy = b.y - a.y;
        const ady = dy < 0 ? -dy : dy;
        const Hc = 0.19 * S + 0.08; // vertical clearance two bodies need to pass over each other
        const ux = dx / d;
        const uz = dz / d;

        // Which of the two is (or should be) on top: the higher one; a tie goes to the surface lover.
        const tie = b.depthPref < a.depthPref ? 1 : -1;
        const up = ady > 0.1 ? (dy > 0 ? 1 : -1) : tie;

        // (1) personal space: a soft push apart, weaker for koi at different depths
        const Rs = 0.42 * S + 0.3;
        if (d < Rs) {
          const k = 1 - d / Rs;
          const p = k * k * (1 - 0.7 * smoothstep(0.25, 0.8, ady));
          a.sepX -= ux * p;
          a.sepZ -= uz * p;
          b.sepX += ux * p;
          b.sepZ += uz * p;
        }

        // (2) bodies touching right now (three circles along each spine: head, middle, tail root):
        //     get out of each other, whatever it takes
        if (d < 0.62 * S && ady < Hc) {
          let best = 1;
          let bestR = 0;
          let gx = 0;
          let gz = 0;
          for (let p = 0; p < 3; p++) {
            const oa = BODY_OFF[p] * a.size;
            const ax = a.hx * oa;
            const az = a.hz * oa;
            const ra = BODY_RAD[p] * a.size;
            for (let q = 0; q < 3; q++) {
              const ob = BODY_OFF[q] * b.size;
              const ex = dx + b.hx * ob - ax;
              const ez = dz + b.hz * ob - az;
              const r = ra + BODY_RAD[q] * b.size;
              const g = (ex * ex + ez * ez) / (r * r);
              if (g < best) {
                best = g;
                bestR = r;
                gx = ex;
                gz = ez;
              }
            }
          }
          if (best < 1) {
            const gl = Math.sqrt(gx * gx + gz * gz) + 1e-5;
            const pen = 1 - Math.sqrt(best);
            const vert = 1 - ady / Hc;
            const p = pen * vert * 3;
            gx /= gl;
            gz /= gl;
            a.sepX -= gx * p;
            a.sepZ -= gz * p;
            b.sepX += gx * p;
            b.sepZ += gz * p;
            // …including a shove, as when two fish actually brush past each other
            const shove = Math.min(0.9, pen * bestR * 6) * vert * (2 - vert);
            a.nudgeX -= gx * shove;
            a.nudgeZ -= gz * shove;
            b.nudgeX += gx * shove;
            b.nudgeZ += gz * shove;
            const lift = (Hc - ady) * 2;
            a.pushY -= up * lift;
            b.pushY += up * lift;
            a.press += p;
            b.press += p;
          }
        }

        // (3) never run into the koi in front: the nose-to-body gap sets a speed limit, exactly
        //     like the pond edge does (bodies are treated as oriented boxes here)
        if (ady < Hc) {
          const c = a.hx * b.hx + a.hz * b.hz;
          const s = a.hx * b.hz - a.hz * b.hx;
          const ac = c < 0 ? -c : c;
          const as = s < 0 ? -s : s;
          const relax = (ady / Hc) * 1.6; // nearly clear over / under: hardly any limit
          // a looks ahead
          let al = dx * a.hx + dz * a.hz;
          if (al > 0) {
            const lat = dz * a.hx - dx * a.hz;
            const lane = 0.22 * a.size + b.size * (0.5 * as + 0.2 * ac) + 0.06;
            if (lat < lane && lat > -lane) {
              const gap = al - 0.5 * a.size - b.size * (0.48 * ac + 0.2 * as);
              const vb = b.vx * a.hx + b.vz * a.hz;
              const off = lat / lane;
              const lim = Math.max(0.03, (vb > 0 ? vb : 0) + 1.6 * gap) + relax + off * off * 0.9;
              if (lim < a.capN) a.capN = lim;
            }
          }
          // b looks ahead
          al = -(dx * b.hx + dz * b.hz);
          if (al > 0) {
            const lat = -(dz * b.hx - dx * b.hz);
            const lane = 0.22 * b.size + a.size * (0.5 * as + 0.2 * ac) + 0.06;
            if (lat < lane && lat > -lane) {
              const gap = al - 0.5 * b.size - a.size * (0.48 * ac + 0.2 * as);
              const va = a.vx * b.hx + a.vz * b.hz;
              const off = lat / lane;
              const lim = Math.max(0.03, (va > 0 ? va : 0) + 1.6 * gap) + relax + off * off * 0.9;
              if (lim < b.capN) b.capN = lim;
            }
          }
        }

        // (4) where will we be closest, and when?
        const rvx = b.vx - a.vx;
        const rvz = b.vz - a.vz;
        const rv2 = rvx * rvx + rvz * rvz;
        let t = rv2 > 1e-4 ? -(dx * rvx + dz * rvz) / rv2 : 0;
        t = t < 0 ? 0 : t > T_PRED ? T_PRED : t;
        const cx = dx + rvx * t;
        const cz = dz + rvz * t;
        const dyp = dy + (b.vy - a.vy) * t;
        const adyp = dyp < 0 ? -dyp : dyp;
        if (adyp < Hc) {
          const cd2 = cx * cx + cz * cz;
          const soon = 1 - t / (T_PRED * 1.15);
          const level = 1 - adyp / Hc; // 1 = same depth, 0 = clear over / under

          // …pass over / under: the cheapest way out, and the prettiest from above. Vertical moves
          // are slow, so open the whole missing gap as soon as the crossing is foreseen.
          const Rc = 0.5 * S;
          if (cd2 < Rc * Rc) {
            const prox = (1 - Math.sqrt(cd2) / Rc) * 2.5;
            const early = t < 1.1 ? 1 : 1 - (t - 1.1) / (T_PRED - 0.9);
            const need = (Hc - adyp) * (prox < 1 ? prox : 1) * early;
            const upP = adyp > 0.1 ? (dyp > 0 ? 1 : -1) : up;
            a.pushY -= upP * need;
            b.pushY += upP * need;
          }

          // …and what is left of the conflict is solved in the plane: each koi looks at where the
          // other will be relative to its own nose (long ellipse: bodies need more room nose to
          // tail than flank to flank), steers to the far side and yields if the other is in front.
          const La = 0.5 * S;
          const Lb = 0.27 * S;
          const lv = Math.sqrt(level);
          // a's view
          let along = cx * a.hx + cz * a.hz;
          let lat = cz * a.hx - cx * a.hz;
          let e = (along * along) / (La * La) + (lat * lat) / (Lb * Lb);
          if (e < 1) {
            const q = (1 - Math.sqrt(e)) * soon * lv;
            let side = lat > 0 ? -1 : 1;
            if (lat < 0.07 * S && lat > -0.07 * S) {
              const cross = b.vz * a.hx - b.vx * a.hz; // b's sideways motion as seen by a
              side = cross > 0.12 ? -1 : cross < -0.12 ? 1 : 1; // pass behind it; head-on: keep right
            }
            const k = q * (along > 0 ? 1 : 0.5) * side;
            a.sepX += -a.hz * k;
            a.sepZ += a.hx * k;
            if (along > 0) a.brake += q * 0.9;
            else a.boost += q * 0.4;
            a.press += q;
          }
          // b's view (the offset is mirrored)
          along = -(cx * b.hx + cz * b.hz);
          lat = -(cz * b.hx - cx * b.hz);
          e = (along * along) / (La * La) + (lat * lat) / (Lb * Lb);
          if (e < 1) {
            const q = (1 - Math.sqrt(e)) * soon * lv;
            let side = lat > 0 ? -1 : 1;
            if (lat < 0.07 * S && lat > -0.07 * S) {
              const cross = a.vz * b.hx - a.vx * b.hz;
              side = cross > 0.12 ? -1 : cross < -0.12 ? 1 : 1;
            }
            const k = q * (along > 0 ? 1 : 0.5) * side;
            b.sepX += -b.hz * k;
            b.sepZ += b.hx * k;
            if (along > 0) b.brake += q * 0.9;
            else b.boost += q * 0.4;
            b.press += q;
          }
        }

        // (5) company: who is around at a similar depth (for mild alignment / cohesion)
        if (d < 2.6 && ady < 0.9 && a.state === 'swim' && b.state === 'swim') {
          const w = 1 - d / 2.6;
          a.aliX += b.hx * w;
          a.aliZ += b.hz * w;
          b.aliX += a.hx * w;
          b.aliZ += a.hz * w;
          a.cohX += dx * w;
          a.cohZ += dz * w;
          b.cohX -= dx * w;
          b.cohZ -= dz * w;
          a.nbr += w;
          b.nbr += w;
        }
      }
    }
  }

  // -------------------------------------------------------------------------------------------
  // body language shared by all states
  // -------------------------------------------------------------------------------------------
  function bodySpring(f, dt) {
    f.stretchV += (-STRETCH_K * (f.stretch - f.stretchT) - STRETCH_C * f.stretchV) * dt;
    f.stretch += f.stretchV * dt;
    if (f.stretch < 0.62) {
      f.stretch = 0.62;
      if (f.stretchV < 0) f.stretchV = 0;
    } else if (f.stretch > 1.32) {
      f.stretch = 1.32;
      if (f.stretchV > 0) f.stretchV = 0;
    }
  }

  // -------------------------------------------------------------------------------------------
  // state: falling from the sky
  // -------------------------------------------------------------------------------------------
  function stepFall(f, dt) {
    f.stateT += dt;
    if (f.fade < 1) f.fade = Math.min(1, f.fade + dt / FADE_IN);
    const vy0 = f.vy;
    const vy1 = vy0 - GRAVITY * dt;
    const yNew = f.y + (vy0 + vy1) * 0.5 * dt;
    if (yNew <= f.contactY) {
      // the exact moment the body meets the water lies inside this step
      const h = f.y - f.contactY;
      const tc = h > 0 ? clamp((vy0 + Math.sqrt(vy0 * vy0 + 2 * GRAVITY * h)) / GRAVITY, 0, dt) : 0;
      f.x += f.vx * tc;
      f.z += f.vz * tc;
      f.y = f.contactY;
      f.yaw = f.entryYaw;
      f.hx = Math.cos(f.yaw);
      f.hz = Math.sin(f.yaw);
      f.pitch = f.entryPitch;
      f.roll = f.entryRoll;
      f.swimPhase += f.tailRate * tc;
      enterWater(f, -(vy0 - GRAVITY * tc));
      stepSwimmer(f, dt - tc);
      return;
    }
    f.y = yNew;
    f.vy = vy1;
    f.x += f.vx * dt;
    f.z += f.vz * dt;

    // tumbling at first, then lining up for the entry
    const s = smoothstep(0.52, 0.1, f.tLand - clock);
    f.tumP += f.pitchRate * dt;
    f.tumR += f.rollRate * dt;
    f.pitch = lerp(f.tumP, f.entryPitch, s);
    f.roll = lerp(f.tumR, f.entryRoll, s);
    f.yaw = f.entryYaw + f.yawOff * (1 - s);

    // wriggling all the way down, stretched by the speed
    const w = f.stateT * 15 + f.id * 2.4;
    f.bend = 0.62 * Math.sin(w) * (1 - 0.45 * s);
    f.bendLag = 0.55 * Math.sin(w - 1.1) * (1 - 0.45 * s);
    f.tailAmp += (1.5 - f.tailAmp) * damp(8, dt);
    f.swimPhase += f.tailRate * dt;
    f.finSpread += (0.92 - f.finSpread) * damp(6, dt);
    f.stretchT = 1 + Math.min(0.2, -vy1 * 0.0135);
    f.wet = 1;
    f.speed = f.vh;
    bodySpring(f, dt);
  }

  // -------------------------------------------------------------------------------------------
  // state: leaping (the run-up under water is state 'rise', the flight is state 'leap')
  // -------------------------------------------------------------------------------------------
  function beginLeap(f) {
    f.state = 'rise';
    f.mode = LEAP;
    f.phase = 0;
    f.phaseT = 0;
    f.stateT = 0;
    f.leader = null;
    f.scareT = 0;
    const apex = Math.max(rng.range(0.95, 1.6) * (0.85 + 0.3 * f.bold), 0.62 * f.size + 0.35);
    f.leapVy = Math.sqrt(2 * GRAVITY * apex);
    f.leapPitch = rng.range(1.0, 1.2);
    f.leapVh = clamp(f.leapVy / Math.tan(f.leapPitch), 1.4, 2.5);
    const r = rng.float();
    f.leapStyle = r < 0.38 ? 0 : r < 0.74 ? 1 : 2; // arc with a curl · barrel roll · back flip
    f.leapSide = rng.sign();
    f.lastLeap = clock;
    debug.leaps++;
  }

  function takeOff(f) {
    const nose = 0.3 * f.size * Math.cos(f.pitch);
    events.emit('splash', {
      kind: 'exit',
      x: f.x + f.hx * nose,
      z: f.z + f.hz * nose,
      power: clamp((0.32 + 0.045 * f.leapV) * (0.72 + 0.28 * f.size), 0.4, 1.1),
      size: f.size,
      dirX: f.hx,
      dirZ: f.hz,
    });
    f.state = 'leap';
    f.solid = false;
    f.stateT = 0;
    f.airT = 0;
    f.wet = 1;
    f.vy = f.leapVy;
    f.vh = f.leapVh;
    f.vx = f.hx * f.vh;
    f.vz = f.hz * f.vh;
    // flight time until the body meets the water again (nose first, along its path)
    const vEnd = Math.sqrt(f.leapVy * f.leapVy + 2 * GRAVITY * Math.max(0, f.y));
    f.entryPitch = -Math.atan2(vEnd, f.vh);
    f.contactY = contactHeight(f.size, f.entryPitch);
    const h = f.y - f.contactY;
    f.airDur = Math.max(0.2, (f.vy + Math.sqrt(Math.max(0, f.vy * f.vy + 2 * GRAVITY * h))) / GRAVITY);
    const noseEnd = 0.4 * f.size * Math.cos(f.entryPitch);
    f.landX = f.x + f.vx * f.airDur + f.hx * noseEnd;
    f.landZ = f.z + f.vz * f.airDur + f.hz * noseEnd;
    f.tLand = clock + f.airDur;
    f.warned = false;
    f.flop = 0;
    f.entryYaw = f.yaw;
    f.yawRate = 0;
  }

  function stepLeapRun(f, dt) {
    f.stateT += dt;
    f.phaseT += dt;
    const hx = f.hx;
    const hz = f.hz;
    if (((tick + f.id) & 1) === 0) f.floorHere = floorAt(f.x, f.z);

    f.yawRate *= 1 - damp(8, dt);
    f.yaw += f.yawRate * dt;

    if (f.phase === 0) {
      // anticipation: gather, sink a touch, fins out
      f.speed += (0.3 - f.speed) * damp(5, dt);
      f.vy += (-0.5 - f.vy) * damp(7, dt);
      f.y = Math.max(f.floorHere + 0.3 * f.size, f.y + f.vy * dt);
      f.x += hx * f.speed * dt;
      f.z += hz * f.speed * dt;
      f.pitch += (-0.25 - f.pitch) * damp(7, dt);
      f.stretchT = 0.91;
      f.finSpread += (1 - f.finSpread) * damp(9, dt);
      f.tailAmp += (0.45 - f.tailAmp) * damp(6, dt);
      f.tailRate += (TAU * 1.1 - f.tailRate) * damp(6, dt);
      if (f.phaseT > 0.3) {
        f.phase = 1;
        f.phaseT = 0;
        f.leapV = Math.max(f.speed, 0.4);
      }
    } else {
      // launch: nose to the sky, sprint
      f.pitch += (f.leapPitch - f.pitch) * damp(12, dt);
      const V = f.leapVy / Math.sin(f.leapPitch);
      f.leapV += (V * 1.04 - f.leapV) * damp(8, dt);
      const cp = Math.cos(f.pitch);
      const sp = Math.sin(f.pitch);
      f.x += hx * cp * f.leapV * dt;
      f.z += hz * cp * f.leapV * dt;
      f.vy = sp * f.leapV;
      f.y = Math.max(f.floorHere + 0.25 * f.size, f.y + f.vy * dt);
      f.speed = cp * f.leapV;
      f.stretchT = 1.1;
      f.finSpread += (0.04 - f.finSpread) * damp(12, dt);
      f.tailAmp += (1.6 - f.tailAmp) * damp(12, dt);
      f.tailRate += (TAU * 4.6 - f.tailRate) * damp(12, dt);
      if (f.y >= -0.1 * f.size || f.phaseT > 1.3) takeOff(f);
    }
    f.swimPhase += f.tailRate * dt;
    f.bend += (0 - f.bend) * damp(8, dt);
    f.bendLag += (f.bend - f.bendLag) * damp(4, dt);
    f.roll += (0 - f.roll) * damp(6, dt);
    f.wet = Math.max(0, f.wet - 0.5 * dt);
    bodySpring(f, dt);
  }

  function stepLeapAir(f, dt) {
    f.stateT += dt;
    f.airT += dt;
    const vy0 = f.vy;
    const vy1 = vy0 - GRAVITY * dt;
    const yNew = f.y + (vy0 + vy1) * 0.5 * dt;
    if (vy1 < 0 && yNew <= f.contactY) {
      const h = f.y - f.contactY;
      const tc = h > 0 ? clamp((vy0 + Math.sqrt(vy0 * vy0 + 2 * GRAVITY * h)) / GRAVITY, 0, dt) : 0;
      f.x += f.vx * tc;
      f.z += f.vz * tc;
      f.y = f.contactY;
      f.swimPhase += f.tailRate * tc;
      // finish the figure exactly: nose down along the path, upright
      const vEnd = vy0 - GRAVITY * tc;
      f.pitch = Math.atan2(vEnd, f.vh);
      f.roll = 0;
      enterWater(f, -vEnd);
      stepSwimmer(f, dt - tc);
      return;
    }
    f.y = yNew;
    f.vy = vy1;
    f.x += f.vx * dt;
    f.z += f.vz * dt;

    const u = saturate(f.airT / f.airDur);
    const e = u * u * (3 - 2 * u);
    const arch = Math.sin(Math.PI * u);
    const path = Math.atan2(vy1, f.vh); // nose follows the arc
    if (f.leapStyle === 2) {
      f.pitch = path + TAU * e; // back flip: belly to the sky at the top
      f.roll = 0;
    } else if (f.leapStyle === 1) {
      f.pitch = path;
      f.roll = f.leapSide * TAU * e; // barrel roll
    } else {
      f.pitch = path;
      f.roll = f.leapSide * 0.6 * arch;
    }
    // curled like a comma at the top, wriggling throughout
    f.bend = f.leapSide * (f.leapStyle === 0 ? 0.76 : 0.4) * arch + 0.22 * Math.sin(f.airT * 21);
    f.bendLag += (f.bend - f.bendLag) * damp(9, dt);
    f.tailAmp += (1.35 - f.tailAmp) * damp(8, dt);
    f.tailRate += (TAU * 3.8 - f.tailRate) * damp(8, dt);
    f.swimPhase += f.tailRate * dt;
    f.finSpread += (0.25 + 0.7 * arch - f.finSpread) * damp(10, dt);
    f.stretchT = 1.04 + 0.05 * (1 - arch);
    f.wet = 1;
    f.speed = f.vh;
    bodySpring(f, dt);
  }

  // -------------------------------------------------------------------------------------------
  // surface kisses
  // -------------------------------------------------------------------------------------------
  function beginKiss(f) {
    f.state = 'rise';
    f.mode = KISS;
    f.phase = 0;
    f.phaseT = 0;
    f.stateT = 0;
    f.leader = null;
    const r = rng.float();
    f.kisses = r < 0.4 ? 1 : r < 0.8 ? 2 : 3;
    debug.kisses++;
  }

  function endKiss(f) {
    f.state = 'swim';
    f.mode = NONE;
    f.restUntil = clock + rng.range(12, 30);
    f.avoidY = Math.min(f.avoidY, -0.3); // sink back
    setGait(f, BEAT, rng.range(1.5, 3));
  }

  // -------------------------------------------------------------------------------------------
  // states: swim · dart · dive · rise (kiss) – everything that steers through the water
  // -------------------------------------------------------------------------------------------
  function stepSwimmer(f, dt) {
    if (dt <= 0) return;

    // a fright takes a moment to register
    if (f.scareT > 0) {
      f.scareT -= dt;
      if (f.scareT <= 0) {
        f.scareT = 0;
        if (canReact(f)) beginDart(f);
      }
    }

    const hx = f.hx;
    const hz = f.hz;
    const sp = f.speed;
    const darting = f.state === 'dart';
    const diving = f.state === 'dive';
    const kissing = f.state === 'rise';
    const cruising = f.state === 'swim';
    f.stateT += dt;
    f.nt += dt;
    if (f.alert > 0) f.alert = Math.max(0, f.alert - 0.24 * dt);
    const calm = 1 - damp(2.6, dt);
    f.fearX *= calm;
    f.fearZ *= calm;

    // ---- the floor under and ahead (sampled every other step) ---------------------------------
    let top = topOf(f);
    if (kissing) {
      f.surf = 1;
      top = -(0.21 * f.size + 0.02);
    } else if (f.surf > 0) {
      // just kissed: the ceiling eases back down rather than snapping
      f.surf = Math.max(0, f.surf - dt / 0.9);
      top = lerp(top, -(0.21 * f.size + 0.02), f.surf * f.surf * (3 - 2 * f.surf));
    }
    const clear = 0.3 * f.size + 0.06;
    if (((tick + f.id) & 1) === 0) {
      // look along the arc it is swimming, not straight ahead
      const la = Math.min(0.4 + 0.9 * sp, 1.5); // (never so long that a boulder fits between two samples)
      const tau = la / Math.max(sp, 0.3);
      const a1 = clamp(f.yawRate * tau * 0.25, -0.6, 0.6);
      const a2 = clamp(f.yawRate * tau * 0.5, -1.2, 1.2);
      const f0 = floorAt(f.x, f.z);
      const f1 = floorAt(f.x + (hx - hz * a1) * la * 0.5, f.z + (hz + hx * a1) * la * 0.5);
      const c2 = Math.cos(a2);
      const s2 = Math.sin(a2);
      const f2 = floorAt(f.x + (hx * c2 - hz * s2) * la, f.z + (hz * c2 + hx * s2) * la);
      f.floorHere = f0;
      f.floorAhead = Math.max(f0, f1, f2);
      f.floorSlope = f1 > f0 ? (f1 - f0) / (la * 0.5) : 0; // how fast the ground rises along my path
      f.floorRun = 0;
      // something too tall to swim over: find the lower side and go around
      const ceiling = topOf(f) - clear - 0.04;
      const tall = Math.max(f1, f2) - ceiling;
      if (tall > -0.25) {
        const c = 0.8;
        const s = 0.6;
        const l = floorAt(f.x + (hx * c + hz * s) * la, f.z + (hz * c - hx * s) * la);
        const r = floorAt(f.x + (hx * c - hz * s) * la, f.z + (hz * c + hx * s) * la);
        if (f.rockU < 0.05) f.rockSide = l < r - 0.02 ? -1 : r < l - 0.02 ? 1 : f.hand;
        f.rockU = saturate(tall / 0.35 + 0.72);
      } else {
        f.rockU *= 0.8;
      }
    }

    // ---- 1. intent: where do I want to go? -----------------------------------------------------
    let Dx;
    let Dz;
    let kp = KP;
    let maxRate = f.maxTurn;
    let resp = f.agility;
    let look = LOOK_SWIM;
    let followSpeed = -1;

    if (darting) {
      f.dartT += dt;
      const early = f.dartT < 0.3 ? 1 : 0.35; // the C-start: whip the head round, then go
      Dx = Math.cos(f.fleeYaw) * 2.4 + hx * 0.25;
      Dz = Math.sin(f.fleeYaw) * 2.4 + hz * 0.25;
      kp = 3 + 10 * early * (0.5 + 0.5 * f.dartP);
      maxRate = 2.6 + 8.5 * early * (0.4 + 0.6 * f.dartP);
      resp = 20;
      look = LOOK_DART;
    } else {
      // my own meandering: smooth curvature noise turned into a small heading offset
      const kappa = f.wanderAmp * fnoise1(f.nt * f.wanderFreq, f.ns) * (1 + 0.7 * f.alert) + f.turnBias * 0.1;
      const ang = (kappa * Math.max(sp, 0.28)) / KP;
      Dx = hx - hz * ang;
      Dz = hz + hx * ang;

      if (f.leaving) {
        Dx += f.exitX * 1.7;
        Dz += f.exitZ * 1.7;
      } else if (!diving) {
        // somewhere to be: a far-off spot it drifts toward, so koi travel the whole pond
        f.roamT -= dt;
        let rx = f.roamX - f.x;
        let rz = f.roamZ - f.z;
        let rl = Math.sqrt(rx * rx + rz * rz);
        if (rl < 1.1 || f.roamT <= 0 || Math.abs(f.roamX) > view.halfW - 0.7 || Math.abs(f.roamZ) > view.halfH - 0.7) {
          newRoam(f);
          rx = f.roamX - f.x;
          rz = f.roamZ - f.z;
          rl = Math.sqrt(rx * rx + rz * rz);
        }
        const wr = 0.13 / (rl + 0.3);
        Dx += rx * wr;
        Dz += rz * wr;

        if (cruising) {
          // company: follow a friend for a while…
          const L = f.leader;
          if (L !== null) {
            f.followT -= dt;
            if (f.followT <= 0 || L.gone || L.leaving || L.state !== 'swim') {
              f.leader = null;
            } else {
              const gap = 0.62 * (f.size + L.size) + 0.25;
              const tx = L.x - L.hx * gap - L.hz * f.hand * 0.45 - f.x; // a slot behind, off its flank
              const tz = L.z - L.hz * gap + L.hx * f.hand * 0.45 - f.z;
              const tl = Math.sqrt(tx * tx + tz * tz);
              if (tl > 5.5) {
                f.leader = null;
              } else {
                const k = (0.9 * saturate(tl / 0.8)) / (tl + 1e-4);
                Dx += tx * k + L.hx * 0.4;
                Dz += tz * k + L.hz * 0.4;
                const ahead = tx * hx + tz * hz;
                followSpeed = clamp(L.speed + clamp(ahead * 0.55, -0.3, 0.6), 0.12, f.cruise * 1.7);
              }
            }
          } else {
            f.socialT -= dt;
            if (f.socialT <= 0) {
              f.socialT = rng.range(5, 13) * (1.7 - f.social);
              if (rng.float() < f.social) findLeader(f);
            }
          }
          // …and, more loosely, go with whoever is around
          if (f.nbr > 0.05) {
            const inv = 1 / f.nbr;
            const s = f.social;
            Dx += f.aliX * inv * 0.26 * s;
            Dz += f.aliZ * inv * 0.26 * s;
            const cx = f.cohX * inv;
            const cz = f.cohZ * inv;
            const cl = Math.sqrt(cx * cx + cz * cz);
            if (cl > 1.25 && f.nbr < 1.5) {
              const k = (0.2 * s * saturate((cl - 1.25) / 0.8)) / cl;
              Dx += cx * k;
              Dz += cz * k;
            }
          }
          // curiosity: bold koi drift toward the pointer and circle it
          if (interest > 0.02 && f.bold > 0.55 && f.alert < 0.1) {
            const px = ctx.pointer.x - f.x;
            const pz = ctx.pointer.z - f.z;
            const pl = Math.sqrt(px * px + pz * pz);
            if (pl < 4.5 && pl > 0.05) {
              const w = (interest * (f.bold - 0.55) * 1.1 * (1 - pl / 4.5)) / pl;
              const orbit = pl < 1.3 ? f.hand * (1.3 - pl) * 1.4 : 0;
              const inward = pl < 0.7 ? -0.6 : 1;
              Dx += (px * inward - pz * orbit) * w;
              Dz += (pz * inward + px * orbit) * w;
            }
          }
        }
      }
      // unease: lean away from whatever disturbed the water
      Dx += f.fearX * 2.2;
      Dz += f.fearZ * 2.2;
    }

    // other koi
    Dx += f.sepX * W_SEP;
    Dz += f.sepZ * W_SEP;

    // a rock too tall to swim over
    if (f.rockU > 0.02) {
      const m = Math.sqrt(Dx * Dx + Dz * Dz);
      const k = f.rockU * 1.6 * (m > 1 ? m : 1) * f.rockSide;
      Dx = Dx * (1 - 0.6 * f.rockU) - hz * k;
      Dz = Dz * (1 - 0.6 * f.rockU) + hx * k;
    }

    // the pond edge overrules everything else
    let cap = 1e9;
    let wallU = 0;
    if (!f.leaving) {
      const inset = insetOf(f);
      wallSteer(f, view.halfW - inset, view.halfH - inset, look, hx, hz, sp);
      wallU = wallOut.u;
      const keep = 1 - 0.75 * wallU;
      Dx = Dx * keep + wallOut.x * W_WALL;
      Dz = Dz * keep + wallOut.z * W_WALL;
      kp *= 1 + 1.2 * wallU;
      cap = wallOut.cap;
    }
    f.wallU = wallU;
    if (darting) {
      const atWall = f.maxTurn * (1 + 0.8 * wallU);
      if (maxRate < atWall) maxRate = atWall;
    } else {
      const slowTurn = 0.75 + sp / (0.26 * f.size); // no pirouettes on the spot
      if (maxRate > slowTurn) maxRate = slowTurn;
      maxRate *= 1 + 0.8 * wallU;
    }

    // ---- 2. turn toward it: rate limited, eased --------------------------------------------------
    let err = 0;
    if (Dx * Dx + Dz * Dz > 1e-8) err = angleDelta(f.yaw, Math.atan2(Dz, Dx));
    const ae = err < 0 ? -err : err;
    if (ae > 2.3) {
      // nearly a U-turn: commit to one way round instead of dithering between the two
      if (f.uturn === 0) f.uturn = f.yawRate > 0.1 ? 1 : f.yawRate < -0.1 ? -1 : err > 0 ? 1 : -1;
      if (err * f.uturn < 0) err += f.uturn * TAU;
    } else if (ae < 1.6) {
      f.uturn = 0;
    }
    const rateT = clamp(err * kp, -maxRate, maxRate);
    f.yawRate += (rateT - f.yawRate) * damp(resp, dt);
    f.yaw += f.yawRate * dt;
    if (f.yaw > 3200 || f.yaw < -3200) f.yaw -= TAU * Math.round(f.yaw / TAU); // (keeps float precision; ~never)

    // ---- 3. speed: gait → thrust → drag ---------------------------------------------------------
    let target;
    let drag = DRAG;
    let ka = 1.3;
    let thrustResp = 5;
    if (darting) {
      const t = f.dartT;
      if (t > 0.05 && t < 0.36) {
        target = (1.15 + 3.2 * f.dartP) * (0.85 + 0.15 * f.size);
        ka = 6;
        thrustResp = 16;
      } else {
        target = 0;
        drag = 1.35;
      }
      if (t > f.dartDur) {
        f.state = 'swim';
        f.stateT = 0;
        setGait(f, BEAT, rng.range(1.5, 3));
        f.speedMod = 1.25;
      }
    } else if (diving) {
      target = f.cruise * 1.4; // kick away from the splash
    } else if (kissing) {
      target = f.phase === 0 ? 0.3 : 0.1;
      drag = 1.6;
    } else if (f.leaving) {
      target = f.cruise * 1.35;
    } else {
      f.gaitT -= dt;
      if (f.gaitT <= 0) nextGait(f);
      const g = f.gait;
      const mod = f.speedMod * (1 + 0.14 * vnoise1(f.nt * 0.09, f.ns + 7)) * (1 + 0.45 * f.alert);
      if (followSpeed >= 0) {
        target = followSpeed;
        if (g === HOVER || g === GLIDE) f.gaitT = Math.min(f.gaitT, 0.6);
      } else if (g === BEAT) {
        target = f.cruise * mod;
      } else if (g === GLIDE) {
        target = 0;
        drag = DRAG_GLIDE;
        if (sp < 0.4 * f.cruise) f.gaitT = 0; // coasted long enough
      } else if (g === BURST) {
        target = f.cruise * 2.15;
        ka = 1.8;
      } else {
        target = 0.07;
        drag = 1.7;
        if (f.press > 0.35 || f.fearX * f.fearX + f.fearZ * f.fearZ > 0.05) f.gaitT = 0; // in the way: move on
      }
    }

    // yielding to other koi
    f.brakeS += (saturate(f.brake) - f.brakeS) * damp(6, dt);
    target *= (1 - 0.7 * f.brakeS) * (1 + 0.25 * saturate(f.boost));
    drag += 2.2 * f.brakeS;
    let braking = f.brakeS;
    if (f.rockU > 0.3) {
      target *= 1 - 0.6 * f.rockU;
      drag += 2 * f.rockU;
    }

    const thrustT = drag * target + ka * Math.max(0, target - sp);
    f.thrust += (thrustT - f.thrust) * damp(thrustResp, dt);
    let v = (sp + f.thrust * dt) / (1 + drag * dt);
    if (v > cap) {
      // never run into the edge: the closer the wall, the slower the approach
      v += (cap - v) * damp(9, dt);
      braking = 1;
    }
    if (v > f.capN) {
      // …nor into the koi in front
      v += (f.capN - v) * damp(7, dt);
      braking = Math.max(braking, saturate((sp - f.capN) * 2.5));
      if (f.thrust > drag * f.capN) f.thrust += (drag * f.capN - f.thrust) * damp(8, dt); // stop paddling against it
    }
    if (sp - target > 0.25 && target > 0.01) braking = Math.max(braking, saturate((sp - target - 0.25) / 0.5));
    f.speed = v;
    const effort = f.thrust / (DRAG * f.cruise);

    // ---- 4. depth ----------------------------------------------------------------------------
    // (the floor sample can be a step old: add what the slope says it has risen since)
    f.floorRun += v * dt;
    const hardFloor = f.floorHere + f.floorSlope * f.floorRun + 0.22 * f.size;
    if (diving) {
      const e = Math.exp(-f.diveK * dt);
      f.y += (f.vy * (1 - e)) / f.diveK;
      f.vy *= e;
      const lowest = hardFloor < top ? hardFloor : top; // (over a rock that nearly breaks the surface: stay under water)
      if (f.y < lowest) {
        f.y = lowest;
        f.vy = 0;
      }
      // a trail of bubbles for the first half second
      if (f.bubbleN > 0) {
        f.bubbleT -= dt;
        if (f.bubbleT <= 0) {
          f.bubbleT += 0.075;
          f.bubbleN--;
          events.emit('bubbles', {
            x: f.x - hx * 0.25 * f.size,
            y: Math.min(-0.05, f.y + 0.3 * f.size),
            z: f.z - hz * 0.25 * f.size,
            count: f.bubbleN > 3 ? 3 : 2,
            spread: 0.12 * f.size,
          });
        }
      }
      const pitchT = clamp(Math.atan2(f.vy, Math.max(v, 0.55)), -1.45, 0.3);
      f.pitch += (pitchT - f.pitch) * damp(9, dt);
      if ((f.stateT > 0.7 && f.vy > -0.4 && f.pitch > -0.5 && f.y < top + 0.03) || f.stateT > 2.5) {
        f.state = 'swim';
        f.stateT = 0;
      }
    } else {
      let yT;
      const urge = Math.min(1, Math.abs(f.pushY) * 3);
      let vmax = 0.3 + 0.3 * v + 0.9 * urge;
      const bottom = Math.max(P.swimBottom, f.floorAhead + clear);
      if (kissing && f.phase < 2) {
        yT = top;
        vmax = 0.75;
      } else {
        // pass over / under others: the offset builds while the conflict lasts, then fades
        f.avoidY = clamp(f.avoidY + f.pushY * 4.5 * dt, -1.5, 1.5);
        f.avoidY *= 1 - damp(0.5, dt);
        const wish = f.leaving ? 0.9 : f.depthPref + f.depthRange * fnoise1(f.nt * 0.05, f.ns + 3);
        yT = lerp(topOf(f), P.swimBottom, saturate(wish)) + f.avoidY;
      }
      let hurry = urge;
      if (yT < bottom) {
        yT = bottom;
        if (f.y < bottom - 0.04) {
          // ground coming up: climb
          vmax = 1.4;
          hurry = 1;
        }
      }
      if (yT > top) yT = top;
      const vyT = clamp((yT - f.y) * (1.6 + 3 * hurry), -vmax, vmax);
      f.vy += (vyT - f.vy) * damp(3.4 + 5 * hurry, dt);
      f.y += f.vy * dt;
      if (f.y < hardFloor && hardFloor <= top) {
        f.y = hardFloor;
        if (f.vy < 0) f.vy = 0;
      }
      const ceilY = top + 0.06;
      if (f.y > ceilY) {
        f.y = ceilY;
        if (f.vy > 0) f.vy = 0;
      }

      let pitchT = clamp(Math.atan2(f.vy, Math.max(v, 0.4)) * 0.9, -0.5, 0.5);
      if (kissing) {
        if (f.phase === 0) {
          pitchT = lerp(0.12, 0.52, saturate(1 - (top - f.y) / 0.5));
          if ((f.y > top - 0.04 && f.pitch > 0.36) || f.stateT > 6) {
            f.phase = 1;
            f.phaseT = 0.3; // first kiss right away
          }
        } else if (f.phase === 1) {
          f.phaseT += dt;
          pitchT = 0.52 + 0.1 * Math.sin(f.phaseT * 15);
          if (f.phaseT >= 0.42) {
            f.phaseT = 0;
            const reach = 0.47 * f.size * Math.cos(f.pitch);
            const mx = f.x + hx * reach;
            const mz = f.z + hz * reach;
            events.emit('splash', { kind: 'blup', x: mx, z: mz, power: rng.range(0.45, 0.9) * (0.7 + 0.3 * f.size), size: f.size });
            events.emit('bubbles', { x: mx, y: -0.05, z: mz, count: rng.int(2, 4), spread: 0.05 });
            f.wet = Math.max(f.wet, 0.6);
            if (--f.kisses <= 0) f.phase = 2;
          }
        } else {
          f.phaseT += dt;
          pitchT = 0.2;
          if (f.phaseT > 0.25) endKiss(f);
        }
      }
      f.pitch += (pitchT - f.pitch) * damp(kissing ? 5 : 4, dt);
    }

    // ---- 5. move ------------------------------------------------------------------------------
    const px = f.x;
    const pz = f.z;
    f.x += (hx * v + f.nudgeX) * dt;
    f.z += (hz * v + f.nudgeZ) * dt;
    if (f.leaving) {
      if (Math.abs(f.x) > view.halfW + 2.3 + 0.7 * f.size || Math.abs(f.z) > view.halfH + 2.3 + 0.7 * f.size) {
        f.gone = true;
        anyGone = true;
      }
    } else {
      // last resort (should never engage): the body centre does not cross the visible edge
      const hw = view.halfW - HARD_INSET;
      const hh = view.halfH - HARD_INSET;
      if (f.x > hw) {
        const lim = px > hw ? px : hw;
        if (f.x > lim) {
          f.x = lim;
          debug.bumps++;
        }
      } else if (f.x < -hw) {
        const lim = px < -hw ? px : -hw;
        if (f.x < lim) {
          f.x = lim;
          debug.bumps++;
        }
      }
      if (f.z > hh) {
        const lim = pz > hh ? pz : hh;
        if (f.z > lim) {
          f.z = lim;
          debug.bumps++;
        }
      } else if (f.z < -hh) {
        const lim = pz < -hh ? pz : -hh;
        if (f.z < lim) {
          f.z = lim;
          debug.bumps++;
        }
      }
    }

    // covering ground quickly (a dart, a burst) or next to something tall: the floor sample
    // would be stale, so look again
    if (v * dt > 0.012 || f.rockU > 0.02) {
      const fl = floorAt(f.x, f.z);
      const lowest = fl + 0.22 * f.size;
      if (lowest > top && fl > f.floorHere && !f.leaving) {
        // last resort (should not engage): a rock that reaches the surface is a wall, not a ramp
        f.x = px;
        f.z = pz;
        f.speed = v * 0.6;
        debug.bumps++;
      } else {
        f.floorHere = fl;
        f.floorRun = 0;
        if (f.y < lowest && lowest <= top) {
          f.y = lowest;
          if (f.vy < 0) f.vy = 0;
        }
      }
    }

    // ---- 6. body language ---------------------------------------------------------------------
    f.bend = Math.tanh(f.yawRate / 1.9);
    f.bendLag += (f.bend - f.bendLag) * damp(3.2, dt);
    const rollT = f.bend * (0.2 + 0.22 * saturate(v / 1.5));
    f.roll += (rollT - f.roll) * damp(5, dt);

    const eff = effort < 0 ? 0 : effort;
    let ampT = 0.14 + 0.9 * Math.pow(eff < 2.3 ? eff : 2.3, 0.8);
    if (ampT > 1.6) ampT = 1.6;
    if (diving && f.stateT < 0.5) ampT = Math.max(ampT, 1.25);
    f.tailAmp += (ampT - f.tailAmp) * damp(ampT > f.tailAmp ? 7 : 3.2, dt);
    const beat = TAU * f.beatHz * (0.4 + 0.62 * (eff < 3.6 ? eff : 3.6));
    f.tailRate += (beat - f.tailRate) * damp(8, dt);
    f.swimPhase += f.tailRate * dt;

    const ab = f.bend < 0 ? -f.bend : f.bend;
    let finT = 0.2 + 0.6 * braking + 0.62 * saturate(1 - v / (0.5 * f.cruise)) + 0.42 * saturate((ab - 0.45) / 0.4);
    if (f.gait === GLIDE && cruising) finT += 0.12;
    finT -= 0.2 * saturate(eff - 1.3);
    if (kissing) finT = Math.max(finT, 0.75);
    f.finSpread += (saturate(finT) - f.finSpread) * damp(4.5, dt);

    f.stretchT = 1 + 0.05 * saturate((v - 1.4) / 2.5) - 0.03 * braking;
    bodySpring(f, dt);
    if (f.wet > 0 && f.y < -0.15) f.wet = Math.max(0, f.wet - 0.55 * dt);
  }

  function findLeader(f) {
    let best = null;
    let bestD = 3.4 * 3.4;
    for (let i = 0; i < fish.length; i++) {
      const o = fish[i];
      if (o === f || o.state !== 'swim' || o.leaving || o.leader === f || o.gait === HOVER) continue;
      if (o.leader !== null && o.leader.leader === f) continue;
      const dx = o.x - f.x;
      const dz = o.z - f.z;
      const d2 = dx * dx + dz * dz;
      if (d2 > bestD || Math.abs(o.y - f.y) > 1.1) continue;
      if (dx * f.hx + dz * f.hz < -0.3) continue; // not someone behind me
      bestD = d2;
      best = o;
    }
    if (best) {
      f.leader = best;
      f.followT = rng.range(6, 16);
    }
  }

  // -------------------------------------------------------------------------------------------
  // the director: drops, landing warnings, kisses, leaps, the pointer
  // -------------------------------------------------------------------------------------------
  function tryKiss() {
    let pick = null;
    let best = -1e9;
    for (let i = 0; i < fish.length; i++) {
      const f = fish[i];
      if (f.state !== 'swim' || f.leaving || f.alert > 0.15 || f.scareT > 0 || f.wallU > 0.3 || clock < f.restUntil) continue;
      if (f.press > 0.2 || f.gait === BURST || f.rockU > 0.1) continue;
      const score = f.y * 0.9 + (1 - f.depthPref) * 0.6 + rng.float() * 1.2;
      if (score > best) {
        best = score;
        pick = f;
      }
    }
    if (!pick) return false;
    beginKiss(pick);
    return true;
  }

  function tryLeap() {
    let pick = null;
    let best = -1e9;
    for (let i = 0; i < fish.length; i++) {
      const f = fish[i];
      if (f.state === 'leap' || (f.state === 'rise' && f.mode === LEAP)) return false; // one at a time
      if (f.state !== 'swim' || f.leaving || f.alert > 0.1 || f.scareT > 0 || f.press > 0.15 || f.rockU > 0.05) continue;
      if (f.y > -0.75 || clock - f.lastLeap < 25) continue;
      // room for the whole figure: run-up, flight, plunge and swim-out, all inside the pond
      const bx = view.halfW - 1.0;
      const bz = view.halfH - 1.0;
      const ex = f.x + f.hx * 4.1;
      const ez = f.z + f.hz * 4.1;
      if (ex > bx || ex < -bx || ez > bz || ez < -bz) continue;
      if (Math.abs(f.x) > bx || Math.abs(f.z) > bz) continue;
      // nobody where it will come down, and deep water to dive into
      if (crowding(f.x + f.hx * 2.6, f.z + f.hz * 2.6, fish, 1.3) > 1.2) continue;
      if (floorAt(f.x + f.hx * 2.4, f.z + f.hz * 2.4) > DEEP || floorAt(f.x + f.hx * 3.2, f.z + f.hz * 3.2) > DEEP) continue;
      // …and no lily pad or blossom where it leaves the water or comes back down
      if (coverAt(f.x + f.hx * 0.6, f.z + f.hz * 0.6) || coverAt(f.x + f.hx * 1.5, f.z + f.hz * 1.5)) continue;
      if (coverAt(f.x + f.hx * 2.4, f.z + f.hz * 2.4) || coverAt(f.x + f.hx * 3.2, f.z + f.hz * 3.2)) continue;
      const score = f.bold * 1.2 + rng.float();
      if (score > best) {
        best = score;
        pick = f;
      }
    }
    if (!pick) return false;
    beginLeap(pick);
    return true;
  }

  /** While the loading veil is up, the koi of the opening rain keep waiting (see rainHeld). */
  function holdRain(dt) {
    if (clock > 12) {
      rainHeld = false; // (nobody has said 'ready': let it rain anyway)
      return;
    }
    let held = false;
    for (let i = 0; i < pending.length; i++) {
      const p = pending[i];
      if (!p.pooled) continue;
      p.t += dt;
      p.land += dt;
      held = true;
    }
    if (held) pending.sort((a, b) => a.t - b.t); // (a koi that was asked for meanwhile may come first)
  }

  function director(dt) {
    // scheduled drops
    if (rainHeld) holdRain(dt);
    while (pending.length && pending[0].t <= clock) spawnDrop(pending.shift());

    // koi in the air: tell whoever is underneath shortly before they come down
    let airborne = false;
    for (let i = 0; i < fish.length; i++) {
      const f = fish[i];
      if (f.state === 'fall' || f.state === 'leap') {
        if (f.state === 'fall') airborne = true;
        if (!f.warned && f.tLand - clock < 0.4) warnLanding(f);
      }
    }

    // ambient life – once the rain is over
    if (pending.length || airborne) {
      if (nextKiss < clock + 2.5) nextKiss = clock + rng.range(2.5, 4.5);
      if (nextLeap < clock + 6) nextLeap = clock + rng.range(6, 10);
    } else {
      const n = fish.length;
      if (clock >= nextKiss) {
        if (n > 0 && tryKiss()) nextKiss = clock + rng.range(2.6, 5.6) * clamp(24 / n, 0.7, 2.5);
        else nextKiss = clock + 0.7;
      }
      if (clock >= nextLeap) {
        if (n > 0 && clock - lastScare > 3 && tryLeap()) nextLeap = clock + rng.range(10, 19) * clamp(16 / n, 1, 2);
        else nextLeap = clock + 0.8;
      }
    }

    // the pointer: interesting while it moves about calmly, boring when it rests, scary after a poke
    const p = ctx.pointer;
    let want = 0;
    if (p && p.inside && !p.down && clock - lastScare > 5) {
      const moved = Math.hypot(p.x - lastPX, p.z - lastPZ);
      pointerStill = moved > 0.004 ? Math.max(0, pointerStill - dt * 3) : pointerStill + dt;
      want = saturate(1.5 - pointerStill / 6);
    } else {
      pointerStill = 0;
    }
    if (p) {
      lastPX = p.x;
      lastPZ = p.z;
    }
    interest += (want - interest) * damp(want > interest ? 0.5 : 2, dt);
  }

  // -------------------------------------------------------------------------------------------
  // main step
  // -------------------------------------------------------------------------------------------
  function rescue(f) {
    // Should never happen. If a number ever goes bad, put the koi back as a calm swimmer.
    debug.rescues++;
    f.x = rng.range(-0.5, 0.5) * view.halfW;
    f.z = rng.range(-0.5, 0.5) * view.halfH;
    f.y = lerp(P.swimTop, P.swimBottom, 0.5);
    f.yaw = rng.range(-Math.PI, Math.PI);
    f.pitch = f.roll = f.bend = f.bendLag = f.vy = f.yawRate = f.stretchV = 0;
    f.fearX = f.fearZ = f.avoidY = f.brakeS = f.alert = 0;
    f.speed = f.cruise;
    f.thrust = DRAG * f.cruise;
    f.tailRate = TAU * f.beatHz;
    f.tailAmp = 1;
    f.finSpread = 0.3;
    f.stretch = f.stretchT = 1;
    f.wet = 0;
    f.fade = 1;
    if (!Number.isFinite(f.swimPhase)) f.swimPhase = 0;
    f.state = 'swim';
    f.mode = NONE;
    f.leader = null;
    f.scareT = 0;
  }

  function step(dt) {
    clock += dt;
    tick++;
    prepare();
    director(dt);
    neighbours();
    for (let i = 0; i < fish.length; i++) {
      const f = fish[i];
      const s = f.state;
      if (s === 'fall') stepFall(f, dt);
      else if (s === 'leap') stepLeapAir(f, dt);
      else if (s === 'rise' && f.mode === LEAP) stepLeapRun(f, dt);
      else stepSwimmer(f, dt);
      const sum = f.x + f.y + f.z + f.yaw + f.pitch + f.roll + f.speed + f.swimPhase + f.tailAmp + f.bend + f.bendLag + f.finSpread + f.stretch + f.wet;
      if (sum - sum !== 0) rescue(f);
    }
    if (anyGone) {
      anyGone = false;
      for (let i = fish.length - 1; i >= 0; i--) if (fish[i].gone) fish.splice(i, 1);
    }
  }

  function update(dt, time) {
    if (!(dt > 0)) return;
    if (params.specimen) {
      clock += dt;
      for (let i = 0; i < fish.length; i++) updateSpecimen(fish[i], dt, time);
      return;
    }
    if (dt > 0.25) dt = 0.25;
    const n = Math.ceil(dt / MAX_STEP - 1e-6);
    const h = dt / n;
    for (let i = 0; i < n; i++) step(h);
  }

  const offAdd = events.on('koi:add', (e) => add(e ? e.x : undefined, e ? e.z : undefined));
  const offTouch = events.on('touch', onTouch);
  const offResize = events.on('resize', onResize);
  const offReady = events.on('ready', () => (rainHeld = false));

  primeShape(); // (the koi themselves come with the first layout, see onResize)

  return {
    fish,
    /** Koi in the pond or on their way in (not counting koi that are leaving). */
    get count() {
      return params.specimen ? fish.length : population();
    },
    /** The same, but koi of the opening rain only count once they have landed (for the counter). */
    get arrived() {
      return params.specimen ? fish.length : arrived();
    },
    add,
    setCount,
    update,
    /** Counters for tests and tuning. */
    debug,
    dispose() {
      offAdd();
      offTouch();
      offResize();
      offReady();
      fish.length = 0;
      pending.length = 0;
    },
  };
}
