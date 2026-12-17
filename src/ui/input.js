// Pointer + keyboard input: fingers in the water.
//
// WATER
//   press               a drop – a round dent that rings outward              (ctx.water.drop)
//   lift                after a hold, the water closes over the spot: a small bump, a second ring
//   drag                a wake that follows the finger, strength from speed    (ctx.water.stroke)
//   hover (mouse, pen)  the same wake, narrow and very faint: the pond notices the cursor
//   A press beside the pond (it may be shown smaller than the window) does nothing by itself, but
//   dragged onto the water it is a drag like any other, from the edge on.
//   Every finger is tracked on its own (Pointer Events, full multi-touch). A double click or
//   double tap is just two presses: koi are added with Add a koi or Space, never by a gesture
//   on the water.
//
// HOW THE WAKE IS LAID DOWN
//   Each pointer drags a "pen" behind it. Once per frame the chord from the pen to the pointer
//   becomes one capsule-shaped dent, then the pen jumps to the pointer. Three details make it feel
//   right at any speed and any frame rate:
//     • the chord has to exceed a small dead zone first, so a resting or trembling finger adds
//       nothing (no pile-up), and a skipped frame just makes the next capsule longer (no gaps);
//     • a capsule starts GAP radii past the end of the previous one, so their round caps overlap
//       into a level trench instead of a string of beads;
//     • the depth is scaled so the dent *per unit of path* is the same whether the path arrives as
//       many tiny dabs or as one long capsule:  amount = depth · L / (L − gap + CAP · r).
//   The depth itself follows the (smoothed) speed of the pointer: a slow finger barely creases the
//   surface, a fast one ploughs a proper V-shaped wake.
//   Two safety valves keep a frantic ten-finger scribble from boiling the pond: sustained input
//   is progressively softened ("fatigue"), and rapid-fire taps draw from a refilling budget.
//
// SHARED STATE
//   ctx.pointer { x, z, nx, ny, inside, down } follows the lead pointer (the latest finger down,
//   else the mouse), and 'touch' { x, z, strength 0…1, kind: 'down' | 'drag' | 'hover' } is emitted
//   so the koi can react.
//
// KEYBOARD   Space: drop a koi somewhere · F: fullscreen · M: sound · H: hide / show the HUD
//
// Contract: createInput(ctx) → { update(dt, time), dispose() }

import { fullscreen } from './full-screen.js';

// --- feel (world units; a koi is ~1.2 long, the screen ~13 × 7.5) ---------------------------------
const DROP = {
  mouse: { radius: 0.25, depth: 0.066 },
  touch: { radius: 0.29, depth: 0.08 }, // a fingertip is blunter than a cursor
  pen: { radius: 0.21, depth: 0.056 },
};
const DRAG = { radius: 0.18, depth: 0.036, floor: 0.2, vHalf: 3.4, step: 0.03 };
const HOVER = { radius: 0.11, depth: 0.0075, floor: 0.0, vHalf: 5.0, step: 0.045 };
// depth(speed) = depth · (floor + (1 − floor) · v / (v + vHalf));  step = dead zone before the pen moves

const GAP = 1.13; // capsule starts this many radii after the previous one ended
const CAP = 0.886; // ∫ of the dent profile along the axis, in radii (√π / 2)
const JUMP = 5; // a chord longer than this is a teleport (tab switch, lost events), not a stroke
const SPEED_TAU = 0.06; // s, smoothing of the pointer speed
const FATIGUE_TAU = 0.6; // s, memory of how much has been stirred lately…
const FATIGUE_KNEE = 0.5; // …beyond this much (depth × length per ~τ) the wake is scaled back
const DROP_BURST = 6; // taps available at once…
const DROP_REFILL = 9; // …and how many come back per second
const BACKLOG = 12; // queued strokes the simulation may be behind before we wait for it

const LIFT = { after: 0.24, slower: 1.2, radius: 0.85, height: 0.34 }; // lifting a finger that rested (s, units/s, × press)

const KEY_KOI_MS = 150; // holding Space rains at most this fast

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);

