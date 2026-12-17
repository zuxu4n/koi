// Adaptive quality: keeps the pond smooth on whatever it is running on.
//
// The manager watches real frame pacing and walks a ladder of quality "rungs", cheapest loss
// first. From the high tier:
//
//   MSAA 4× → 2×  →  render scale 0.85  →  MSAA off (FXAA)  →  scale 0.72  →  0.6  →  tier low
//
// Multisampling goes before resolution: measured at 1080p it is a third of the GPU frame, 4× → 2×
// is all but invisible, and FXAA at full size looks better than 4× MSAA at 60 % of the size.
// Every rung saves a sixth to a quarter of the frame, so even a device far off the pace is where
// it needs to be after two or three steps. (With the tier pinned – ?quality=… or an explicit
// tier choice at run time – only the four render scales are used.)
//
// It steps DOWN when the page cannot hold ~52 fps for a couple of seconds, and back UP, one rung
// at a time, only after a long stretch of healthy frames. The rung a device has shown to be its
// best is remembered (localStorage 'koi-pond:quality') as soon as it is found, so the next visit
// starts there instead of stuttering down the ladder again; it is re-tested now and then in case
// things got better.
//
// Why it does not oscillate
//   • Hysteresis: down below 52 fps, "healthy" only above 56.5 fps; nothing happens in between.
//   • Every change is followed by a settle period (targets rebuild, shaders recompile) that is not
//     measured, and no two changes are ever closer than `minChangeMs` (3 s).
//   • A step up is a probe. If it cannot hold the frame rate it is reverted, and the waiting time
//     before the next attempt at that rung doubles (20 s → 40 s → 80 s …); after three failures
//     the rung below becomes the ceiling. Having to step down again soon after a successful
//     probe counts as a failure too, so a rung that is only just sustainable is given up as well.
//   • Where the browser exposes a GPU timer (EXT_disjoint_timer_query_webgl2), a step up is only
//     attempted when the measured GPU time says the richer rung should still fit the frame.
//
// What it deliberately ignores
//   • The first seconds (shader compilation, texture uploads).
//   • Any frame after a tab switch / long pause, and isolated hitches (the two slowest frames of
//     every one-second window are dropped).
//   • A page that is only given a frame a second: a browser throttling what nobody can see.
//   • A frame rate that is limited from outside (a 48 / 50 Hz display, battery saver at 30 fps,
//     a busy CPU). It is found by probing: if two steps down gain nothing, they are undone and
//     that rate becomes the reference. With a GPU timer, even pacing just under 52 fps on an
//     idle GPU is recognised as the display's refresh rate without touching the quality.
//     (A steady half or third of the display's rate is also what vertical sync makes of a GPU
//     that is only a little too slow, so there the second step goes straight to a rung light
//     enough to tell the two apart, and the rungs it skipped are re-tested right afterwards.)
//   • A lightest rung that is no faster than the one before it: that step is taken back.
//
// Wiring: the post module owns one manager – beginFrame() in its update(), endFrame() at the end
// of its render(). The manager runs its own requestAnimationFrame callback to read the frame
// timestamps (vsync-aligned, unlike a clock sampled somewhere inside the frame).
// State for the HUD is mirrored into ctx.quality:
//   auto      bool, writable: false / true switches the manager off / on
//   pinned    bool, writable: true = the tier is fixed and only the render scale adapts.
//             Set by ?quality=… and by any outside ctx.setQuality({ tier }); write false (or
//             ctx.setQuality({ pinned: false })) to hand the tier back to the manager.
//   level (0 = best), levels, autoState ('off' | 'warmup' | 'steady' | 'probing' | 'capped' |
//   'floor'), autoFps (measured frame rate), gpuMs (0 when the browser has no GPU timer)
// URL: ?auto=0 disables the manager (read by the post module).

import { TIERS } from './config.js';

export const RENDER_SCALES = [1, 0.85, 0.72, 0.6];
const TIER_ORDER = ['high', 'medium', 'low'];

export const GOVERNOR_DEFAULTS = {
  warmupMs: 4000, // nothing is measured this long after start
  windowMs: 1000, // length of one measurement window
  gapMs: 250, // a frame longer than this (and 4× the recent average) is a pause, not load
  pauseMs: 600, // a frame this long is a pause whatever the average: a throttled page gets one frame a second
  gapGraceMs: 1000, // …and what follows a pause is ignored for this long
  settleMs: 1200, // not measured after a quality change
  minChangeMs: 3000, // minimum time between two changes
  downFps: 52, // sustained below this → step down
  downWindows: 2, // consecutive bad windows required
  severeFps: 34, // below this the step is two rungs…
  direFps: 20, // …and below this, three
  upFps: 56.5, // at or above this a window counts as healthy
  upHoldMs: 20000, // healthy time required before a step up is tried
  upHoldMaxMs: 320000, // back-off limit
  maxUpFails: 3, // failed attempts at one rung before the rung below becomes the ceiling
  confirmWindows: 5, // windows a step up has to survive
  climbMemoryMs: 120000, // a step down this soon after a step up counts against that step up
  judgeWindows: 2, // windows used to measure what a step down achieved
  futileGain: 0.03, // a step down that gains less than this is "futile"
  futileSteps: 2, // this many futile steps in a row = limited from outside (one more if pacing is ragged)
  futileDepth: 0.84, // …but at a fraction of the display's rate only once the load is cut deep enough (see _depth)
  eagerHoldMs: 8000, // healthy time before re-testing a rung remembered from an earlier visit
  stuckMs: 10000, // a lowered rung that is still not healthy after this long is as good as it gets
  offBeat: 0.15, // a frame this far from the window's median is off-beat
  regularity: 0.15, // max share of off-beat frames for pacing to count as regular
  capMinFps: 44, // regular pacing between this and downFps is taken for the display's refresh rate
  upMargin: 1.12, // below the refresh rate: predicted frame rate must beat "healthy" by this factor
  gpuBudget: 0.8, // predicted GPU time must stay below this share of the frame to step up
};

