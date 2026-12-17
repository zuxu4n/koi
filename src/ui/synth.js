// The pond's little water instrument.
//
// Every sound is synthesised on the spot with the Web Audio API: no samples, nothing to download.
// The recipes follow how the real things work. A body hitting water traps air, and an air bubble
// rings like a tiny bell whose pitch RISES as it closes: that rising sine is the "bloop". Add a short
// low thump for weight and a hiss of filtered noise for the spray, and you have a plop. A touch is a
// glassy plink (a sine with two inharmonic partials, like a struck glass bar) with a wet little
// upward scoop at the start.
//
//   createSynth(audioContext) → {
//     out                                    connect this to the speakers
//     fade(level, seconds)                   master fade (starts silent)
//     startBed(immediately?), stopBed()      the soft water ambience
//     plop, splish, blup, drip, fizz, plink, chime      one-shot voices: (time, options)
//     swish(level, tone, pan)                the continuous hush of a finger dragged through water
//     tick()                                 housekeeping, once per frame
//     live                                   voices sounding right now
//     dispose()
//   }
//
// It runs on any BaseAudioContext, so the whole instrument can be rendered and measured offline.

const TAU = Math.PI * 2;
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const rand = (a, b) => a + Math.random() * (b - a);

/** C major pentatonic, G4 … E6: whatever is played, it cannot sound wrong. */
export const SCALE = [392.0, 440.0, 523.25, 587.33, 659.26, 783.99, 880.0, 1046.5, 1174.66, 1318.51];

// --- levels (linear; measured through the whole chain with an OfflineAudioContext) -----------------
const POST = 0.62; // after the compressor: takes back its make-up gain
const BED = 0.085; // ambience
const VERB_DRY = 0.13; // how much of the water sounds reaches the reverb…
const VERB_LUSH = 0.4; // …and how much of the glassy ones
const MAX_VOICES = 26;

function mulberry(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Linear up to half scale, then a smooth knee: the output can never exceed ±0.82. */
function softClip() {
  const n = 2049;
  const curve = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const x = (i / (n - 1)) * 2 - 1;
    const a = Math.abs(x);
    curve[i] = Math.sign(x) * (a <= 0.5 ? a : 0.5 + 0.35 * Math.tanh((a - 0.5) / 0.35));
  }
  return curve;
}

/** A small, soft room: noise that swells in a few ms, decays smoothly and darkens as it goes. */
function impulse(ac, seconds = 1.15) {
  const sr = ac.sampleRate;
  const n = Math.round(seconds * sr);
  const buffer = ac.createBuffer(2, n, sr);
  const kDecay = Math.exp(-1 / (0.24 * sr));
  const kSwell = Math.exp(-1 / (0.006 * sr));
  const fadeOut = n * 0.15;
  for (let ch = 0; ch < 2; ch++) {
    const d = buffer.getChannelData(ch);
    let lp = 0;
    let a = 1;
    let decay = 1;
    let swell = 1;
    let energy = 0;
    for (let i = 0; i < n; i++) {
      if ((i & 63) === 0) a = 1 - Math.exp((-TAU * (6500 * Math.exp((-2.4 * i) / sr) + 900)) / sr);
      lp += (Math.random() * 2 - 1 - lp) * a;
      const v = lp * decay * (1 - swell) * Math.min(1, (n - i) / fadeOut); // …and ends on a true zero
      decay *= kDecay;
      swell *= kSwell;
      d[i] = v;
      energy += v * v;
    }
    const k = 1 / Math.sqrt(energy || 1); // unit energy: the send gains mean what they say
    for (let i = 0; i < n; i++) d[i] *= k;
  }
  return buffer;
}

/**
 * One seamless loop of pond ambience: a soft low-passed wash that breathes slowly, with a sparse
 * trickle of tiny bubble chirps on top. Two of these with different lengths, panned apart, never
 * repeat audibly. (Written to be quick: it runs on the main thread, a few milliseconds per loop.)
 */
