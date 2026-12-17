// Sound: opt-in, synthesised, small.
//
//   • OFF by default. The choice is remembered (localStorage 'koi-pond:sound').
//   • Nothing is downloaded: every sound comes out of ./synth.js.
//   • The AudioContext is only ever created or resumed inside a user gesture (so there is no
//     autoplay warning, and a remembered "on" simply starts with the first touch or key press),
//     it is suspended while the tab is hidden, and shortly after the sound is switched off.
//   • Everything is quiet, rate limited and capped; voices disconnect themselves when they end.
//
//   pond event                         sound
//   'splash' land  { size, power }     plop: bubble sweep + low thump + spray (pitch from size, weight from power)
//   'splash' exit                      a quick upward splish
//   'splash' blup                      a soft surface kiss
//   'splash' droplet                   a tiny drip
//   'bubbles'                          a few low glugs (skipped right after a plop, which has its own)
//   'touch'  down                      a glassy plink; the pitch is where you touched, on a pentatonic scale
//   'touch'  drag                      a quiet hush that follows the finger, and a soft plink each time
//                                      the finger crosses into the next note: the pond plays like a harp
//
// Contract: createAudio(ctx) → { enabled, supported, setEnabled(on), toggle(), update(dt), dispose() }
// Emits 'ui:sound' { enabled } whenever the setting changes.

import { createSynth, SCALE } from './synth.js';

const STORE = 'koi-pond:sound';
const FADE_IN = 0.5;
const FADE_OUT = 0.25;
const UNLOCK = ['pointerdown', 'pointerup', 'touchend', 'keydown', 'click'];

// minimum seconds between two sounds of a kind
const GAP = { land: 0.035, exit: 0.06, blup: 0.09, drip: 0.045, fizz: 0.16, plink: 0.045, gliss: 0.075 };

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);

function recall() {
  try {
    return localStorage.getItem(STORE) === '1';
  } catch {
    return false; // storage blocked: just start silent
  }
}

function remember(on) {
  try {
    localStorage.setItem(STORE, on ? '1' : '0');
  } catch {
    // private mode: the choice lasts for this visit
  }
}

