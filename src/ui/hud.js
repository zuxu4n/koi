// Heads-up display: a line of plain text under the pond, and now and then a short message over the
// page. Pure DOM, styled by css/style.css.
//
//   under the pond       the controls, edge to edge:  15 koi               Add a koi   Pause
//   foot of the window   now and then a short message ("The pond is full", how to get the controls back)
//
// The HUD never competes with the pond: only its two buttons take pointer events (everything else
// lets them through to the water), it steps back while a finger is in the water, and it can be
// hidden altogether with H. ?hud=0 builds nothing at all.
//
// Contract: createHud(ctx) → { update(dt, time), resize(view), dispose(), hidden, setHidden(on),
//                               toggleHidden(), toast(html, { ms }), zones(), covers(x, z, margin, soon) }
// Talks to the rest of the pond through ctx only:
//   reads   ctx.school.count / .arrived, ctx.paused, ctx.pointer.down, ctx.frame, ctx.view.box,
//           ctx.CONFIG.fish.hardMax
//   calls   ctx.setPaused(on)
//   emits   'koi:add' {}            (Add a koi: press = one koi, press-and-hold = a little rain)
//   listens 'ready' { instant }     (main.js: first frames are on screen → entrance)
//           'koi:add'               (to say when the pond is full)
//           'pause' { paused }      (the pond was stopped or set going: Pause / Play)
//           'quality'               (low tier → frosted glass without the live blur)

import { ICONS } from './icons.js';

const HOLD_MS = 420; // press-and-hold this long and it starts to rain koi…
const RAIN_MS = 135; // …one every so often
const UNDER = 6; // CSS pixels from the pond's lower edge to the controls (their words run along the top of the row)