const NONE = 0;
const DOWN = 1;
const UP = 2;
const WINDOW_FRAMES = 512;

/**
 * The decision logic, free of DOM / WebGL so it can be unit-tested with synthetic frame times.
 *
 *   count     number of rungs (0 = best quality)
 *   apply     (level, reason, from) => void     perform the change
 *   same      (a, b) => bool                    rungs a and b are effectively identical (skipped)
 *   cost      (level) => number                 relative GPU cost of a rung (predicts step-ups)
 *   gpuMs     () => number                      measured GPU ms per frame, 0 = unknown
 */
export class QualityGovernor {
  constructor({ count, level = 0, apply, same, cost, gpuMs, note, options } = {}) {
    this.o = { ...GOVERNOR_DEFAULTS, ...options };
    this.count = count;
    this.level = level;
    this.apply = apply || (() => {});
    // note(kind, level): what was learned about a rung – 'settled' (a step down to `level` did
    // what it should: the frame rate is fine there), 'held' (a step up to `level` proved
    // sustainable), 'failed' (a step up from `level` did not), 'veto' (a step up from `level`
    // was ruled out by the measurements), 'stuck' (`level` itself is only just holding up).
    this.note = note || (() => {});
    this.eagerHold = 0; // > 0: a shorter wait before stepping up (a remembered rung is re-tested)
    this.same = same || (() => false);
    this.cost = cost || (() => 1);
    this.gpuMs = gpuMs || (() => 0);
    this.enabled = true;

    this.t = 0; // own clock: sum of all frame times seen (ms)
    this.ema = 16.7; // smoothed frame time, for gap detection
    this.ignoreUntil = this.o.warmupMs;
    this.fps = 0; // frame rate of the last complete window
    this.refreshFps = 0; // best window seen ≈ display refresh rate
    this.capFps = 0; // frame rate known to be limited from outside (0 = none)
    this.badStreak = 0;
    this.regStreak = 0;
    this.goodMs = 0;
    this.prevMean = 0;
    this.lastChange = -1e12;
    this.changes = 0;
    this.lastReason = '';

    this.ceiling = 0; // best rung the manager may use
    this.failT = -1e12; // when a step up last failed
    this.failAt = -1; // the rung we keep falling back to…
    this.upFails = 0; // …how often…
    this.upHold = this.o.upHoldMs; // …and how long to wait before leaving it again
    this.climbFrom = -1; // the last step up
    this.climbTo = -1;
    this.climbAt = -1e12;

    this.futile = 0; // consecutive steps down that gained nothing
    this.leapt = false; // the step down being judged skipped rungs to reach a decisive one
    this.settledAt = -1; // the rung last noted as doing its job ('settled' or 'held')
    this.futileFrom = -1;
    this.futileSure = true;

    this.jKind = NONE; // the change currently being judged
    this.jFrom = 0;
    this.jBefore = 0;
    this.jN = 0;
    this.jSum = 0;
    this.jReg = 0;

    this.buf = new Float32Array(WINDOW_FRAMES);
    this.wN = 0;
    this.wSum = 0;
  }

  /** 'off' | 'warmup' | 'steady' | 'probing' | 'capped' | 'floor' */
  get state() {
    if (!this.enabled) return 'off';
    if (this.t < this.o.warmupMs) return 'warmup';
    if (this.jKind === UP) return 'probing';
    if (this.capFps) return 'capped';
    if (this.level === this.count - 1 && this.badStreak > 0) return 'floor';
    return 'steady';
  }

  _clearWindow() {
    this.wN = 0;
    this.wSum = 0;
  }

  /** Do not measure for `ms` from now (layout change, tab became visible, …). */
  hold(ms) {
    this.ignoreUntil = Math.max(this.ignoreUntil, this.t + ms);
    this._clearWindow();
    this.badStreak = 0;
    this.regStreak = 0;
  }

  /** Replace the ladder (the tier got pinned, an outside change, …). */
  setLadder(count, level) {
    this.count = count;
    this.level = Math.max(0, Math.min(count - 1, level));
    this.relearn();
    this.futile = 0;
    this.settledAt = -1;
    this.jKind = NONE;
    this.goodMs = 0;
    this.lastChange = this.t;
    this.hold(this.o.settleMs);
  }