function bedLoop(ac, seconds, seed) {
  const sr = 22050;
  const n = Math.round(seconds * sr);
  const buffer = ac.createBuffer(1, n, sr);
  const d = buffer.getChannelData(0);
  const rnd = mulberry(seed);

  // The wash: white noise, low-passed twice, rumble removed. The filters are first run over the
  // tail of the loop, so the loop's end flows into its beginning without a seam.
  for (let i = 0; i < n; i++) d[i] = rnd() * 2 - 1;
  const aLo = 1 - Math.exp((-TAU * 780) / sr);
  const aHi = 1 - Math.exp((-TAU * 170) / sr);
  let l1 = 0;
  let l2 = 0;
  let hp = 0;
  for (let i = n - 4096; i < n; i++) {
    l1 += (d[i] - l1) * aLo;
    l2 += (l1 - l2) * aLo;
    hp += (l2 - hp) * aHi;
  }
  let sum = 0;
  for (let i = 0; i < n; i++) {
    l1 += (d[i] - l1) * aLo;
    l2 += (l1 - l2) * aLo;
    hp += (l2 - hp) * aHi;
    const v = l2 - hp;
    d[i] = v;
    sum += v * v;
  }
  // Level it, and let it breathe slowly (whole cycles per loop keep that seamless too).
  const k = 1 / Math.sqrt(sum / n || 1);
  const p1 = rnd() * TAU;
  const p2 = rnd() * TAU;
  let g = 0;
  for (let i = 0; i < n; i++) {
    if ((i & 31) === 0) {
      const u = i / n;
      g = k * (0.72 + 0.2 * Math.sin(TAU * 2 * u + p1) + 0.08 * Math.sin(TAU * 5 * u + p2));
    }
    d[i] *= g;
  }

  // The trickle: small clusters of bubble chirps, wrapped around the loop.
  const kAttack = Math.exp(-1 / (0.0015 * sr));
  const clusters = Math.round(seconds * 1.15);
  for (let c = 0; c < clusters; c++) {
    const at = rnd() * seconds;
    const blips = 1 + Math.floor(rnd() * rnd() * 5);
    for (let b = 0; b < blips; b++) {
      const start = Math.floor((at + b * (0.03 + rnd() * 0.09)) * sr);
      const f0 = 520 * Math.pow(4.6, rnd());
      const rise = 0.12 + rnd() * 0.4;
      const tau = 0.007 + rnd() * 0.02;
      const amp = (0.5 + 2.2 * rnd() * rnd()) * (f0 > 1500 ? 0.6 : 1);
      const len = Math.floor(tau * 6.5 * sr);
      const kDecay = Math.exp(-1 / (tau * sr));
      const w = (TAU * f0) / sr;
      let phase = rnd() * TAU;
      let decay = amp;
      let attack = 1;
      for (let j = 0; j < len; j++) {
        phase += w * (1 + (rise * j) / len);
        d[(start + j) % n] += Math.sin(phase) * decay * (1 - attack);
        decay *= kDecay;
        attack *= kAttack;
      }
    }
  }

  sum = 0;
  for (let i = 0; i < n; i++) sum += d[i] * d[i];
  const norm = 0.1 / Math.sqrt(sum / n || 1); // RMS 0.1; BED sets the real level
  for (let i = 0; i < n; i++) d[i] *= norm;
  return buffer;
}