export function createInput(ctx) {
  const { frame, events, pointer } = ctx; // (frame: the pond as an element of the page)
  const water = ctx.water;

  const byId = new Map(); // pointerId → state
  const active = []; // the same states, for allocation-free iteration
  const pool = [];
  const world = { x: 0, z: 0 };

  let rect = null; // the frame in client px (cached; cleared when the layout may have changed)
  let lead = null;
  let downCount = 0;
  let budget = DROP_BURST;
  let fatigue = 0;
  let lastFrame = performance.now();
  let lastKeyKoi = 0;
  let serial = 0;

  // --- pointer bookkeeping ------------------------------------------------------------------------

  function acquire(e) {
    let p = byId.get(e.pointerId);
    if (p) return p;
    p = pool.pop() || {};
    p.id = e.pointerId;
    p.serial = ++serial;
    p.type = e.pointerType === 'touch' ? 'touch' : e.pointerType === 'pen' ? 'pen' : 'mouse';
    p.down = false;
    p.dry = false; // pressed beside the pond and not in the water yet
    p.over = false;
    p.fresh = true; // no position yet
    p.speed = 0;
    byId.set(p.id, p);
    active.push(p);
    return p;
  }

  function forget(p) {
    if (p.down) downCount = Math.max(0, downCount - 1);
    p.down = false;
    byId.delete(p.id);
    const i = active.indexOf(p);
    if (i >= 0) active.splice(i, 1);
    pool.push(p);
    if (lead === p) lead = null;
  }

  /** Read the event's position into the pointer state (world xz, -1…1 across the pond). */
  function locate(e, p) {
    if (!rect) rect = frame.getBoundingClientRect();
    p.clientX = e.clientX;
    p.clientY = e.clientY;
    // 0…1 across the pond as it is shown (which may be smaller than it is laid out)
    const u = (e.clientX - rect.left) / (rect.width || 1);
    const v = (e.clientY - rect.top) / (rect.height || 1);
    ctx.screenToWorld(u * ctx.view.cssW, v * ctx.view.cssH, world);
    p.wx = world.x;
    p.wz = world.z;
    p.nx = clamp(u * 2 - 1, -1, 1);
    p.ny = clamp(v * 2 - 1, -1, 1);
    p.inside = u >= 0 && u <= 1 && v >= 0 && v <= 1;
    if (p.fresh) {
      p.fresh = false;
      p.penX = p.lastX = p.wx;
      p.penZ = p.lastZ = p.wz;
    }
  }

  /** The pond has been laid out anew: the pointers are over other water, without having moved. */
  function relocate() {
    rect = null;
    for (let i = 0; i < active.length; i++) {
      const p = active[i];
      const { wx, wz, fresh } = p;
      locate(p, p);
      if (!fresh && Math.hypot(p.wx - wx, p.wz - wz) < 1e-3) continue; // (only the quality has changed)
      p.penX = p.lastX = p.wx; // no wake from there to here…
      p.penZ = p.lastZ = p.wz;
      p.fresh = true; // …nor on to where it reports next (the page may have turned under the finger)
    }
    sync();
  }

  /** Mirror the lead pointer into ctx.pointer. */
  function sync() {
    if (!lead || (downCount > 0 && !lead.down)) {
      lead = null;
      for (let i = active.length - 1; i >= 0; i--) {
        if (active[i].down || (!lead && downCount === 0)) {
          lead = active[i];
          if (lead.down) break;
        }
      }
    }
    if (lead) {
      pointer.x = lead.wx;
      pointer.z = lead.wz;
      pointer.nx = lead.nx;
      pointer.ny = lead.ny;
    }
    pointer.down = downCount > 0;
    pointer.inside = !!lead && (lead.down || lead.inside); // (a mouse beside the pond is not in it)
  }

  // --- water --------------------------------------------------------------------------------------

  function plop(p) {
    const d = DROP[p.type];
    const strength = clamp(budget, 0.25, 1);
    budget = Math.max(0, budget - 1);
    water.drop(p.wx, p.wz, d.radius, -d.depth * strength);
    events.emit('touch', { x: p.wx, z: p.wz, strength, kind: 'down', id: p.id, dx: 0, dz: 0, speed: 0 });
  }

  function wake(p, W, kind) {
    const dx = p.wx - p.penX;
    const dz = p.wz - p.penZ;
    const L = Math.hypot(dx, dz);
    // (these two belong to the hand, not to the pond: they stay the same on the screen at any scale)
    const hand = ctx.view.cssW / ctx.view.box.w;
    if (L < W.step * hand) return;
    if (L > JUMP * hand) {
      p.penX = p.wx;
      p.penZ = p.wz;
      return;
    }
    // Beside the pond there is no water to stir (a drag may start or end there, or pass by).
    const w = ctx.view.halfW + W.radius;
    const h = ctx.view.halfH + W.radius;
    if (Math.min(p.penX, p.wx) > w || Math.max(p.penX, p.wx) < -w || Math.min(p.penZ, p.wz) > h || Math.max(p.penZ, p.wz) < -h) {
      p.penX = p.wx;
      p.penZ = p.wz;
      return;
    }
    // If the simulation has not caught up with what we already asked for, wait: the pen stays
    // where it is and the next capsule covers the distance.
    if (water.strokes && water.strokes.length >= BACKLOG * 6) return;

    const s = p.speed / (p.speed + W.vHalf);
    const ease = fatigue > FATIGUE_KNEE ? FATIGUE_KNEE / fatigue : 1;
    const depth = W.depth * (W.floor + (1 - W.floor) * s) * ease;
    const gap = Math.min(L, GAP * W.radius);
    const amount = (-depth * L) / (L - gap + CAP * W.radius);
    const k = gap / L;
    water.stroke(p.penX + dx * k, p.penZ + dz * k, p.wx, p.wz, W.radius, amount);
    p.penX = p.wx;
    p.penZ = p.wz;
    fatigue += depth * L;
    // dx/dz: how far this pointer moved since its previous 'touch' (several fingers each report their own)
    events.emit('touch', { x: p.wx, z: p.wz, strength: kind === 'drag' ? clamp(0.15 + 0.85 * s, 0, 1) : s, kind, id: p.id, dx, dz, speed: p.speed });
  }

  // --- pointer events -------------------------------------------------------------------------------

  /** From now until it is lifted, this pointer is in the water. */
  function immerse(p, e) {
    if (p.down) downCount = Math.max(0, downCount - 1); // we never saw the last release
    p.down = true;
    p.dry = false;
    p.over = true;
    p.downAt = e.timeStamp;
    downCount++;
    lead = p;
    try {
      frame.setPointerCapture(e.pointerId);
    } catch {
      // synthetic or already-gone pointer: the window-level listeners still see its release
    }
  }

  function onDown(e) {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    const p = acquire(e);
    locate(e, p);
    p.speed = 0;
    p.penX = p.lastX = p.wx;
    p.penZ = p.lastZ = p.wz;
    immerse(p, e);
    // Hand the keyboard back to the pond if a HUD button still has focus.
    const focused = document.activeElement;
    if (focused && focused !== document.body && focused !== frame && focused.blur) focused.blur();
    if (e.cancelable) e.preventDefault(); // no text selection, no drag ghost, no emulated mouse events
    plop(p);
    sync();
  }

  /** A press on the bare page around the pond: a hand that may be on its way to the water. */
  function onPressBeside(e) {
    if (e.target !== document.body && e.target !== document.documentElement) return; // the water, or a control
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    const known = byId.get(e.pointerId);
    if (known) release(known, e, false); // we never saw the last release
    const p = acquire(e);
    locate(e, p);
    p.dry = true;
  }

  function onMove(e) {
    let p = byId.get(e.pointerId);
    if (!p) {
      if (e.pointerType === 'touch') return; // touches only exist between down and up
      p = acquire(e);
    }
    locate(e, p);
    if (p.down || p.dry) {
      if (p.type !== 'touch' && e.buttons === 0) release(p, e, false); // the button came up somewhere we could not see
      else if (p.dry && p.inside) immerse(p, e); // (its pen is still outside: the wake starts right at the edge)
    }
    if (!p.down) {
      const over = e.target === frame;
      if (!over || !p.over) {
        // not over the water (HUD), or just arriving: no wake across the gap
        p.penX = p.wx;
        p.penZ = p.wz;
      }
      p.over = over;
    }
    if (downCount === 0 || p.down) lead = p;
    sync();
  }

  function release(p, e, lifted) {
    if (p.dry) {
      p.dry = false; // it never got to the water
      if (p.type === 'touch') forget(p);
      sync();
      return;
    }
    if (!p.down) return;
    p.down = false;
    downCount = Math.max(0, downCount - 1);
    try {
      if (frame.hasPointerCapture(p.id)) frame.releasePointerCapture(p.id);
    } catch {
      // nothing to release
    }
    if (lifted && p.inside) {
      // A finger that rested in the water leaves a little bump behind as the surface closes.
      if ((e.timeStamp - p.downAt) / 1000 > LIFT.after && p.speed < LIFT.slower && budget >= 1) {
        const d = DROP[p.type];
        budget -= 0.5;
        water.drop(p.wx, p.wz, d.radius * LIFT.radius, d.depth * LIFT.height);
      }
    }
    p.penX = p.wx;
    p.penZ = p.wz;
    if (p.type === 'touch') forget(p);
    sync();
  }

  function onUp(e) {
    const p = byId.get(e.pointerId);
    if (!p) return;
    if (p.fresh) locate(e, p);
    release(p, e, true);
  }

  function onCancel(e) {
    const p = byId.get(e.pointerId);
    if (!p) return;
    release(p, e, false);
    if (e.type === 'pointercancel' && byId.has(p.id) && p.type !== 'mouse') forget(p);
    sync();
  }

  /**
   * Belt and braces for touch screens: once the browser reports that no finger is left on the
   * glass, none of ours may still count as down (a pointerup that never reached us would otherwise
   * leave the pond "pressed" for good).
   */
  function onTouchesGone(e) {
    if (!e.touches || e.touches.length) return;
    let pending = null;
    for (let i = 0; i < active.length; i++) {
      const p = active[i];
      if (p.type === 'touch') (pending || (pending = [])).push(p, p.serial);
    }
    if (!pending) return; // the usual case: pointerup already took care of everything
    setTimeout(() => {
      for (let i = 0; i < pending.length; i += 2) {
        const p = pending[i];
        if (p.serial === pending[i + 1] && byId.get(p.id) === p) release(p, e, false);
      }
    }, 80);
  }

  /** The mouse left the window (or the window lost focus): nothing is hovering any more. */
  function onLeave(e) {
    if (e && e.pointerType === 'touch') return;
    for (let i = active.length - 1; i >= 0; i--) {
      const p = active[i];
      if (!p.down && (!e || e.pointerId === undefined || e.pointerId === p.id)) forget(p);
    }
    sync();
  }

  /** Everything up: the tab was hidden or the window lost focus mid-gesture. */
  function releaseAll() {
    for (let i = active.length - 1; i >= 0; i--) {
      const p = active[i];
      if (p.down) {
        try {
          if (frame.hasPointerCapture(p.id)) frame.releasePointerCapture(p.id);
        } catch {
          // nothing to release
        }
      }
      forget(p);
    }
    downCount = 0;
    sync();
  }

  // --- keyboard ------------------------------------------------------------------------------------

  function onKey(e) {
    if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
    if (document.documentElement.classList.contains('pond-failed')) return; // the error screen is up: no shortcuts
    const t = e.target;
    if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName || ''))) return;
    const key = e.key && e.key.length === 1 ? e.key.toLowerCase() : e.key;

    if (key === ' ' || e.code === 'Space') {
      if (t && t.closest && t.closest('button, a[href], [role="button"]')) return; // Space presses the focused control
      e.preventDefault(); // never scroll the page
      if (ctx.paused) return; // a paused pond takes no newcomers (nor does Add a koi under it): Play first
      const now = performance.now();
      if (now - lastKeyKoi < KEY_KOI_MS) return;
      lastKeyKoi = now;
      events.emit('koi:add', {});
      return;
    }
    if (e.repeat) return;
    // The letter typed – or, on a keyboard layout without these letters (Cyrillic, Greek, …), the
    // key in that letter's place. Only a character from another script counts for that: on a
    // French keyboard the key in M's place types a comma, and a comma is not a shortcut.
    const foreign = typeof key === 'string' && key.length === 1 && key.charCodeAt(0) > 0x7f;
    const is = (letter) => key === letter || (foreign && e.code === `Key${letter.toUpperCase()}`);
    if (is('f')) fullscreen.toggle();
    else if (is('m')) ctx.audio && ctx.audio.toggle && ctx.audio.toggle();
    else if (is('h')) ctx.hud && ctx.hud.toggleHidden && ctx.hud.toggleHidden();
  }

  // --- wiring ---------------------------------------------------------------------------------------

  const offs = [];
  const on = (target, type, fn, opts) => {
    target.addEventListener(type, fn, opts);
    offs.push(() => target.removeEventListener(type, fn, opts));
  };
  const prevent = (e) => {
    if (e.cancelable) e.preventDefault();
  };
  const stale = () => {
    rect = null;
  };

  on(frame, 'pointerdown', onDown);
  on(window, 'pointerdown', onPressBeside);
  on(window, 'pointermove', onMove, { passive: true });
  on(window, 'pointerup', onUp);
  on(window, 'pointercancel', onCancel);
  on(frame, 'lostpointercapture', onCancel);
  on(window, 'touchend', onTouchesGone, { passive: true });
  on(window, 'touchcancel', onTouchesGone, { passive: true });
  on(document.documentElement, 'pointerleave', onLeave);
  on(window, 'blur', releaseAll);
  on(document, 'visibilitychange', () => document.hidden && releaseAll());
  on(window, 'keydown', onKey);

  // This is a piece of water, not a web page: no menus, selections, drags, scrolls or zooms.
  // (The error screen is one.)
  const wet = () => !document.documentElement.classList.contains('pond-failed');
  on(window, 'contextmenu', (e) => wet() && prevent(e));
  on(frame, 'dblclick', prevent);
  on(frame, 'selectstart', prevent);
  on(frame, 'dragstart', prevent);
  on(frame, 'touchstart', prevent, { passive: false });
  on(frame, 'touchmove', prevent, { passive: false });
  // A pinch on a trackpad. (If the page is zoomed in already, say by a pinch while it was loading,
  // there has to be a way back.)
  const unzoomed = () => !(window.visualViewport && window.visualViewport.scale > 1.001);
  const onPinch = (e) => wet() && unzoomed() && prevent(e);
  on(window, 'wheel', (e) => e.ctrlKey && onPinch(e), { passive: false });
  on(document, 'gesturestart', onPinch, { passive: false }); // Safari
  on(document, 'gesturechange', onPinch, { passive: false });

  on(window, 'resize', stale);
  on(window, 'scroll', stale, { passive: true });
  offs.push(events.on('resize', relocate));

  return {
    update() {
      const now = performance.now();
      const real = clamp((now - lastFrame) / 1000, 0.001, 0.1);
      lastFrame = now;
      budget = Math.min(DROP_BURST, budget + real * DROP_REFILL);
      fatigue *= Math.exp(-real / FATIGUE_TAU);

      const blend = 1 - Math.exp(-real / SPEED_TAU);
      for (let i = 0; i < active.length; i++) {
        const p = active[i];
        const moved = Math.hypot(p.wx - p.lastX, p.wz - p.lastZ);
        p.lastX = p.wx;
        p.lastZ = p.wz;
        p.speed += (moved / real - p.speed) * blend;
        if (p.down) wake(p, DRAG, 'drag');
        else if (p.over && p.type !== 'touch') wake(p, HOVER, 'hover');
      }
    },

    dispose() {
      releaseAll();
      for (const off of offs) off();
    },
  };
}