  /**
   * Start from a rung remembered from an earlier visit. eager: re-test it soon rather than after
   * the usual wait; ceiling: it failed so often that it is not re-tested at all this time.
   */
  restore(level, { eager = false, ceiling = false } = {}) {
    this.level = Math.max(0, Math.min(this.count - 1, level | 0));
    this.eagerHold = eager && !ceiling ? this.o.eagerHoldMs : 0;
    this.ceiling = ceiling ? this.level : 0;
    this.lastChange = this.t; // the rung gets the same time to prove itself as one just stepped to
    this.settledAt = -1;
  }

  /** Forget what was learned about step-ups (the workload changed, e.g. the window was resized). */
  relearn() {
    this.eagerHold = 0;
    this.ceiling = 0;
    this.failAt = -1;
    this.upFails = 0;
    this.upHold = this.o.upHoldMs;
    this.climbTo = -1;
  }

  _nextDown(from) {
    for (let i = from + 1; i < this.count; i++) if (!this.same(from, i)) return i;
    return from;
  }

  _nextUp(from) {
    for (let i = from - 1; i >= this.ceiling; i--) if (!this.same(from, i)) return i;
    return from;
  }

  /** We went up from `base` and had to come back: wait longer next time, eventually give up. */
  _upFailed(base) {
    if (this.failAt !== base) {
      this.failAt = base;
      this.upFails = 0;
      // Failures in quick succession at neighbouring rungs are a load that comes and goes:
      // keep backing off instead of following it up and down.
      if (this.t - this.failT > this.o.climbMemoryMs * 2) this.upHold = this.o.upHoldMs;
    }
    this.failT = this.t;
    this.upFails++;
    this.upHold = Math.min(this.upHold * 2, this.o.upHoldMaxMs);
    if (this.upFails >= this.o.maxUpFails) this.ceiling = Math.max(this.ceiling, base);
    this.eagerHold = 0;
    this.note('failed', base);
  }

  _change(to, reason, kind) {
    const from = this.level;
    this.level = to;
    if (kind === DOWN) this.eagerHold = 0; // it got worse, not better: no hurry to try again
    this.lastChange = this.t;
    this.lastReason = reason;
    this.changes++;
    this.ignoreUntil = Math.max(this.ignoreUntil, this.t + this.o.settleMs);
    this._clearWindow();
    this.badStreak = 0;
    this.regStreak = 0;
    this.goodMs = 0;
    this.jKind = kind;
    this.jFrom = from;
    this.jN = 0;
    this.jSum = 0;
    this.jReg = 0;
    this.apply(to, reason, from);
  }

  /**
   * How far the load has to be cut (as a share of what it was) before "a lighter rung gains
   * nothing" proves that the frame rate is limited from outside.
   *
   * At a display's own rate (48, 50 Hz) any step shows at once: 1. But a steady 30 or 20 fps is
   * also what vertical sync makes of a GPU that needs a little more than one or two refresh
   * intervals per frame, and there a lighter rung shows nothing at all until the whole frame fits
   * the next shorter slot: n intervals → n - 1 takes a cut to (n - 1) / n in the worst case, and a
   * little more for what a step does not shrink.
   */
  _depth(fps) {
    const o = this.o;
    let n = 2; // no faster window ever seen: a 60 Hz display at half rate is the likeliest case
    if (this.refreshFps > fps * 1.4) n = Math.max(2, Math.round(this.refreshFps / fps));
    else if (fps >= o.capMinFps) return 1;
    return ((n - 1) / n) * o.futileDepth;
  }

  /** Feed one presented frame. `dt`: milliseconds since the previous one. */
  tick(dt) {
    if (!(dt > 0.5)) return; // not a new frame
    this.t += dt;
    if (!this.enabled) return;
    const o = this.o;
    // A long frame among short ones is a pause. So is every frame of a page that is drawn once a
    // second: that is a browser throttling a page nobody can see (a covered window, a pane that
    // is tucked away) although it still counts as visible - nothing a lighter picture could
    // mend, and nothing to judge this device by.
    const gap = dt > o.pauseMs || dt > Math.max(o.gapMs, this.ema * 4);
    if (dt < o.pauseMs) this.ema += (dt - this.ema) * 0.1;
    if (gap) {
      this.hold(o.gapGraceMs);
      return;
    }
    if (this.t < this.ignoreUntil) return;
    this.buf[this.wN++] = dt;
    this.wSum += dt;
    if (this.wSum >= o.windowMs || this.wN === WINDOW_FRAMES) this._evaluate();
  }