export function createSynth(ac) {
  // ---- output chain: buses → gentle compressor → soft clip → master fade ---------------------------
  const mix = ac.createGain();
  const comp = ac.createDynamicsCompressor();
  comp.threshold.value = -15;
  comp.knee.value = 9;
  comp.ratio.value = 3.5;
  comp.attack.value = 0.004;
  comp.release.value = 0.2;
  const post = ac.createGain();
  post.gain.value = POST;
  const clip = ac.createWaveShaper();
  clip.curve = softClip();
  clip.oversample = '2x';
  const out = ac.createGain();
  out.gain.value = 0;
  mix.connect(comp);
  comp.connect(post);
  post.connect(clip);
  clip.connect(out);

  const dry = ac.createGain(); // water sounds
  const lush = ac.createGain(); // glassy sounds, more reverb
  const bed = ac.createGain(); // ambience
  bed.gain.value = 0;
  const verb = ac.createConvolver();
  verb.normalize = false;
  verb.buffer = impulse(ac);
  const drySend = ac.createGain();
  drySend.gain.value = VERB_DRY;
  const lushSend = ac.createGain();
  lushSend.gain.value = VERB_LUSH;
  dry.connect(mix);
  lush.connect(mix);
  bed.connect(mix);
  dry.connect(drySend);
  lush.connect(lushSend);
  drySend.connect(verb);
  lushSend.connect(verb);
  verb.connect(mix);
  const fixed = [mix, comp, post, clip, out, dry, lush, bed, verb, drySend, lushSend];

  const noise = ac.createBuffer(1, Math.round(ac.sampleRate * 2), ac.sampleRate);
  {
    const d = noise.getChannelData(0);
    for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
  }

  const panner = (pan) => {
    if (!ac.createStereoPanner) return ac.createGain();
    const p = ac.createStereoPanner();
    p.pan.value = clamp(pan || 0, -1, 1);
    return p;
  };

  // ---- voices ------------------------------------------------------------------------------------
  const voices = new Set();

  /** Attack to `peak`, exponential decay to −60 dB over `decay` seconds, then a true zero. */
  function envelope(param, t, peak, attack, decay) {
    const top = Math.max(peak, 1e-5);
    param.setValueAtTime(0, t);
    param.linearRampToValueAtTime(top, t + attack);
    param.exponentialRampToValueAtTime(top * 0.001, t + attack + decay);
    param.linearRampToValueAtTime(0, t + attack + decay + 0.01);
    return t + attack + decay + 0.01;
  }

  function begin(pan, bus) {
    const out_ = panner(pan);
    out_.connect(bus);
    return { out: out_, nodes: [out_], last: null, end: 0 };
  }

  function keep(v, source, end, ...nodes) {
    v.nodes.push(source, ...nodes);
    if (end > v.end) {
      v.end = end;
      v.last = source;
    }
  }

  /** A sine that glides from f0 to f1: bubbles, thumps, glass. */
  function tone(v, t, { f0, f1 = f0, glide = 0.05, attack = 0.003, decay = 0.1, level = 0.1 }) {
    const osc = ac.createOscillator();
    osc.frequency.setValueAtTime(f0, t);
    if (f1 !== f0) osc.frequency.exponentialRampToValueAtTime(f1, t + glide);
    const gain = ac.createGain();
    const end = envelope(gain.gain, t, level, attack, decay) + 0.02;
    osc.connect(gain);
    gain.connect(v.out);
    osc.start(t);
    osc.stop(end);
    keep(v, osc, end, gain);
  }

  /** A burst of band-passed noise whose band slides from f0 to f1: spray, fizz, the tick of a touch. */
  function hiss(v, t, { f0, f1 = f0, q = 0.8, attack = 0.004, decay = 0.15, level = 0.1 }) {
    const src = ac.createBufferSource();
    src.buffer = noise;
    src.loop = true;
    const band = ac.createBiquadFilter();
    band.type = 'bandpass';
    band.Q.value = q;
    band.frequency.setValueAtTime(f0, t);
    if (f1 !== f0) band.frequency.exponentialRampToValueAtTime(f1, t + attack + decay);
    const gain = ac.createGain();
    const end = envelope(gain.gain, t, level, attack, decay) + 0.02;
    src.connect(band);
    band.connect(gain);
    gain.connect(v.out);
    src.start(t, Math.random() * 1.5);
    src.stop(end);
    keep(v, src, end, band, gain);
  }

  function finish(v) {
    let done = false;
    v.release = () => {
      if (done) return;
      done = true;
      voices.delete(v);
      for (const node of v.nodes) {
        try {
          node.disconnect();
        } catch {
          // already gone
        }
      }
    };
    if (v.last) v.last.onended = v.release;
    voices.add(v);
    return v;
  }

  const full = () => voices.size >= MAX_VOICES;

  /** A koi lands. `size` sets the pitch (big fish, deep plop), `power` the weight and the spray. */
  function plop(t, { pan = 0, size = 1, power = 1 } = {}) {
    if (full()) return null;
    const p = clamp(power, 0.25, 1.6);
    const s = clamp(size, 0.45, 1.8);
    const level = 0.2 * Math.pow(p, 0.7);
    const f = (285 / Math.pow(s, 0.9)) * rand(0.94, 1.07);
    const v = begin(pan, dry);
    tone(v, t, { f0: 150 / Math.sqrt(s), f1: 64, glide: 0.07, attack: 0.002, decay: 0.11 + 0.03 * p, level: level * 0.6 });
    tone(v, t + 0.012, { f0: f * 0.9, f1: f * 2.35, glide: 0.12 + 0.04 * s, attack: 0.004, decay: 0.22 + 0.08 * s, level: level * 0.85 });
    hiss(v, t, { f0: 3400, f1: 1300, q: 0.7, attack: 0.004, decay: 0.15 + 0.24 * p, level: level * 0.95 });
    let at = t + 0.05;
    for (let i = p > 0.7 ? 3 : 2; i > 0; i--) {
      at += rand(0.03, 0.085);
      const g = f * rand(1.5, 2.9);
      tone(v, at, { f0: g, f1: g * rand(1.25, 1.6), glide: 0.05, attack: 0.002, decay: rand(0.05, 0.09), level: level * rand(0.12, 0.28) });
    }
    return finish(v);
  }

  /** A koi bursts out of the water: a quick upward "splish". */
  function splish(t, { pan = 0, power = 1 } = {}) {
    if (full()) return null;
    const p = clamp(power, 0.25, 1.5);
    const v = begin(pan, dry);
    hiss(v, t, { f0: 1500, f1: 4400, q: 0.9, attack: 0.012, decay: 0.15, level: 0.13 * p });
    tone(v, t + 0.01, { f0: 520, f1: 900, glide: 0.06, attack: 0.003, decay: 0.08, level: 0.035 * p });
    return finish(v);
  }

  /** A koi kisses the surface from below. */
  function blup(t, { pan = 0, power = 1 } = {}) {
    if (full()) return null;
    const p = clamp(power, 0.3, 1.3);
    const f = rand(250, 360);
    const v = begin(pan, dry);
    tone(v, t, { f0: f, f1: f * 1.9, glide: 0.075, attack: 0.005, decay: 0.12, level: 0.075 * p });
    tone(v, t + rand(0.06, 0.1), { f0: f * 1.7, f1: f * 2.6, glide: 0.05, attack: 0.003, decay: 0.07, level: 0.032 * p });
    return finish(v);
  }

  /** A droplet falls back in. */
  function drip(t, { pan = 0, power = 1 } = {}) {
    if (full()) return null;
    const f = rand(950, 2100);
    const v = begin(pan, dry);
    tone(v, t, { f0: f, f1: f * rand(1.25, 1.5), glide: 0.03, attack: 0.0015, decay: rand(0.04, 0.075), level: 0.055 * clamp(power, 0.3, 1.2) });
    return finish(v);
  }

  /** A burst of bubbles under water: a few low, quick glugs. */
  function fizz(t, { pan = 0, count = 8 } = {}) {
    if (full()) return null;
    const v = begin(pan, dry);
    let at = t;
    for (let i = clamp(Math.round(count / 4), 2, 5); i > 0; i--) {
      const f = rand(340, 860);
      tone(v, at, { f0: f, f1: f * rand(1.3, 1.7), glide: 0.045, attack: 0.003, decay: rand(0.04, 0.07), level: rand(0.012, 0.026) });
      at += rand(0.035, 0.09);
    }
    return finish(v);
  }

  /** A fingertip on the water: glass. `soft` is the quieter, shorter one used while dragging. */
  function plink(t, { freq = 659.26, pan = 0, level = 1, soft = false } = {}) {
    if (full()) return null;
    const f = freq * Math.pow(2, rand(-5, 5) / 1200);
    const a = 0.1 * level;
    const v = begin(pan, lush);
    tone(v, t, { f0: f * 0.965, f1: f, glide: 0.028, attack: 0.003, decay: soft ? 0.42 : 0.85, level: a });
    tone(v, t, { f0: f * 2.756, attack: 0.002, decay: soft ? 0.11 : 0.22, level: a * (soft ? 0.1 : 0.2) });
    if (!soft) {
      tone(v, t, { f0: f * 5.404, attack: 0.001, decay: 0.07, level: a * 0.07 });
      hiss(v, t, { f0: 2600, f1: 1900, q: 1.2, attack: 0.002, decay: 0.035, level: a * 0.7 });
    }
    return finish(v);
  }

  /** Three rising notes: "sound is on". */
  function chime(t) {
    plink(t, { freq: SCALE[4], pan: -0.25, level: 0.75 });
    plink(t + 0.095, { freq: SCALE[5], pan: 0, level: 0.75 });
    plink(t + 0.19, { freq: SCALE[7], pan: 0.25, level: 0.85 });
  }

  // ---- the drag hush: one looping noise source, shaped continuously --------------------------------
  let hush = null;
  let hushIdle = 0;

  function swish(level, tone_ = 0.5, pan = 0) {
    const now = ac.currentTime;
    if (!hush) {
      if (level <= 0.001) return;
      const src = ac.createBufferSource();
      src.buffer = noise;
      src.loop = true;
      const band = ac.createBiquadFilter();
      band.type = 'bandpass';
      band.Q.value = 0.85;
      band.frequency.value = 700;
      const gain = ac.createGain();
      gain.gain.value = 0;
      const pos = panner(pan);
      src.connect(band);
      band.connect(gain);
      gain.connect(pos);
      pos.connect(dry);
      src.start(now, Math.random());
      hush = { src, band, gain, pos };
    }
    hush.gain.gain.setTargetAtTime(0.07 * clamp(level, 0, 1), now, level > 0.001 ? 0.05 : 0.14);
    hush.band.frequency.setTargetAtTime(520 + 1500 * clamp(tone_, 0, 1), now, 0.08);
    if (hush.pos.pan) hush.pos.pan.setTargetAtTime(clamp(pan, -1, 1), now, 0.08);
    if (level > 0.001) hushIdle = 0;
    else if (!hushIdle) hushIdle = now;
    else if (now - hushIdle > 1.2) stopHush();
  }

  function stopHush() {
    if (!hush) return;
    try {
      hush.src.stop();
    } catch {
      // never started
    }
    for (const node of [hush.src, hush.band, hush.gain, hush.pos]) node.disconnect();
    hush = null;
    hushIdle = 0;
  }

  // ---- ambience ------------------------------------------------------------------------------------
  let loops = null; // the two buffers, made on first use
  let playing = null;
  let wanted = false;
  let building = 0; // timer id while the loops are being made

  function playBed() {
    if (playing || !loops) return;
    const now = ac.currentTime;
    playing = loops.map((buffer, i) => {
      const src = ac.createBufferSource();
      src.buffer = buffer;
      src.loop = true;
      const pos = panner(i ? 0.5 : -0.5);
      src.connect(pos);
      pos.connect(bed);
      src.start(now, Math.random() * buffer.duration);
      return { src, pos };
    });
    bed.gain.cancelScheduledValues(now);
    bed.gain.setValueAtTime(0, now);
    bed.gain.linearRampToValueAtTime(BED, now + 2.5);
  }

  /**
   * Start the ambience. The loops are made the first time, one per task and a moment later, so
   * that switching the sound on never costs the pond a frame. `immediately` is for offline rendering.
   */
  function startBed(immediately = false) {
    wanted = true;
    if (playing) return;
    if (!loops && immediately) loops = [bedLoop(ac, 9.1, 11), bedLoop(ac, 12.7, 29)];
    if (loops) {
      playBed();
    } else if (!building) {
      building = setTimeout(() => {
        const first = bedLoop(ac, 9.1, 11);
        building = setTimeout(() => {
          building = 0;
          loops = [first, bedLoop(ac, 12.7, 29)];
          if (wanted) playBed();
        }, 80);
      }, 320);
    }
  }

  function stopBed() {
    wanted = false;
    if (!playing) return;
    for (const { src, pos } of playing) {
      try {
        src.stop();
      } catch {
        // never started
      }
      src.disconnect();
      pos.disconnect();
    }
    playing = null;
    const now = ac.currentTime;
    bed.gain.cancelScheduledValues(now);
    bed.gain.setValueAtTime(0, now);
  }

  function fade(level, seconds = 0.3) {
    const now = ac.currentTime;
    const g = out.gain;
    if (g.cancelAndHoldAtTime) {
      g.cancelAndHoldAtTime(now);
    } else {
      const held = g.value;
      g.cancelScheduledValues(now);
      g.setValueAtTime(held, now);
    }
    g.linearRampToValueAtTime(level, now + Math.max(0.01, seconds));
  }

  return {
    out,
    fade,
    startBed,
    stopBed,
    plop,
    splish,
    blup,
    drip,
    fizz,
    plink,
    chime,
    swish,

    get live() {
      return voices.size;
    },

    /** Safety net: release any voice whose `ended` event never arrived. */
    tick() {
      if (!voices.size) return;
      const now = ac.currentTime;
      for (const v of voices) if (now > v.end + 0.4) v.release();
    },

    dispose() {
      clearTimeout(building);
      building = 0;
      stopBed();
      stopHush();
      for (const v of Array.from(voices)) v.release();
      for (const node of fixed) {
        try {
          node.disconnect();
        } catch {
          // already gone
        }
      }
    },
  };
}
