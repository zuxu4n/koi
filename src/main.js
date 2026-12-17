// Koi Pond – boot.
//
//   1. create the pond (core/pond.js) – <div id="pond"> is its frame on the page, <canvas id="water">
//      what it is drawn on – and start its frame loop
//   2. wait until the first frames are really on screen, then lift the loading veil (once the
//      signature on it has been written)
//   3. if anything goes wrong – no WebGL 2, no float render targets, a lost GPU context – show a
//      friendly error screen instead of a blank page
//
// The veil and the error screen are plain HTML + a few lines of inline script in index.html
// (window.__koiShell = { ready(instant, onLift), fail({ title, text, detail, button }), recover() }),
// so they work before this module has loaded and even if it never does.
//
// window.__pond is the debug / automation handle: { ctx, ready, pause(), resume(), advance(s),
// setDebug(name), dropKoi(x, z), ripple(x, z, strength), setQuality(patch) } – see core/pond.js.
//
// Development aid: ?error=webgl | float | crash | lost previews the error screens.

import { createPond } from './core/pond.js';

const frame = document.getElementById('pond');
const canvas = document.getElementById('water');
const query = new URLSearchParams(window.location.search);
const shell = window.__koiShell || fallbackShell();

const MESSAGES = {
  webgl: {
    title: 'This pond needs WebGL 2',
    text: 'Your browser could not start WebGL 2, which the water is painted with. A current version of Chrome, Edge, Firefox or Safari will do – and make sure hardware acceleration is switched on.',
  },
  float: {
    title: 'The water would not ripple here',
    text: 'This device cannot render to floating-point textures, which the ripple simulation needs. Updating your browser or graphics driver usually fixes that.',
  },
  crash: {
    title: 'The pond could not fill up',
    text: 'Something went wrong while the pond was starting. Please try again in a moment.',
  },
  lost: {
    title: 'The pond dried up for a moment',
    text: 'Your device took its graphics memory back, so the water had to go. Refill the pond to carry on.',
    button: 'Refill the pond',
  },
};

/** Pick the right apology for an error thrown while creating the pond. */
function explain(err) {
  const detail = String((err && err.message) || err || '').slice(0, 280);
  let kind = 'crash';
  if (err && err.koiKind) kind = err.koiKind;
  else if (/floating-point|float/i.test(detail)) kind = 'float';
  else if (typeof WebGL2RenderingContext === 'undefined' || /webgl context/i.test(detail)) kind = 'webgl';
  return { ...MESSAGES[kind], detail };
}

/** Minimal stand-in if the page shell is missing (someone else's index.html). */
function fallbackShell() {
  return {
    ready(instant, onLift) {
      const veil = document.getElementById('veil');
      if (veil) veil.hidden = true;
      if (onLift) onLift();
    },
    fail(info) {
      const box = document.createElement('div');
      box.setAttribute('role', 'alert');
      box.style.cssText =
        'position:fixed;inset:0;z-index:40;display:grid;place-items:center;padding:2rem;text-align:center;' +
        'font:600 1.05rem/1.5 system-ui,sans-serif;color:#0b4f5c;background:#fff';
      box.textContent = `${info.title}. ${info.text}`;
      document.body.appendChild(box);
    },
  };
}

/** Call fn once `count` animation frames have been presented. */
function afterFrames(count, fn) {
  const step = () => (--count <= 0 ? fn() : requestAnimationFrame(step));
  requestAnimationFrame(step);
}

function boot() {
  const overrides = {};
  // People who asked their system for less motion get a camera that holds still.
  const calm = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (calm && !query.has('parallax')) overrides.parallax = false;

  let pond;
  try {
    const preview = query.get('error');
    if (preview && preview !== 'lost' && MESSAGES[preview]) {
      throw Object.assign(new Error(`Previewing the "${preview}" error screen (?error=${preview}).`), { koiKind: preview });
    }
    pond = createPond({ frame, canvas }, overrides);
    pond.start();
    // Handy in the console, and what the automated checks drive.
    window.__pond = pond;
  } catch (err) {
    console.error(err);
    shell.fail(explain(err));
    return;
  }

  const { ctx } = pond;

  // The first frame compiles every shader and can take a while; the veil stays up until frames
  // are actually flowing and the signature on it is written, then clears, and the pond says
  // 'ready' as it does (the controls come in). (?intro=0 skips the ceremony, like it skips the koi
  // rain.)
  afterFrames(3, () => {
    const instant = !ctx.params.intro;
    shell.ready(instant, () => ctx.events.emit('ready', { instant }));
  });

  // A lost GPU context (driver reset, a phone reclaiming memory): stop cleanly, go quiet and say
  // so. When the browser hands the context back, three.js rebuilds its side and the pond re-makes
  // what lived only on the GPU (core/pond.js, pond/floor.js), so the water simply returns with
  // every koi where it was. Only if that does not work is the page reloaded (once, not in a loop).
  const RELOAD_KEY = 'koi-pond:reloaded-at';
  const reloadOnce = () => {
    let last = 0;
    try {
      last = Number(window.sessionStorage.getItem(RELOAD_KEY)) || 0;
      window.sessionStorage.setItem(RELOAD_KEY, String(Date.now()));
    } catch {
      last = Date.now(); // no storage: never reload on our own, the button is still there
    }
    if (Date.now() - last > 30000) window.location.reload();
  };
  const hush = (on) => {
    if (ctx.audio && ctx.audio.hold) ctx.audio.hold(on);
  };
  const gl = ctx.renderer.getContext();
  let down = false;
  let losses = 0; // every loss gets a number: a verdict speaks only for the restore it belongs to
  const onLost = () => {
    losses++;
    down = true;
    pond.stop();
    hush(true);
    shell.fail(MESSAGES.lost);
  };
  const onRestored = () => {
    if (!down) return;
    const mine = losses;
    const before = ctx.stats.frames;
    let back = false;
    try {
      pond.start();
      afterFrames(4, () => {
        // Lost again in the meantime (a second driver reset right behind the first one, which a
        // browser may not undo): the message stays, with its button; nothing here is "back".
        if (mine !== losses || gl.isContextLost()) return;
        if (!down || !shell.recover || ctx.stats.frames === before) return; // the loop did not come back
        back = true;
        down = false;
        shell.recover();
        hush(false);
      });
    } catch (err) {
      console.error(err);
    }
    // (A hidden tab draws no frames: it is judged when it is looked at again.)
    setTimeout(() => {
      if (!back && mine === losses && !document.hidden) reloadOnce();
    }, 4000);
  };
  canvas.addEventListener('webglcontextlost', onLost);
  canvas.addEventListener('webglcontextrestored', onRestored);
  if (query.get('error') === 'lost') setTimeout(onLost, 1500);
}

boot();