export function createHud(ctx) {
  const { events } = ctx;
  const root = document.getElementById('hud');
  const HARD_MAX = ctx.CONFIG.fish.hardMax;

  let hidden = false;

  if (!root || ctx.params.hud === false) {
    if (root) root.replaceChildren();
    return {
      update() {},
      resize() {},
      dispose() {},
      get hidden() {
        return hidden;
      },
      setHidden() {},
      toggleHidden() {},
      toast() {},
      zones: () => [],
      covers: () => false,
    };
  }

  const touchFirst = !!window.matchMedia && window.matchMedia('(hover: none), (pointer: coarse)').matches;
  const canAdd = !ctx.params.specimen; // (the line-up for a close look takes no newcomers)

  root.innerHTML = `
    <h1 class="sr-only">Koi Pond</h1>
    <div class="hud__bottom">
      <p class="toast glass" role="status"></p>
      <div class="controls" role="group" aria-label="Pond controls">
        <span class="controls__count"><span class="controls__n">0</span> koi</span>
        <button class="controls__btn controls__add" type="button" aria-keyshortcuts="Space">Add a koi</button>
        <button class="controls__btn controls__pause" type="button">Pause</button>
      </div>
    </div>`;

  const $ = (sel) => root.querySelector(sel);
  const controls = $('.controls');
  const toast = $('.toast');
  const addBtn = $('.controls__add');
  const pauseBtn = $('.controls__pause');
  const countNum = $('.controls__n');

  const disposers = [];
  const on = (target, type, fn, opts) => {
    target.addEventListener(type, fn, opts);
    disposers.push(() => target.removeEventListener(type, fn, opts));
  };

  // --- the line of text at the foot of the window ------------------------------------------------

  let toastTimer = 0;
  let swapTimer = 0;
  let toastLine = ''; // the line that is up, or on its way in
  let toastMs = 0;

  function hush() {
    clearTimeout(toastTimer);
    clearTimeout(swapTimer);
    swapTimer = 0;
    toast.classList.remove('is-on');
    toastLine = '';
  }

  /** Show a short message (static markup only). ms = how long it stays. */
  function say(html, { ms = 2600, kind = 'note' } = {}) {
    // The same line again (Space held on a full pond says "full" seven times a second): it stays
    // up and only its clock restarts, instead of blinking out and back in every time.
    if (html === toastLine) {
      toastMs = ms;
      if (!swapTimer) {
        clearTimeout(toastTimer);
        toastTimer = setTimeout(hush, ms);
      }
      return;
    }
    clearTimeout(toastTimer);
    clearTimeout(swapTimer);
    toastLine = html;
    toastMs = ms;
    const show = () => {
      swapTimer = 0;
      toast.innerHTML = html;
      toast.dataset.kind = kind;
      toast.classList.add('is-on');
      toastTimer = setTimeout(hush, toastMs);
    };
    if (toast.classList.contains('is-on')) {
      toast.classList.remove('is-on'); // let the old line leave first
      swapTimer = setTimeout(show, 240);
    } else {
      swapTimer = 0;
      show();
    }
  }

  const part = (icon, text) => `<span class="toast__part">${icon}${text}</span>`;
  const FULL = part('', `The pond is full – ${HARD_MAX} koi is plenty`);
  const HIDDEN = part(ICONS.eye, 'Press <kbd>H</kbd> to bring the controls back');

  // The room kept for a message: as wide as the first-run hint was. The hint is no longer shown and
  // its words are only measured, because the flowers were planted around that room and a room of
  // any other size would plant the pond anew. (See zones().)
  const ROOM =
    part(ICONS.drag, touchFirst ? 'Touch and drag to ripple the water' : 'Drag across the water to make ripples') +
    (canAdd && !touchFirst ? part(ICONS.plus, 'Press <kbd>Space</kbd> to add a koi') : '');

  // --- where the controls sit ---------------------------------------------------------------------

  // Their place in the layout is at the foot of the window, under the line of text, the words side
  // by side: that is where they would be over the water if the pond filled the window, and what
  // zones() reports (so the planting does not change with how they are spread). A pond shown
  // smaller has room below it: they are lifted to sit just under its lower edge, centred on it, and
  // spread out to its edges (CSS --spread), the count to the left and the buttons to the right.
  // A pond narrower than the words simply has them side by side under its middle.
  const at = { x: 0, y: 0, spread: -1 }; // how far they are moved now

  function place() {
    const frame = ctx.frame;
    if (!frame || !controls.offsetHeight) return;
    const pond = frame.getBoundingClientRect(); // where the pond is shown right now
    const own = controls.getBoundingClientRect(); // where the words are now…
    const left = own.left - at.x; // …and where their place is
    const top = own.top - at.y;
    const dpr = window.devicePixelRatio || 1;
    const snap = (v) => Math.round(v * dpr) / dpr;
    const x = snap(pond.left + pond.width / 2 - (left + own.width / 2));
    const y = Math.min(0, snap(pond.bottom + UNDER - top)); // (only ever up)
    const style = getComputedStyle(root);
    const room = root.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight); // (never past the window's edges)
    const spread = Math.max(0, snap((Math.min(pond.width, room) - own.width) / 2));
    if (x !== at.x || y !== at.y) {
      at.x = x;
      at.y = y;
      controls.style.transform = x || y ? `translate(${x}px, ${y}px)` : '';
    }
    if (spread !== at.spread) {
      at.spread = spread;
      controls.style.setProperty('--spread', `${spread}px`);
    }
  }

  // The window, or the row itself (fonts arriving, "The pond is full"), changed size. When the pond
  // is laid out anew, resize() below does the same.
  const sizes = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => place()) : null;
  if (sizes) {
    sizes.observe(root);
    sizes.observe(controls);
  }

  const bottom = $('.hud__bottom');
  let zoneCache = null;
  let zoneKey = '';
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => (zoneCache = null), () => {});

  /**
   * The parts of the page the controls cover, in CSS pixels: [{ kind, x, y, w, h }] with kind
   * 'dock' (the row of controls, at its place at the foot of the window) or 'line' (where a message
   * appears: the ROOM kept for one, whether or not one is showing). These are layout boxes, so the
   * lift under a smaller pond, the slide-in and fades do not matter. The pond keeps its flowers and
   * its landing koi out from under them.
   */
  function zones() {
    const key = `${root.clientWidth}x${root.clientHeight}`;
    if (zoneCache && key === zoneKey) return zoneCache;
    zoneKey = key;
    const out = [];
    if (controls.offsetWidth) {
      const d = { kind: 'dock', x: 0, y: 0, w: controls.offsetWidth, h: controls.offsetHeight };
      for (let n = controls; n; n = n.offsetParent) {
        d.x += n.offsetLeft;
        d.y += n.offsetTop;
      }
      out.push(d);
      // measure the room on a stand-in, so the real (live-region) line is never touched
      const probe = toast.cloneNode(false);
      probe.removeAttribute('role');
      probe.setAttribute('aria-hidden', 'true');
      probe.className = 'toast glass';
      probe.innerHTML = ROOM;
      bottom.insertBefore(probe, toast);
      const w = probe.offsetWidth;
      const h = probe.offsetHeight;
      probe.remove();
      const gap = parseFloat(getComputedStyle(bottom).rowGap) || 0;
      if (w && h) out.push({ kind: 'line', x: d.x + d.w / 2 - w / 2, y: d.y - gap - h, w, h });
    }
    zoneCache = out;
    return out;
  }

  /**
   * Is a line of text up at the foot of the window, or on its way in? With `soon` also: or may
   * there be one most of a second from now, when a koi that picks its landing spot at this moment
   * hits the water? That is "the pond is full", which is one press away once the pond nearly is.
   */
  function lineUp(soon) {
    if (toast.classList.contains('is-on') || swapTimer) return true;
    if (!soon) return false;
    const school = ctx.school;
    return !!school && school.count >= HARD_MAX - 8;
  }

  /**
   * Is this spot on the water (world x, z) behind the controls or a line of text? `margin` in
   * world units; `soon`: see lineUp().
   */
  function covers(x, z, margin = 0, soon = false) {
    const v = ctx.view;
    if (!v || !v.box) return false;
    const k = v.box.w / v.w; // CSS pixels per world unit, as the pond is shown
    const px = v.box.x + v.box.w / 2 + x * k;
    const py = v.box.y + v.box.h / 2 + z * k;
    const m = margin * k;
    const line = lineUp(soon);
    for (const c of zones()) {
      // (hidden controls cover nothing, but the line that says how to get them back does)
      if (c.kind === 'line' ? !line : hidden) continue;
      if (px > c.x - m && px < c.x + c.w + m && py > c.y - m && py < c.y + c.h + m) return true;
    }
    return false;
  }

  // --- koi count + Add a koi ----------------------------------------------------------------------

  let shown = -1;
  let isFull = false;

  /** Add a koi says it cannot while the pond is full, and rests while the pond is paused. */
  function syncAdd() {
    // aria-disabled rather than disabled: a focused button that is disabled drops the keyboard
    // focus to the page, and a press on it can still say why nothing happens.
    addBtn.setAttribute('aria-disabled', String(isFull || !!ctx.paused));
    const label = isFull ? 'The pond is full' : 'Add a koi';
    if (addBtn.textContent !== label) addBtn.textContent = label;
  }

  /** Keep "15 koi" in step with the pond. */
  function tally() {
    // (koi of the opening rain are counted as they land; `count` has them from the start)
    const school = ctx.school;
    const n = school ? (school.arrived ?? school.count) : 0;
    const full = !!school && school.count >= HARD_MAX;
    if (n !== shown) {
      shown = n;
      countNum.textContent = String(n);
    }
    if (full !== isFull) {
      isFull = full;
      syncAdd();
      if (full) stopRain();
    }
  }

  let lastAdd = -1e9;

  function addKoi() {
    if (ctx.paused) return; // (a paused pond takes no newcomers: Play first)
    if (ctx.school && ctx.school.count >= HARD_MAX) {
      stopRain();
      say(FULL, { ms: 2600, kind: 'full' });
      return;
    }
    lastAdd = performance.now();
    events.emit('koi:add', {});
  }

  let holdTimer = 0;
  let rainTimer = 0;
  let rainPointer = -1; // the pointer holding the button down

  function stopRain() {
    clearTimeout(holdTimer);
    clearInterval(rainTimer);
    holdTimer = rainTimer = 0;
    rainPointer = -1;
  }
  /** Only the finger that started the rain ends it (another one may be busy on the water). */
  const releaseRain = (e) => {
    if (e.pointerId === undefined || e.pointerId === rainPointer) stopRain();
  };

  on(addBtn, 'pointerdown', (e) => {
    if (e.button !== 0) return;
    stopRain();
    addKoi();
    if (isFull || ctx.paused) return;
    rainPointer = e.pointerId;
    try {
      addBtn.setPointerCapture(e.pointerId);
    } catch {
      // not capturable (synthetic event): the window-level release below still stops the rain
    }
    holdTimer = setTimeout(() => {
      rainTimer = setInterval(addKoi, RAIN_MS);
    }, HOLD_MS);
  });
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) on(addBtn, type, releaseRain);
  on(addBtn, 'blur', stopRain);
  on(window, 'blur', stopRain);
  on(window, 'pointerup', releaseRain);
  on(window, 'pointercancel', releaseRain);

  // --- Pause / Play ---------------------------------------------------------------------------------

  let busy = false;
  let downFor = 0;
  let upFor = 0;

  /** The button says what a press will do; the pond's own state decides. */
  function syncPause() {
    const paused = !!ctx.paused;
    pauseBtn.textContent = paused ? 'Play' : 'Pause';
    if (paused) {
      stopRain();
      // (the HUD is not updated while the pond stands still: nothing may stay stepped back)
      busy = false;
      downFor = upFor = 0;
      root.classList.remove('is-busy');
    }
    tally();
    syncAdd();
  }

  // --- buttons --------------------------------------------------------------------------------------

  on(controls, 'click', (e) => {
    const btn = e.target.closest('button');
    if (!btn) return;
    const byPointer = e.detail > 0;
    if (btn === addBtn) {
      // Keyboard / assistive tech (pointers are handled on press). A held Enter key repeats some
      // thirty times a second: keep it to the pace of a held Space bar or finger.
      if (!byPointer && performance.now() - lastAdd >= RAIN_MS) addKoi();
    } else if (btn === pauseBtn) {
      if (ctx.setPaused) ctx.setPaused(!ctx.paused);
    }
    // After a mouse / touch press hand the keyboard back to the pond (Space = koi, not "press again").
    if (byPointer) btn.blur();
  });
  on(controls, 'contextmenu', (e) => e.preventDefault());

  function setHidden(next) {
    next = !!next;
    if (next === hidden) return;
    hidden = next;
    root.classList.toggle('is-hidden', hidden);
    controls.inert = hidden; // (out of the tab order and out of reach at once, not after the fade)
    stopRain();
    if (hidden) say(HIDDEN, { ms: 3200, kind: 'hidden' });
    else if (toastLine === HIDDEN) hush(); // (also when it is still waiting for another line to leave)
  }

  // --- pond events -----------------------------------------------------------------------------------

  let live = false;

  function goLive(instant) {
    if (live) return;
    live = true;
    root.classList.toggle('is-instant', !!instant);
    root.classList.add('is-live');
    if (instant) requestAnimationFrame(() => requestAnimationFrame(() => root.classList.remove('is-instant')));
  }

  const offs = [
    events.on('ready', (e) => goLive(e && e.instant)),
    events.on('pause', syncPause),
    events.on('koi:add', () => {
      if (ctx.school && ctx.school.count >= HARD_MAX) say(FULL, { ms: 2600, kind: 'full' });
    }),
  ];

  if (!canAdd) addBtn.hidden = true;

  // When the pond itself has to save GPU time (quality tier "low"), the HUD gives up its blur too.
  const syncLite = () => root.classList.toggle('is-lite', !!ctx.quality && ctx.quality.tier === 'low');
  offs.push(events.on('quality', syncLite));
  syncLite();
  syncPause();

  // --- per frame ------------------------------------------------------------------------------------

  const bornAt = performance.now();

  function update(dt) {
    // If nobody announces 'ready' (a different boot script), come in anyway after a while. (The
    // loading veil of index.html stays up a few seconds and has it said as it lifts.)
    if (!live && performance.now() - bornAt > 12000) goLive(false);

    tally();

    // Step back while a finger is in the water (but not for a quick tap).
    if (ctx.pointer.down) {
      downFor += dt;
      upFor = 0;
    } else {
      upFor += dt;
      downFor = 0;
    }
    const next = busy ? upFor < 0.35 : downFor > 0.18;
    if (next !== busy) {
      busy = next;
      root.classList.toggle('is-busy', busy);
    }
  }

  return {
    update,
    resize: place,
    get hidden() {
      return hidden;
    },
    setHidden,
    toggleHidden() {
      setHidden(!hidden);
    },
    toast: say,
    zones,
    covers,
    dispose() {
      stopRain();
      hush();
      if (sizes) sizes.disconnect();
      for (const off of offs) off();
      for (const off of disposers) off();
      root.classList.remove('is-live', 'is-busy', 'is-hidden', 'is-instant');
      root.replaceChildren();
    },
  };
}