  _evaluate() {
    const o = this.o;
    const n = this.wN;
    const span = this.wSum;
    const sorted = this.buf.subarray(0, n).sort();
    // Trimmed mean: an isolated hitch (GC, a shader compiling) says nothing about sustained load.
    const keep = n >= 20 ? n - 2 : n >= 8 ? n - 1 : n;
    let sum = 0;
    for (let i = 0; i < keep; i++) sum += sorted[i];
    const meanMs = sum / keep;
    // Pacing: frames that all take the same time point at a limit outside our control (the
    // display, a throttled page); load on the GPU shows up as a mix of 1-, 2-, 3-vblank frames.
    const median = sorted[keep >> 1];
    let off = 0;
    for (let i = 0; i < n; i++) if (Math.abs(sorted[i] - median) > median * o.offBeat) off++;
    const regular = n >= 8 && off <= n * o.regularity;
    const fps = 1000 / meanMs;
    this._clearWindow();
    this.fps = fps;
    if (n >= 20 && fps > this.refreshFps) this.refreshFps = fps;
    if (this.capFps && fps > this.capFps * 1.15) this.capFps = 0; // the limit is gone

    const target = this.capFps ? Math.min(o.downFps, this.capFps * 0.88) : o.downFps;
    const healthy = this.capFps ? Math.min(o.upFps, this.capFps * 0.95) : o.upFps;
    const bad = fps < target;
    this.badStreak = bad ? this.badStreak + 1 : 0;
    this.regStreak = regular ? this.regStreak + 1 : 0;
    this.goodMs = fps >= healthy ? this.goodMs + span : 0;
    if (!bad && this.jKind !== DOWN) this.futile = 0;
    const since = this.t - this.lastChange;
    const before = this.prevMean > 0 ? (meanMs + this.prevMean) * 0.5 : meanMs;
    this.prevMean = meanMs;
    const g = this.gpuMs();

    // --- 1. what did the last change do? -------------------------------------------------------
    if (this.jKind === DOWN) {
      this.jN++;
      this.jSum += meanMs;
      if (regular) this.jReg++;
      if (this.jN >= o.judgeWindows) {
        const after = this.jSum / this.jN;
        const gpuBound = g > 0 && g > after * 0.6; // the GPU timer says the GPU really is the limit
        const gpuIdle = g > 0 && g < after * 0.3;
        if (1 - after / this.jBefore < o.futileGain && !gpuBound) {
          if (this.futile === 0) {
            this.futileFrom = this.jFrom;
            this.futileSure = true;
          }
          this.futile++;
          if (this.jReg < this.jN && !gpuIdle) this.futileSure = false; // ragged pacing: ask for more proof
        } else {
          this.futile = 0;
          // A leap past several rungs (see step 2) may have gone further than needed: the rungs
          // it skipped are tried again soon, not after the usual long wait.
          if (this.leapt) this.eagerHold = o.eagerHoldMs;
        }
        this.leapt = false;
        this.jKind = NONE;
        if (!bad && this.futile === 0) {
          this.settledAt = this.level;
          this.note('settled', this.level);
        }
        if (bad && this.futile > 0) {
          // "It gains nothing" only counts once the load has been cut deep enough to have shown
          // (see _depth) - or a GPU timer shows the GPU idling anyway. On the lightest rung there
          // is nothing left to try: one step that gained nothing is then reason enough to take
          // it back, rather than sit on the plainest picture for no better a frame rate.
          const floor = this._nextDown(this.level) === this.level;
          const deep = gpuIdle || floor || this.cost(this.level) <= this._depth(1000 / after) * this.cost(this.futileFrom);
          const need = floor ? 1 : this.futileSure ? o.futileSteps : o.futileSteps + 1;
          if (deep && this.futile >= need) {
            // Lowering the quality does nothing: the frame rate is limited by something else.
            // Undo the pointless steps and take this rate as the reference from now on.
            const to = this.futileFrom;
            this.futile = 0;
            this.capFps = 1000 / after;
            this._change(to, 'capped', NONE);
            return;
          }
        }
      }
    } else if (this.jKind === UP) {
      this.jN++;
      if (this.badStreak >= o.downWindows && since >= o.minChangeMs) {
        const to = this.jFrom; // the probe failed
        this._upFailed(to);
        this._change(to, 'revert', NONE);
        return;
      }
      if (this.jN >= o.confirmWindows && !bad) {
        this.jKind = NONE; // the probe held
        this.settledAt = this.level;
        this.note('held', this.level);
      }
    }

    // A lowered rung that has carried the pond for a while is worth remembering too, even when
    // the seconds right after the step - the ones it was judged by - were still rough (the
    // opening rain of koi is the heaviest moment there is).
    if (this.level > 0 && this.jKind === NONE && !bad && !this.capFps && since >= o.stuckMs && this.settledAt !== this.level) {
      this.settledAt = this.level;
      this.note('settled', this.level);
    }

    // --- 2. step down --------------------------------------------------------------------------
    if (this.badStreak >= o.downWindows && since >= o.minChangeMs) {
      const justStepped = this.lastReason === 'down' && since < 15000;
      if (!this.capFps && !justStepped && this.regStreak >= o.downWindows && fps >= o.capMinFps && g > 0 && g < meanMs * 0.3) {
        // Dead-regular pacing a little under 60 fps while the GPU timer shows an idle GPU: that
        // is a 48 / 50 Hz display, not load. (Without a timer the same conclusion is reached by
        // probing – see the "futile" steps above.)
        this.capFps = fps;
        this.badStreak = 0;
        this.lastReason = 'display';
        return;
      }
      this.capFps = 0; // whatever limited the frame rate before, this is slower
      let to = this._nextDown(this.level);
      if (fps < o.severeFps) to = this._nextDown(to);
      if (fps < o.direFps) to = this._nextDown(to);
      let leap = false;
      if (this.futile > 0) {
        // The last step showed nothing. If nothing short of a much lighter rung can show
        // anything (see _depth), go straight there instead of fading the picture rung by rung.
        const limit = this._depth(fps) * this.cost(this.futileFrom);
        while (this.cost(to) > limit && this._nextDown(to) !== to) {
          to = this._nextDown(to);
          leap = true;
        }
      }
      if (to !== this.level) {
        if (this.climbTo === this.level && this.t - this.climbAt < o.climbMemoryMs) this._upFailed(this.climbFrom);
        this.jBefore = before;
        this._change(to, 'down', DOWN);
        this.leapt = leap;
      } else if (this.level > 0 && since >= o.stuckMs) {
        this.note('stuck', this.level); // the lightest rung, and still struggling
      }
      return;
    }

    // --- 3. step up ----------------------------------------------------------------------------
    const hold = this.level === this.failAt ? this.upHold : this.eagerHold || o.upHoldMs;
    if (this.level > this.ceiling && this.jKind === NONE && this.goodMs >= hold && since >= hold) {
      let to = this._nextUp(this.level);
      if (to === this.level) return;
      const here = Math.max(1e-6, this.cost(this.level));
      const ratio = Math.max(1, this.cost(to) / here);
      const budget = (o.gpuBudget * 1000) / Math.max(healthy, Math.min(this.refreshFps, 75));
      // Below the refresh rate the GPU is already the limit: only go up if the richer rung is
      // predicted to stay healthy with a margin (the prediction is rough, and a rung that is only
      // just sustainable is not worth the back-and-forth). At the refresh rate the head-room is
      // invisible → probe, unless the GPU timer says there is none.
      let ok = fps >= this.refreshFps * 0.95 || fps / ratio >= healthy * o.upMargin;
      if (ok && g > 0) {
        if (g * ratio > budget) {
          ok = false;
        } else if (this.failAt !== this.level) {
          // The timer knows the head-room: skip rungs it says are comfortably affordable, so the
          // picture recovers quickly once a passing load is gone.
          for (let next = this._nextUp(to); next !== to; next = this._nextUp(to)) {
            if ((g * this.cost(next)) / here > budget * 0.6) break;
            to = next;
          }
        }
      }
      if (ok) {
        this.climbFrom = this.level;
        this.climbTo = to;
        this.climbAt = this.t;
        this._change(to, 'up', UP);
      } else {
        this.goodMs = hold * 0.5; // look again in a while
        this.note('veto', this.level);
      }
    } else if (this.level > 0 && this.jKind === NONE && this.goodMs === 0 && since >= o.stuckMs) {
      this.note('stuck', this.level); // lowered a while ago and still not comfortable: no better rung in sight
    }
  }
}