export function createAudio(ctx) {
  const { events } = ctx;
  const AC = window.AudioContext || window.webkitAudioContext;
  const supported = typeof AC === 'function';

  let enabled = supported && recall();
  let ac = null;
  let synth = null;
  let armed = false;
  let greet = false; // play the little "sound is on" chime once the context runs
  let sleeping = 0; // timer: a switched-off context is suspended once its fade-out is over
  let held = false; // the pond itself is down (lost GPU context): keep quiet whatever the setting
  let hush = 0; // drag loudness, 0…1, decays every frame
  let hushPan = 0;
  const notes = new Map(); // pointer id -> last scale step that finger played
  let lastPlop = -1;
  const next = Object.create(null); // kind → earliest time it may sound again

  const running = () => enabled && !!ac && ac.state === 'running';
  /** "Now", a hair ahead of the audio clock, so that every envelope starts cleanly from its zero. */
  const soon = () => ac.currentTime + 0.006;

  function pass(kind) {
    const now = ac.currentTime;
    if (now < (next[kind] || 0)) return false;
    next[kind] = now + GAP[kind];
    return true;
  }

  // --- lifecycle ------------------------------------------------------------------------------------

  function arm() {
    if (armed) return;
    armed = true;
    for (const type of UNLOCK) window.addEventListener(type, wake, { capture: true, passive: true });
  }

  function disarm() {
    if (!armed) return;
    armed = false;
    for (const type of UNLOCK) window.removeEventListener(type, wake, { capture: true });
  }

  /** Get the context running. Only does anything when the browser will allow it. */
  function wake() {
    if (!enabled || held || document.hidden) return;
    if (!ac) {
      const act = navigator.userActivation;
      if (act && !act.hasBeenActive) {
        arm(); // nobody has touched the page yet: wait for the first gesture
        return;
      }
      try {
        ac = new AC({ latencyHint: 'interactive' });
        synth = createSynth(ac);
        synth.out.connect(ac.destination);
      } catch (err) {
        console.warn('[pond] sound is not available here', err);
        ac = null;
        synth = null;
        enabled = false;
        disarm();
        events.emit('ui:sound', { enabled });
        return;
      }
      ac.addEventListener('statechange', onState);
    }
    if (ac.state === 'running') {
      begin();
    } else {
      arm(); // if this resume is not allowed yet, the next gesture tries again
      const pending = ac.resume();
      if (pending && pending.then) pending.then(onState, () => {});
    }
  }

  function onState() {
    if (!ac) return;
    if (ac.state === 'running') begin();
    else if (enabled && !held && !document.hidden && ac.state !== 'closed') arm(); // interrupted (a call, the lock screen…)
  }

  function begin() {
    if (!enabled || !synth) return;
    disarm();
    clearTimeout(sleeping);
    sleeping = 0;
    synth.startBed();
    synth.fade(1, FADE_IN);
    if (greet) {
      greet = false;
      synth.chime(ac.currentTime + 0.06);
    }
  }

  function setEnabled(on) {
    on = !!on && supported;
    if (on === enabled) {
      if (on) wake();
      return;
    }
    enabled = on;
    remember(on);
    if (on) {
      greet = true;
      wake();
    } else {
      disarm();
      greet = false;
      hush = 0;
      if (synth) {
        synth.fade(0, FADE_OUT);
        clearTimeout(sleeping);
        sleeping = setTimeout(sleep, (FADE_OUT + 0.15) * 1000);
      }
    }
    events.emit('ui:sound', { enabled });
  }

  /** The fade-out is over: stop what still plays and let the audio hardware rest. */
  function sleep() {
    sleeping = 0;
    if (enabled || !ac || !synth) return;
    synth.stopBed();
    synth.swish(0);
    if (ac.state === 'running') ac.suspend();
  }

  function onVisibility() {
    if (!ac) {
      if (!document.hidden) wake();
      return;
    }
    if (document.hidden) {
      if (ac.state === 'running') ac.suspend();
    } else if (enabled) {
      wake();
    }
  }

  // --- pond → sound ---------------------------------------------------------------------------------

  const pan = (x) => clamp(x / (ctx.view.halfW || 6), -1, 1) * 0.72;

  /** Where on the scale a point of the pond is: low on the left (or at the bottom of a tall screen). */
  function step(x, z) {
    const v = ctx.view;
    const u = v.halfW >= v.halfH ? x / (2 * v.halfW) + 0.5 : 0.5 - z / (2 * v.halfH);
    return clamp(Math.floor(u * SCALE.length), 0, SCALE.length - 1);
  }

  function onSplash(e) {
    if (!e || !running()) return;
    const t = soon();
    const where = pan(e.x || 0);
    const power = e.power === undefined ? 1 : e.power;
    if (e.kind === 'land') {
      if (!pass('land')) return;
      lastPlop = t;
      synth.plop(t, { pan: where, size: e.size || 1, power });
    } else if (e.kind === 'exit') {
      if (pass('exit')) synth.splish(t, { pan: where, power });
    } else if (e.kind === 'blup') {
      if (pass('blup')) synth.blup(t, { pan: where, power });
    } else if (e.kind === 'droplet') {
      if (synth.live < 14 && pass('drip')) synth.drip(t, { pan: where, power });
    }
  }

  function onBubbles(e) {
    if (!e || !running()) return;
    const t = soon();
    if (t - lastPlop < 0.12 || synth.live > 16 || !pass('fizz')) return;
    synth.fizz(t, { pan: pan(e.x || 0), count: e.count || 6 });
  }

  function onTouch(e) {
    if (!e || !running()) return;
    const t = soon();
    if (e.kind === 'down') {
      const note = step(e.x, e.z);
      if (notes.size > 16) notes.clear();
      notes.set(e.id, note);
      if (pass('plink')) synth.plink(t, { freq: SCALE[note], pan: pan(e.x), level: 0.55 + 0.45 * e.strength });
    } else if (e.kind === 'drag') {
      if (e.strength > hush) hush = e.strength;
      hushPan = pan(e.x);
      const s = step(e.x, e.z);
      if (s !== notes.get(e.id) && synth.live < 18 && pass('gliss')) {
        notes.set(e.id, s); // each finger plays its own run of notes
        synth.plink(t, { freq: SCALE[s], pan: hushPan, level: 0.22 + 0.3 * e.strength, soft: true });
      }
    }
  }

  const offs = [events.on('splash', onSplash), events.on('bubbles', onBubbles), events.on('touch', onTouch)];
  document.addEventListener('visibilitychange', onVisibility);
  if (enabled) arm(); // remembered "on": start with the first gesture

  return {
    supported,

    get enabled() {
      return enabled;
    },

    /** For debugging: what the audio engine is doing right now. */
    get state() {
      return { context: ac ? ac.state : 'none', voices: synth ? synth.live : 0, armed };
    },

    setEnabled,

    /** Silence everything while the pond cannot be seen (true), and give the sound back (false). */
    hold(on) {
      held = !!on;
      if (held) {
        disarm();
        if (ac && ac.state === 'running') ac.suspend();
      } else if (enabled) {
        wake();
      }
    },

    toggle() {
      setEnabled(!enabled);
      return enabled;
    },

    update(dt) {
      if (!running()) return;
      synth.swish(hush, hush, hushPan);
      hush = Math.max(0, hush - dt * 3.2);
      synth.tick();
    },

    dispose() {
      for (const off of offs) off();
      document.removeEventListener('visibilitychange', onVisibility);
      disarm();
      clearTimeout(sleeping);
      sleeping = 0;
      if (synth) synth.dispose();
      if (ac) {
        ac.removeEventListener('statechange', onState);
        if (ac.state !== 'closed') ac.close().catch(() => {});
      }
      ac = null;
      synth = null;
    },
  };
}