// ---------------------------------------------------------------------------------------------
// GPU frame timer (optional; Chromium / Firefox desktop)
// ---------------------------------------------------------------------------------------------

/** Measures the GPU time between begin() and end() with a small ring of timer queries. */
export function createGpuTimer(gl) {
  const acquire = () => {
    try {
      return gl.getExtension('EXT_disjoint_timer_query_webgl2');
    } catch {
      return null;
    }
  };
  let ext = acquire();
  const SIZE = 4;
  const queries = [];
  const pending = []; // FIFO of query indices awaiting their result
  let active = -1;
  let cursor = 0;
  // A lost context takes its query objects (and the extension object) with it.
  const canvas = gl.canvas && gl.canvas.addEventListener ? gl.canvas : null;
  const onLost = () => {
    ext = null;
    queries.length = 0;
    pending.length = 0;
    active = -1;
    timer.reset();
  };
  const onRestored = () => {
    ext = acquire();
  };
  if (canvas) {
    canvas.addEventListener('webglcontextlost', onLost);
    canvas.addEventListener('webglcontextrestored', onRestored);
  }
  const timer = {
    available: !!ext,
    ms: 0, // smoothed GPU time of the measured span, 0 = unknown
    last: 0,
    samples: 0,
    begin() {
      if (!ext || active >= 0 || pending.length >= SIZE) return;
      if (gl.isContextLost() || gl.getQuery(ext.TIME_ELAPSED_EXT, gl.CURRENT_QUERY)) return; // someone else is timing
      if (!queries[cursor]) queries[cursor] = gl.createQuery();
      gl.beginQuery(ext.TIME_ELAPSED_EXT, queries[cursor]);
      active = cursor;
      cursor = (cursor + 1) % SIZE;
    },
    end() {
      if (active < 0 || !ext) return;
      gl.endQuery(ext.TIME_ELAPSED_EXT);
      pending.push(active);
      active = -1;
    },
    /** Collect finished queries (call once per frame, outside begin/end). */
    poll() {
      if (!ext || !pending.length || gl.isContextLost()) return;
      const disjoint = gl.getParameter(ext.GPU_DISJOINT_EXT);
      while (pending.length) {
        const query = queries[pending[0]];
        if (!gl.getQueryParameter(query, gl.QUERY_RESULT_AVAILABLE)) break;
        const ms = gl.getQueryParameter(query, gl.QUERY_RESULT) / 1e6;
        pending.shift();
        if (disjoint || !(ms > 0) || ms > 1000) continue;
        timer.last = ms;
        timer.ms = timer.samples === 0 ? ms : timer.ms + (ms - timer.ms) * 0.08;
        timer.samples++;
      }
    },
    reset() {
      timer.ms = 0;
      timer.samples = 0;
    },
    dispose() {
      if (canvas) {
        canvas.removeEventListener('webglcontextlost', onLost);
        canvas.removeEventListener('webglcontextrestored', onRestored);
      }
      if (active >= 0 && ext) {
        try {
          gl.endQuery(ext.TIME_ELAPSED_EXT);
        } catch {}
      }
      active = -1;
      for (const query of queries) if (query) gl.deleteQuery(query);
      queries.length = 0;
      pending.length = 0;
    },
  };
  return timer;
}

// ---------------------------------------------------------------------------------------------
// Binding to the pond
// ---------------------------------------------------------------------------------------------

// [render scale, MSAA samples], by the samples the top rung starts with.
const STEPS = {
  4: [[1, 4], [1, 2], [0.85, 2], [0.85, 0], [0.72, 0], [0.6, 0]],
  2: [[1, 2], [1, 0], [0.85, 0], [0.72, 0], [0.6, 0]],
  0: [[1, 0], [0.85, 0], [0.72, 0], [0.6, 0]],
};

/**
 * The ladder for a base tier. `msaa`: the samples its top rung uses (the tier's own, or what
 * the visitor chose). Pinned: the tier and its anti-aliasing are fixed, only the scale adapts.
 * The last rung is the lightest tier: smaller simulation, caustic and shadow maps, no bloom and
 * (on high-density screens) its lower pixel-ratio cap.
 */
export function buildRungs(tier, bloom, pinned, msaa) {
  if (pinned) return RENDER_SCALES.map((renderScale) => ({ tier, renderScale, bloom, msaa }));
  const rungs = STEPS[msaa >= 4 ? 4 : msaa >= 2 ? 2 : 0].map(([renderScale, samples]) => ({ tier, renderScale, bloom, msaa: samples }));
  const floor = RENDER_SCALES[RENDER_SCALES.length - 1];
  const lightest = TIER_ORDER[TIER_ORDER.length - 1];
  if (tier !== lightest || bloom) rungs.push({ tier: TIER_ORDER.includes(tier) ? lightest : tier, renderScale: floor, bloom: false, msaa: 0 });
  return rungs;
}

const STORE_KEY = 'koi-pond:quality';
const STORE_MAX_AGE = 30 * 864e5; // a remembered rung is forgotten after a month…
const STORE_TRUST_AGE = 3 * 864e5; // …and one that failed three visits running is not re-tested for three days

/**
 * createQualityManager(ctx, { enabled, options }) →
 *   { governor, timer, rungs, enabled, pinned, setEnabled(on), setPinned(on), beginFrame(),
 *     endFrame(), debug: { frameTime }, dispose() }
 *
 * debug.frameTime: optional (realDtMs, level) => ms. When set, the returned value replaces the
 * measured frame time – a test hook to simulate a slow (or fast) device.
 */
export function createQualityManager(ctx, { enabled = true, options } = {}) {
  const q = ctx.quality;
  const gl = ctx.renderer.getContext();
  const timer = createGpuTimer(gl);
  let pinned = typeof ctx.params.quality === 'string' && Object.prototype.hasOwnProperty.call(TIERS, ctx.params.quality);
  // A GPU that cannot multisample the half-float scene has no MSAA rungs to walk.
  const msaaOf = (n) => (n > 0 && ctx.msaaSupported && !ctx.msaaSupported(n) ? 0 : n);
  let msaaChoice = -1; // ≥ 0: anti-aliasing chosen from outside (ctx.setQuality({ msaa })) caps the ladder's
  const topMsaa = () => {
    if (pinned) return q.msaa || 0;
    const own = msaaOf((TIERS[q.tier] || q).msaa) || 0;
    return msaaChoice >= 0 ? Math.min(own, msaaChoice) : own;
  };
  let rungs = buildRungs(q.tier, !!q.bloom, pinned, topMsaa());
  let applying = false;

  /** Drawing-buffer pixels a rung would produce (mirrors the layout maths in pond.js). */
  function pixelsOf(rung) {
    const v = ctx.view;
    const src = rung.tier === q.tier ? q : TIERS[rung.tier];
    const area = Math.max(1, (v.cssW || 1) * (v.cssH || 1));
    let pr = Math.min(window.devicePixelRatio || 1, src.maxPixelRatio) * rung.renderScale;
    if (area * pr * pr > src.maxPixels) pr = Math.sqrt(src.maxPixels / area);
    return area * pr * pr;
  }
  // Relative GPU cost of a rung, fitted to measurements of all seven rungs (a desktop GPU at
  // 1080p with 30 koi; the fit is within 5 % of each). A good part of a frame does not depend on
  // the size of the drawing buffer at all - the simulation, the caustic and shadow maps, the
  // geometry: as much as 1.25 million pixels' worth - and only the rest is proportional to the
  // pixels. Multisampling multiplies the lot by 1.5 (4×) or 1.22 (2× on the high tier, where
  // the caustic map is then no longer multisampled; 1.3 on the lighter tiers, where it still
  // is - see water/caustics.js); the smaller maps of the lower tiers take a tenth / a quarter
  // off; bloom is about 5 %. (A plain pixel count overstates what a step up costs by a fifth,
  // which made the governor refuse steps the machine could afford.)
  const FIXED_COST = 1.25e6;
  const TIER_COST = { high: 1, medium: 0.9, low: 0.75 };
  const MSAA_COST = (n, tier) => (n >= 4 ? 1.5 : n >= 2 ? (tier === 'high' ? 1.22 : 1.3) : 1);
  const costOf = (i) => {
    const r = rungs[Math.max(0, Math.min(rungs.length - 1, i | 0))];
    return (FIXED_COST + pixelsOf(r)) * (TIER_COST[r.tier] || 1) * MSAA_COST(msaaOf(r.msaa), r.tier) * (r.bloom ? 1.05 : 1);
  };
  const sameRung = (a, b) => {
    const A = rungs[a];
    const B = rungs[b];
    if (A.tier !== B.tier || A.bloom !== B.bloom || msaaOf(A.msaa) !== msaaOf(B.msaa)) return false;
    const pa = pixelsOf(A);
    return Math.abs(pa - pixelsOf(B)) < pa * 0.03;
  };

  function apply(level) {
    const rung = rungs[level];
    const patch = { renderScale: rung.renderScale, bloom: rung.bloom, msaa: rung.msaa };
    if (rung.tier !== q.tier) patch.tier = rung.tier;
    timer.reset(); // the GPU cost is about to change
    applying = true;
    try {
      ctx.setQuality(patch);
    } finally {
      applying = false;
    }
  }

  // --- memory: the rung this device has shown to be its best ----------------------------------
  // Kept per ladder and screen workload. Written when the governor comes to rest on a lowered
  // rung and whenever something is learned about the rungs above it (a step up that failed, or
  // one the GPU timer ruled out); cleared again as soon as a better rung holds. The record's date
  // is the date of the last thing learned: a visit that merely finds the remembered rung doing
  // its job leaves the record alone, so "failed three visits running" does run out (see
  // STORE_TRUST_AGE) instead of being renewed by every visit.
  const ladderId = () => rungs.map((r) => `${r.tier[0]}${r.renderScale}x${r.msaa}${r.bloom ? 'b' : ''}`).join(' ');
  const workloadOf = (view) => {
    const dpr = Math.min(window.devicePixelRatio || 1, 4);
    return (view.cssW || 0) * (view.cssH || 0) * dpr * dpr;
  };
  const canRemember = () => governor.enabled && !pinned && msaaChoice < 0 && !manager.debug.frameTime;
  let memoFails = 0; // visits in a row that could not do better than the remembered rung
  let memoCounted = false; // …this visit already counted
  const saved = { ladder: '', level: -1, fails: -1, at: -1e12 }; // what is on record (`at`: when this visit wrote it)
  function recall() {
    try {
      const rec = JSON.parse(window.localStorage.getItem(STORE_KEY) || 'null');
      if (!rec || rec.ladder !== ladderId()) return null;
      const level = rec.level | 0;
      const age = Date.now() - rec.at;
      const area = workloadOf(ctx.view);
      if (!(level > 0 && level < rungs.length) || !(age >= 0 && age < STORE_MAX_AGE)) return null;
      if (!(rec.area > 0) || Math.abs(area - rec.area) > rec.area * 0.2) return null; // another screen / window size
      return { level, fails: Math.max(0, rec.fails | 0), age };
    } catch {
      return null; // no storage (private mode, sandboxed frame) or a damaged record
    }
  }
  function remember(level, fails) {
    const now = performance.now();
    const ladder = ladderId();
    if (level === saved.level && fails === saved.fails && ladder === saved.ladder && now - saved.at < 60000) return; // nothing new
    saved.ladder = ladder;
    saved.level = level;
    saved.fails = fails;
    saved.at = now;
    try {
      if (level <= 0) window.localStorage.removeItem(STORE_KEY);
      else window.localStorage.setItem(STORE_KEY, JSON.stringify({ ladder, level, fails, area: Math.round(workloadOf(ctx.view)), at: Date.now() }));
    } catch {}
  }
  function note(kind, level) {
    if (!canRemember()) return;
    if (kind === 'settled') {
      // Where the governor came to rest. Written down at once, so that even a short visit spares
      // the next one the walk down; nothing is known yet about the rungs above (that takes the
      // step-up attempts noted below), so the next visit will re-test them early.
      // A rung that is on record as it stands - the one this visit started from, doing its job
      // once more - is not written again: that is no news about the rungs above, and a fresh
      // date would put their re-test off for another three days, visit after visit.
      if (level === saved.level && memoFails === saved.fails && ladderId() === saved.ladder) return;
      remember(level, memoFails);
    } else if (kind === 'held') {
      memoFails = 0;
      memoCounted = false;
      remember(level, 0);
    } else {
      if (!memoCounted) memoFails++;
      memoCounted = true;
      remember(level, memoFails);
    }
  }

  const governor = new QualityGovernor({
    count: rungs.length,
    level: 0,
    apply,
    same: sameRung,
    cost: costOf,
    gpuMs: () => (timer.samples >= 30 ? timer.ms : 0),
    note,
    options,
  });
  governor.enabled = enabled;

  function setEnabled(on) {
    governor.enabled = !!on;
    if (on) governor.hold(governor.o.gapGraceMs);
    publish();
  }

  function setPinned(on) {
    if (pinned === !!on) return;
    pinned = !!on;
    rebase(rungs[0].bloom);
  }

  /** The HUD drives the manager by writing ctx.quality.auto / ctx.quality.pinned. */
  function syncSwitch() {
    if (typeof q.auto === 'boolean' && q.auto !== governor.enabled) setEnabled(q.auto);
    if (typeof q.pinned === 'boolean' && q.pinned !== pinned) setPinned(q.pinned);
  }

  function publish() {
    q.auto = governor.enabled;
    q.pinned = pinned;
    q.level = governor.level;
    q.levels = rungs.length;
    q.autoState = governor.state;
    q.autoFps = governor.fps;
    q.gpuMs = timer.ms;
  }

  /** Rebuild the ladder around the current settings and continue from the nearest rung. */
  function rebase(baseBloom) {
    rungs = buildRungs(q.tier, baseBloom, pinned, topMsaa());
    let level = 0;
    let best = Infinity;
    for (let i = 0; i < rungs.length; i++) {
      if (rungs[i].tier !== q.tier || rungs[i].bloom !== !!q.bloom) continue;
      const d = Math.abs(rungs[i].renderScale - q.renderScale) + (msaaOf(rungs[i].msaa) === (q.msaa || 0) ? 0 : 0.05);
      if (d < best) {
        best = d;
        level = i;
      }
    }
    governor.setLadder(rungs.length, level);
    timer.reset();
    publish();
  }

  /** Someone else changed the quality (HUD, console): take it as the new baseline. */
  function adopt() {
    if (typeof q.auto === 'boolean' && q.auto !== governor.enabled) setEnabled(q.auto);
    const current = rungs[governor.level];
    if (typeof q.pinned === 'boolean' && q.pinned !== pinned) pinned = q.pinned; // said explicitly
    else if (q.tier !== current.tier) pinned = true; // an explicit tier choice pins the tier
    if (q.tier !== current.tier) msaaChoice = -1; // a new tier brings its own anti-aliasing…
    else if ((q.msaa || 0) !== msaaOf(current.msaa)) msaaChoice = q.msaa || 0; // …an explicit choice is kept
    rebase(q.bloom !== current.bloom ? !!q.bloom : rungs[0].bloom);
  }

  const offQuality = ctx.events.on('quality', () => {
    if (!applying) adopt();
  });

  // A differently sized window (or another screen) is a different workload: what was learned about
  // step-ups no longer holds. Our own render-scale changes do not count.
  let workload = 0;
  const offResize = ctx.events.on('resize', (view) => {
    governor.hold(800); // layouts hitch
    const dpr = Math.min(window.devicePixelRatio || 1, 4);
    const now = view.cssW * view.cssH * dpr * dpr;
    if (workload && Math.abs(now - workload) > workload * 0.15) governor.relearn();
    workload = now;
  });

  // Frame clock. requestAnimationFrame timestamps are aligned to the display's refresh, so a
  // capped page reads as perfectly even frames and a struggling one as a mix of multiples.
  let raf = 0;
  let lastStamp = -1;
  let elapsed = 0;
  let drew = false;

  let hiddenAt = 0;
  const onVisibility = () => {
    if (document.hidden) {
      hiddenAt = performance.now();
    } else {
      governor.hold(1500);
      if (hiddenAt && performance.now() - hiddenAt > 60000) governor.relearn(); // a long time away
      lastStamp = -1;
      elapsed = 0;
    }
  };
  document.addEventListener('visibilitychange', onVisibility);

  function onFrame(stamp) {
    raf = requestAnimationFrame(onFrame);
    syncSwitch();
    if (lastStamp >= 0) elapsed += stamp - lastStamp;
    lastStamp = stamp;
    if (!drew) return; // the pond did not draw since the last tick
    drew = false;
    const real = elapsed;
    elapsed = 0;
    if (real > 0) {
      const fake = manager.debug.frameTime;
      const dt = fake ? fake(real, governor.level) : real;
      governor.tick(typeof dt === 'number' ? dt : real);
    }
    publish();
  }
  raf = requestAnimationFrame(onFrame);

  const manager = {
    governor,
    timer,
    get rungs() {
      return rungs;
    },
    get enabled() {
      return governor.enabled;
    },
    get pinned() {
      return pinned;
    },
    setEnabled,
    /** Pin the tier (only the render scale adapts) or release it again. */
    setPinned,
    debug: { frameTime: null },
    /** Call before the frame's GL work (post.update). */
    beginFrame() {
      timer.begin();
    },
    /** Call after the last draw of the frame (end of post.render). */
    endFrame() {
      timer.end();
      timer.poll();
      drew = true;
    },
    dispose() {
      cancelAnimationFrame(raf);
      offQuality();
      offResize();
      document.removeEventListener('visibilitychange', onVisibility);
      timer.dispose();
    },
  };

  // A rung remembered from an earlier visit: start there. (The pond has not laid itself out yet
  // when its modules are created, so this costs nothing extra.)
  const memo = enabled && canRemember() ? recall() : null;
  if (memo) {
    memoFails = memo.fails;
    saved.ladder = ladderId(); // on record already; it keeps its date until this visit learns something
    saved.level = memo.level;
    saved.fails = memo.fails;
    governor.restore(memo.level, { eager: memo.fails < 2, ceiling: memo.fails >= 3 && memo.age < STORE_TRUST_AGE });
    apply(memo.level);
  }

  publish();
  return manager;
}
