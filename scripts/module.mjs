/**
 * Moinen's Sound Filters
 * Right-click a playlist or a playlist sound -> "Filters >" submenu with toggles, plus "Disable filters".
 * State lives in document flags, so every client hears the same thing.
 * Each Sound gets one persistent FilterRack node in its effects pipeline;
 * toggling only ramps gains inside the rack, so transitions are smooth (3 s).
 */
const MODULE_ID = "moinens-sound-filters";
const FADE_SECONDS = 3;
const SLOWMO_RATE = 0.72;

/** Menu order (also badge order). */
const FILTERS = {
  cave: { icon: "fa-solid fa-mountain" },
  cathedral: { icon: "fa-solid fa-church" },
  otherRoom: { icon: "fa-solid fa-door-closed" },
  distant: { icon: "fa-solid fa-road" },
  underwater: { icon: "fa-solid fa-water" },
  radio: { icon: "fa-solid fa-walkie-talkie" },
  oldRecord: { icon: "fa-solid fa-record-vinyl" },
  deafened: { icon: "fa-solid fa-ear-deaf" },
  slowMo: { icon: "fa-solid fa-hourglass-half" }
};

/* -------------------------------------------- */
/*  Impulse responses & sources                  */
/* -------------------------------------------- */

const IR_CACHE = new WeakMap(); // context -> {name: AudioBuffer}

/** Build a stereo noise-decay impulse response. */
function makeImpulse(ctx, { seconds, rt60, early = [], damping = 0.0, predelay = 0 }) {
  const rate = ctx.sampleRate;
  const len = Math.floor(rate * seconds);
  const buf = ctx.createBuffer(2, len, rate);
  const k = 6.9 / rt60; // -60 dB at rt60
  const pre = Math.floor(predelay * rate);
  for (let ch = 0; ch < 2; ch++) {
    const d = buf.getChannelData(ch);
    let lp = 0;
    for (let i = pre; i < len; i++) {
      const t = (i - pre) / rate;
      const n = (Math.random() * 2 - 1) * Math.exp(-k * t);
      // One-pole lowpass that gets darker over time (air/stone absorbs highs)
      const a = Math.min(0.97, damping * (t / seconds) * 1.5);
      lp = lp * a + n * (1 - a);
      d[i] = lp;
    }
    // Discrete early reflections (slightly different per channel)
    for (const [time, amp] of early) {
      const idx = Math.floor((time + (ch ? 0.004 : 0)) * rate) + pre;
      if (idx < len) d[idx] += amp * (ch ? 0.9 : 1);
    }
  }
  return buf;
}

function getImpulses(ctx) {
  let irs = IR_CACHE.get(ctx);
  if (irs) return irs;
  irs = {
    cave: makeImpulse(ctx, {
      seconds: 5, rt60: 4.2, damping: 0.85, predelay: 0.02,
      early: [[0.041, 0.6], [0.067, 0.45], [0.093, 0.4], [0.131, 0.3], [0.187, 0.25]]
    }),
    cathedral: makeImpulse(ctx, {
      seconds: 7, rt60: 5.5, damping: 0.35, predelay: 0.06,
      early: [[0.071, 0.35], [0.113, 0.3], [0.162, 0.25], [0.231, 0.2]]
    }),
    outdoor: makeImpulse(ctx, {
      seconds: 2.5, rt60: 1.8, damping: 0.7, predelay: 0.03,
      early: [[0.092, 0.3], [0.171, 0.2], [0.26, 0.12]]
    }),
    water: makeImpulse(ctx, {
      seconds: 2, rt60: 1.6, damping: 0.95, predelay: 0.01,
      early: [[0.023, 0.3], [0.051, 0.25]]
    }),
    room: makeImpulse(ctx, {
      seconds: 0.6, rt60: 0.45, damping: 0.6,
      early: [[0.007, 0.5], [0.013, 0.35], [0.021, 0.25]]
    })
  };
  IR_CACHE.set(ctx, irs);
  return irs;
}

const nativeConnect = AudioNode.prototype.connect;
const nativeDisconnect = AudioNode.prototype.disconnect;

/** Soft-clip curve (tanh). */
function driveCurve(amount = 3, n = 2048) {
  const c = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const x = (i / (n - 1)) * 2 - 1;
    c[i] = Math.tanh(amount * x) / Math.tanh(amount);
  }
  return c;
}

/** Looping white-noise source. */
function noiseSource(ctx, seconds = 2) {
  const buf = ctx.createBuffer(1, Math.floor(ctx.sampleRate * seconds), ctx.sampleRate);
  const d = buf.getChannelData(0);
  for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
  const src = new AudioBufferSourceNode(ctx, { buffer: buf, loop: true });
  src.start();
  return src;
}

/** Looping vinyl crackle: sparse clicks and pops of random size. */
function crackleSource(ctx, seconds = 5) {
  const rate = ctx.sampleRate;
  const buf = ctx.createBuffer(1, Math.floor(rate * seconds), rate);
  const d = buf.getChannelData(0);
  const clicks = Math.floor(seconds * 18);
  for (let c = 0; c < clicks; c++) {
    const at = Math.floor(Math.random() * (d.length - 200));
    const big = Math.random() < 0.08;
    const amp = (big ? 0.9 : 0.25 + Math.random() * 0.35) * (Math.random() < 0.5 ? -1 : 1);
    const len = big ? 60 + Math.random() * 80 : 4 + Math.random() * 14;
    for (let i = 0; i < len; i++) d[at + i] += amp * Math.exp(-i / (len / 4)) * (i % 2 ? -0.6 : 1);
  }
  const src = new AudioBufferSourceNode(ctx, { buffer: buf, loop: true });
  src.start();
  return src;
}

/** Sine LFO added onto an AudioParam: param = base + depth * sin. */
function lfo(ctx, param, { rate, depth }) {
  const osc = new OscillatorNode(ctx, { type: "sine", frequency: rate });
  const amp = new GainNode(ctx, { gain: depth });
  nativeConnect.call(osc, amp);
  nativeConnect.call(amp, param);
  osc.start();
  return osc;
}

const biquad = (ctx, type, frequency, Q = 0.7, gain = 0) => new BiquadFilterNode(ctx, { type, frequency, Q, gain });

/* -------------------------------------------- */
/*  Stages                                       */
/* -------------------------------------------- */

/**
 * Stage builders: build(ctx, input, wetBus, irs, link, g) wires input -> ... -> wetBus.
 * `dryOn` = dry level kept while the filter is on (0 = fully replaced).
 * Order here = order in the chain: the space first, then the medium, then the listener.
 */
const STAGES = {
  // Muffled, wobbling, dark and boomy: everything heard through water.
  underwater: {
    dryOn: 0,
    build(ctx, input, wet, irs, link, g) {
      const wobble = new DelayNode(ctx, { delayTime: 0.02, maxDelayTime: 0.1 });
      lfo(ctx, wobble.delayTime, { rate: 0.35, depth: 0.006 }); // slow pitch wobble
      const lp1 = biquad(ctx, "lowpass", 550, 2.5);
      const lp2 = biquad(ctx, "lowpass", 900, 0.5);
      lfo(ctx, lp1.frequency, { rate: 0.17, depth: 160 }); // swaying muffle
      const bass = biquad(ctx, "lowshelf", 150, 0.7, 5);
      const direct = g(0.8);
      const conv = new ConvolverNode(ctx, { buffer: irs.water });
      const verb = g(0.55);
      link(input, wobble); link(wobble, lp1); link(lp1, lp2); link(lp2, bass);
      link(bass, direct); link(direct, wet);
      link(bass, conv); link(conv, verb); link(verb, wet);
    }
  },

  // Big stone space: long dark reverb + slap-back echoes off far walls.
  cave: {
    dryOn: 0.6,
    build(ctx, input, wet, irs, link, g) {
      const hp = biquad(ctx, "highpass", 120);
      const conv = new ConvolverNode(ctx, { buffer: irs.cave });
      const verb = g(0.9);
      link(input, hp); link(hp, conv); link(conv, verb); link(verb, wet);
      const delay = new DelayNode(ctx, { delayTime: 0.42, maxDelayTime: 2 });
      const lp = biquad(ctx, "lowpass", 2200, 0.5);
      const fb = g(0.42);
      const echo = g(0.38);
      link(hp, delay); link(delay, lp); link(lp, fb); link(fb, delay);
      link(lp, echo); link(echo, wet);
      link(echo, conv); // echoes smear into the cave
    }
  },

  // Huge bright stone hall: very long, airy reverb, the sound stays clear.
  cathedral: {
    dryOn: 0.75,
    build(ctx, input, wet, irs, link, g) {
      const hp = biquad(ctx, "highpass", 180);
      const air = biquad(ctx, "highshelf", 6000, 0.7, 2);
      const conv = new ConvolverNode(ctx, { buffer: irs.cathedral });
      const verb = g(1.1);
      link(input, hp); link(hp, air); link(air, conv); link(conv, verb); link(verb, wet);
    }
  },

  // Far away down the street: quiet, thin, highs gone, mostly reflections.
  distant: {
    dryOn: 0,
    build(ctx, input, wet, irs, link, g) {
      const hp = biquad(ctx, "highpass", 160);
      const lp1 = biquad(ctx, "lowpass", 1800, 0.5);
      const lp2 = biquad(ctx, "lowpass", 2600, 0.5);
      const direct = g(0.32);
      const conv = new ConvolverNode(ctx, { buffer: irs.outdoor });
      const verb = g(0.5);
      link(input, hp); link(hp, lp1); link(lp1, lp2);
      link(lp2, direct); link(direct, wet);
      link(lp2, conv); link(conv, verb); link(verb, wet);
    }
  },

  // Music through a wall: bass thump, highs gone, a bit of small-room ring.
  otherRoom: {
    dryOn: 0,
    build(ctx, input, wet, irs, link, g) {
      const hp = biquad(ctx, "highpass", 45);
      const shelf = biquad(ctx, "lowshelf", 120, 0.7, 7);
      const lp1 = biquad(ctx, "lowpass", 420, 0.8);
      const lp2 = biquad(ctx, "lowpass", 520, 0.6);
      const direct = g(0.85);
      const conv = new ConvolverNode(ctx, { buffer: irs.room });
      const verb = g(0.35);
      link(input, hp); link(hp, shelf); link(shelf, lp1); link(lp1, lp2);
      link(lp2, direct); link(direct, wet);
      link(lp2, conv); link(conv, verb); link(verb, wet);
    }
  },

  // Slow motion: the tape slows down (playback rate, handled by the rack) and the world gets dreamy.
  slowMo: {
    dryOn: 0.45,
    build(ctx, input, wet, irs, link, g) {
      const lp = biquad(ctx, "lowpass", 4500, 0.5);
      const warm = biquad(ctx, "lowshelf", 200, 0.7, 3);
      const conv = new ConvolverNode(ctx, { buffer: irs.cathedral });
      const verb = g(0.45);
      const direct = g(0.6);
      link(input, lp); link(lp, warm);
      link(warm, direct); link(direct, wet);
      link(warm, conv); link(conv, verb); link(verb, wet);
    }
  },

  // Old gramophone record: mono, narrow band, slight wow, warm overdrive, crackle and hiss.
  oldRecord: {
    dryOn: 0,
    build(ctx, input, wet, irs, link, g) {
      const mono = new GainNode(ctx, { gain: 1, channelCount: 1, channelCountMode: "explicit", channelInterpretation: "speakers" });
      const wow = new DelayNode(ctx, { delayTime: 0.012, maxDelayTime: 0.05 });
      lfo(ctx, wow.delayTime, { rate: 0.55, depth: 0.0011 });
      const hp = biquad(ctx, "highpass", 140, 0.8);
      const lp1 = biquad(ctx, "lowpass", 4800, 0.8);
      const lp2 = biquad(ctx, "lowpass", 5600, 0.6);
      const mid = biquad(ctx, "peaking", 1200, 0.9, 3);
      const pre = g(1.3);
      const drive = new WaveShaperNode(ctx, { curve: driveCurve(1.6), oversample: "2x" });
      const out = g(0.8);
      link(input, mono); link(mono, wow); link(wow, hp); link(hp, mid); link(mid, pre);
      link(pre, drive); link(drive, lp1); link(lp1, lp2); link(lp2, out); link(out, wet);
      const crackle = crackleSource(ctx);
      const crackleHP = biquad(ctx, "highpass", 900, 0.7);
      const crackleGain = g(0.05);
      link(crackle, crackleHP); link(crackleHP, crackleGain); link(crackleGain, wet);
      const hiss = noiseSource(ctx);
      const hissBP = biquad(ctx, "bandpass", 3500, 0.6);
      const hissGain = g(0.006);
      link(hiss, hissBP); link(hissBP, hissGain); link(hissGain, wet);
    }
  },

  // Radio / phone: mono, narrow mid band, nasal peak, overdriven speaker, hiss.
  radio: {
    dryOn: 0,
    build(ctx, input, wet, irs, link, g) {
      const mono = new GainNode(ctx, { gain: 1, channelCount: 1, channelCountMode: "explicit", channelInterpretation: "speakers" });
      const hp1 = biquad(ctx, "highpass", 380, 0.9);
      const hp2 = biquad(ctx, "highpass", 300, 0.6);
      const peak = biquad(ctx, "peaking", 1600, 1.2, 7);
      const pre = g(1.8);
      const drive = new WaveShaperNode(ctx, { curve: driveCurve(2.5), oversample: "2x" });
      const lp1 = biquad(ctx, "lowpass", 3400, 0.9);
      const lp2 = biquad(ctx, "lowpass", 3800, 0.6);
      const comp = new DynamicsCompressorNode(ctx, { threshold: -24, knee: 6, ratio: 6, attack: 0.004, release: 0.15 });
      const out = g(0.75);
      link(input, mono); link(mono, hp1); link(hp1, hp2); link(hp2, peak); link(peak, pre);
      link(pre, drive); link(drive, lp1); link(lp1, lp2); link(lp2, comp); link(comp, out); link(out, wet);
      const hiss = noiseSource(ctx);
      const hissBP = biquad(ctx, "bandpass", 2500, 0.7);
      const hissGain = g(0.012);
      link(hiss, hissBP); link(hissBP, hissGain); link(hissGain, wet);
    }
  },

  // Deafened by a blast: world muffled and quiet, high ringing in the ears.
  deafened: {
    dryOn: 0,
    build(ctx, input, wet, irs, link, g) {
      const lp1 = biquad(ctx, "lowpass", 300, 0.7);
      const lp2 = biquad(ctx, "lowpass", 450, 0.5);
      const direct = g(0.3);
      link(input, lp1); link(lp1, lp2); link(lp2, direct); link(direct, wet);
      const ring = new OscillatorNode(ctx, { type: "sine", frequency: 3900 });
      const ringGain = g(0.03);
      lfo(ctx, ringGain.gain, { rate: 0.23, depth: 0.008 }); // the ringing breathes a little
      lfo(ctx, ring.frequency, { rate: 0.11, depth: 25 });
      ring.start();
      link(ring, ringGain); link(ringGain, wet);
    }
  }
};

/* -------------------------------------------- */
/*  FilterRack                                   */
/* -------------------------------------------- */

/**
 * A GainNode used as the rack input. Foundry's Sound pipeline calls connect()/disconnect()
 * on it; we redirect those to the rack's output so the internal graph survives replays.
 * Each stage:  in ─┬─ dry ────────────────────┬─ next stage
 *                  └─ tap ─ [process] ─ wet ──┘
 * The tap is only connected while the stage is on or fading (saves CPU on idle reverbs).
 * Toggling a filter only ramps that stage's dry/wet gains.
 */
class FilterRack extends GainNode {
  constructor(ctx, sound = null) {
    super(ctx, { gain: 1 });
    this.sound = sound;
    const irs = getImpulses(ctx);
    const g = v => new GainNode(ctx, { gain: v });
    const link = (a, b) => nativeConnect.call(a, b);
    this.stages = {};
    let node = this;
    for (const [key, def] of Object.entries(STAGES)) {
      const dry = g(1), wet = g(0), next = g(1), tap = g(1);
      link(node, dry); link(dry, next); link(wet, next);
      def.build(ctx, tap, wet, irs, link, g);
      this.stages[key] = { dry, wet, tap, from: node, dryOn: def.dryOn, tapped: false, timer: null };
      node = next;
    }
    this.out = node;
    this.rate = 1;
    if (sound) sound.addEventListener("play", () => this.#applyRate(0));
  }

  /** Foundry pipeline: "connect the effect to the next node" -> connect our output. */
  connect(destination, ...args) {
    return nativeConnect.call(this.out, destination, ...args);
  }

  /** Foundry pipeline teardown: only detach our output, keep the internal graph. */
  disconnect(...args) {
    return nativeDisconnect.call(this.out, ...args);
  }

  /**
   * Move to a filter state.
   * @param {Record<string, boolean>} state
   * @param {number} seconds  0 = jump
   */
  setState(state, seconds = FADE_SECONDS) {
    const prev = this.state ?? {};
    for (const [key, st] of Object.entries(this.stages)) {
      const on = !!state[key];
      if (this.state && (on === !!prev[key]) && seconds > 0) continue; // unchanged stage
      this.#setTap(st, key, on, seconds);
      // Dry follows a dB-linear curve: clarity comes and goes evenly to the ear
      // (a linear amplitude ramp brings the clean sound back within ~0.5 s).
      this.#ramp(st.dry.gain, on ? st.dryOn : 1, seconds, "db");
      this.#ramp(st.wet.gain, on ? 1 : 0, seconds, "power");
    }
    this.state = { ...state };
    this.rate = state.slowMo ? SLOWMO_RATE : 1;
    this.#applyRate(seconds);
  }

  /** Connect a stage's processing branch now, or disconnect it once its fade-out is over. */
  #setTap(st, key, on, seconds) {
    clearTimeout(st.timer);
    st.timer = null;
    if (on) {
      if (!st.tapped) { nativeConnect.call(st.from, st.tap); st.tapped = true; }
      return;
    }
    if (!st.tapped) return;
    const cut = () => {
      if (this.state?.[key] || !st.tapped) return;
      try { nativeDisconnect.call(st.from, st.tap); } catch (err) { /* already gone */ }
      st.tapped = false;
    };
    if (seconds <= 0) { st.tapped && (nativeDisconnect.call(st.from, st.tap), st.tapped = false); return; }
    st.timer = setTimeout(cut, (seconds + 0.5) * 1000);
  }

  /** Slow motion: ramp the playback rate of the live source (pitch drops with it, like tape). */
  #applyRate(seconds) {
    const sound = this.sound;
    if (!sound) return;
    const target = this.rate;
    const src = sound.sourceNode;
    if (src instanceof AudioBufferSourceNode) {
      const p = src.playbackRate;
      const now = this.context.currentTime;
      if (typeof p.cancelAndHoldAtTime === "function") p.cancelAndHoldAtTime(now);
      else p.cancelScheduledValues(now);
      if (seconds <= 0 || Math.abs(p.value - target) < 1e-3) p.setValueAtTime(target, now);
      else p.linearRampToValueAtTime(target, now + seconds);
      return;
    }
    const el = sound.element;
    if (!el) return;
    el.preservesPitch = false;
    clearInterval(this._rateTimer);
    const from = el.playbackRate;
    if (seconds <= 0 || Math.abs(from - target) < 1e-3) { el.playbackRate = target; return; }
    const t0 = performance.now();
    this._rateTimer = setInterval(() => {
      const t = Math.min(1, (performance.now() - t0) / (seconds * 1000));
      el.playbackRate = from + (target - from) * t;
      if (t >= 1) clearInterval(this._rateTimer);
    }, 40);
  }

  /**
   * Ramp an AudioParam from its current value to target along a perceptual curve.
   * @param {"db"|"power"} shape  db = linear in decibels (floor -60 dB); power = equal-power (sin/cos)
   */
  #ramp(param, target, seconds, shape) {
    const now = this.context.currentTime;
    if (typeof param.cancelAndHoldAtTime === "function") param.cancelAndHoldAtTime(now);
    else param.cancelScheduledValues(now);
    const from = param.value;
    if (seconds <= 0 || Math.abs(from - target) < 1e-4) {
      param.setValueAtTime(target, now);
      return;
    }
    const N = 128;
    const curve = new Float32Array(N);
    const FLOOR = 0.001; // -60 dB
    for (let i = 0; i < N; i++) {
      const t = i / (N - 1);
      if (shape === "db") {
        const a = 20 * Math.log10(Math.max(from, FLOOR));
        const b = 20 * Math.log10(Math.max(target, FLOOR));
        curve[i] = 10 ** ((a + (b - a) * t) / 20);
      } else {
        const w = Math.sin(t * Math.PI / 2);
        curve[i] = Math.sqrt(Math.max(0, (from ** 2) * (1 - w * w) + (target ** 2) * w * w));
      }
    }
    curve[0] = from;
    curve[N - 1] = (shape === "db" && target < FLOOR) ? FLOOR : target;
    const start = now + 0.005;
    param.setValueCurveAtTime(curve, start, seconds);
    // Land exactly on target (e.g. true silence instead of -60 dB)
    param.setValueAtTime(target, start + seconds + 0.001);
  }
}

/* -------------------------------------------- */
/*  State                                        */
/* -------------------------------------------- */

function docFlag(doc, key) {
  return !!doc?.getFlag(MODULE_ID, key);
}

function ownFilters(doc) {
  return Object.keys(FILTERS).filter(k => docFlag(doc, k));
}

/** Effective state of a PlaylistSound: its own flag OR its playlist's flag. */
function effectiveState(ps) {
  const out = {};
  for (const key of Object.keys(FILTERS)) out[key] = docFlag(ps, key) || docFlag(ps.parent, key);
  return out;
}

function sameState(a, b) {
  return !!a && Object.keys(FILTERS).every(k => !!a[k] === !!b[k]);
}

function getRack(sound) {
  return sound?.effects?.find(e => e instanceof FilterRack);
}

/** Make sure a Sound carries a rack, and drive it to the document's state. */
function applyTo(ps, { instant = false } = {}) {
  const sound = ps?.sound;
  if (!sound?.context) return;
  let rack = getRack(sound);
  const state = effectiveState(ps);
  if (!rack) {
    rack = new FilterRack(sound.context, sound);
    rack.setState(state, 0);
    sound.effects.push(rack);
    // Rebuild the live pipeline only if the sound is currently playing.
    if (sound.playing) sound.applyEffects();
    return;
  }
  if (sameState(rack.state, state)) return;
  rack.setState(state, instant ? 0 : FADE_SECONDS);
}

function applyToPlaylist(playlist, opts) {
  for (const ps of playlist.sounds) applyTo(ps, opts);
}

/** Remove all of this module's flags from a document in one update. */
function clearFilters(doc) {
  const keys = ownFilters(doc);
  if (!keys.length) return;
  const del = globalThis._del;
  const flags = {};
  for (const k of keys) {
    if (del) flags[k] = del;
    else flags[`-=${k}`] = null; // v13
  }
  return doc.update({ flags: { [MODULE_ID]: flags } });
}

/* -------------------------------------------- */
/*  Context menu: "Filters >" flyout             */
/* -------------------------------------------- */

function filterName(key) {
  return game.i18n.localize(`MSF.Filter.${key}`);
}

const playlistFromLi = li => {
  const el = li?.[0] ?? li;
  const id = el?.closest?.("[data-entry-id]")?.dataset.entryId;
  return game.playlists.get(id);
};
const soundFromLi = li => {
  const el = li?.[0] ?? li;
  const { playlistId, soundId } = el?.closest?.("[data-sound-id]")?.dataset ?? {};
  return game.playlists.get(playlistId)?.sounds.get(soundId);
};

let openFlyout = null;

function closeFlyout() {
  if (!openFlyout) return;
  clearInterval(openFlyout.watch);
  clearTimeout(openFlyout.hideTimer);
  openFlyout.el.remove();
  openFlyout = null;
}

/** Build the toggle rows for a document. */
function renderFlyoutItems(fly, doc, forSound) {
  const rows = Object.entries(FILTERS).map(([key, { icon }]) => {
    const own = docFlag(doc, key);
    const inherited = forSound && !own && docFlag(doc.parent, key);
    const checked = own || inherited;
    const box = checked ? "fa-solid fa-square-check" : "fa-regular fa-square";
    const tip = inherited ? ` data-tooltip="${game.i18n.localize("MSF.FromPlaylist")}"` : "";
    return `<li class="msf-item${checked ? " msf-on" : ""}${inherited ? " msf-inherited" : ""}" data-key="${key}"${tip}>
      <i class="${box} fa-fw msf-box"></i><i class="${icon} fa-fw"></i><span>${filterName(key)}</span></li>`;
  });
  fly.innerHTML = `<ol>${rows.join("")}</ol>`;
}

/** Copy the look of Foundry's context menu onto the flyout so it matches any theme. */
function styleLike(fly, nav) {
  const cs = getComputedStyle(nav);
  for (const p of ["backgroundColor", "backgroundImage", "border", "borderRadius", "boxShadow", "color", "fontFamily", "fontSize"]) {
    fly.style[p] = cs[p];
  }
  const item = nav.querySelector(".context-item");
  if (item) {
    const ics = getComputedStyle(item);
    fly.style.setProperty("--msf-item-padding", ics.padding);
    fly.style.setProperty("--msf-item-line", ics.lineHeight);
  }
  if (!fly.style.backgroundColor || fly.style.backgroundColor === "rgba(0, 0, 0, 0)") fly.style.backgroundColor = "#0b0a13";
}

function positionFlyout(fly, anchor) {
  const r = anchor.getBoundingClientRect();
  const w = fly.offsetWidth, h = fly.offsetHeight;
  const vw = window.innerWidth, vh = window.innerHeight;
  let left = r.left - w - 2;                 // prefer opening to the left (sidebar sits on the right)
  if (left < 4) left = Math.min(r.right + 2, vw - w - 4);
  let top = Math.min(r.top - 4, vh - h - 4);
  fly.style.left = `${Math.max(4, left)}px`;
  fly.style.top = `${Math.max(4, top)}px`;
}

function showFlyout(anchor, target, resolveDoc, forSound) {
  if (openFlyout?.anchor === anchor) { clearTimeout(openFlyout.hideTimer); return; }
  closeFlyout();
  const doc = resolveDoc(target);
  if (!doc) return;
  const fly = document.createElement("nav");
  fly.className = "msf-flyout";
  renderFlyoutItems(fly, doc, forSound);
  document.body.append(fly);
  const nav = anchor.closest("#context-menu");
  if (nav) styleLike(fly, nav);
  positionFlyout(fly, anchor);

  const state = { el: fly, anchor, hideTimer: null, watch: null };
  openFlyout = state;
  const scheduleHide = () => {
    clearTimeout(state.hideTimer);
    state.hideTimer = setTimeout(() => { if (openFlyout === state) closeFlyout(); }, 300);
  };
  const cancelHide = () => clearTimeout(state.hideTimer);
  anchor.addEventListener("mouseleave", scheduleHide);
  anchor.addEventListener("mouseenter", cancelHide);
  fly.addEventListener("mouseleave", scheduleHide);
  fly.addEventListener("mouseenter", cancelHide);
  fly.addEventListener("contextmenu", ev => { ev.preventDefault(); ev.stopPropagation(); });
  fly.addEventListener("click", async ev => {
    // Keep the context menu open: Foundry closes it on any document click.
    ev.preventDefault();
    ev.stopPropagation();
    const row = ev.target.closest(".msf-item");
    if (!row || row.classList.contains("msf-inherited")) return;
    const key = row.dataset.key;
    const live = resolveDoc(target) ?? doc;
    if (docFlag(live, key)) await live.unsetFlag(MODULE_ID, key);
    else await live.setFlag(MODULE_ID, key, true);
    if (openFlyout === state) renderFlyoutItems(fly, resolveDoc(target) ?? live, forSound);
  });
  // Tear down together with the context menu.
  state.watch = setInterval(() => { if (!anchor.isConnected) closeFlyout(); }, 150);
}

/** Wire the "Filters" entry's element once Foundry has rendered it. */
function armAnchor(entry, target, resolveDoc, forSound, tries = 0) {
  const el = entry.element;
  if (!el?.isConnected) {
    if (tries < 30) requestAnimationFrame(() => armAnchor(entry, target, resolveDoc, forSound, tries + 1));
    return;
  }
  if (el.dataset.msfArmed) return;
  el.dataset.msfArmed = "1";
  el.classList.add("msf-anchor");
  const caret = document.createElement("i");
  caret.className = "fa-solid fa-caret-left msf-caret";
  caret.inert = true;
  el.prepend(caret);
  el.addEventListener("mouseenter", () => showFlyout(el, target, resolveDoc, forSound));
  // Click/tap opens the flyout instead of closing the menu.
  el.addEventListener("click", ev => {
    ev.preventDefault();
    ev.stopPropagation();
    showFlyout(el, target, resolveDoc, forSound);
  });
}

function menuEntries(resolveDoc, { forSound = false } = {}) {
  const anchorEntry = {
    label: "MSF.Menu",
    icon: "fa-solid fa-sliders",
    group: MODULE_ID,
    visible: li => {
      if (!game.user.isGM || !resolveDoc(li)) return false;
      const target = li?.[0] ?? li;
      requestAnimationFrame(() => armAnchor(anchorEntry, target, resolveDoc, forSound));
      return true;
    },
    onClick: () => {} // handled by the flyout; armAnchor stops the click before this runs
  };
  const clearEntry = {
    label: "MSF.DisableAll",
    icon: "fa-solid fa-ban",
    group: MODULE_ID,
    visible: li => game.user.isGM && ownFilters(resolveDoc(li)).length > 0,
    onClick: (event, li) => clearFilters(resolveDoc(li))
  };
  return [anchorEntry, clearEntry];
}

/* -------------------------------------------- */
/*  Directory badges                             */
/* -------------------------------------------- */

function badgeHTML(doc) {
  const on = Object.entries(FILTERS).filter(([k]) => docFlag(doc, k));
  if (!on.length) return null;
  const span = document.createElement("span");
  span.className = "msf-badges";
  span.innerHTML = on.map(([k, { icon }]) => `<i class="${icon}" data-tooltip="${filterName(k)}"></i>`).join("");
  return span;
}

function decorateDirectory(app, html) {
  const root = html instanceof HTMLElement ? html : html?.[0] ?? app.element;
  if (!root) return;
  root.querySelectorAll(".msf-badges").forEach(e => e.remove());
  for (const pl of game.playlists) {
    const header = root.querySelector(`.playlist[data-entry-id="${pl.id}"] > header`);
    const b = badgeHTML(pl);
    if (header && b) (header.querySelector(".playlist-name, h4, .entry-name") ?? header).append(b);
    for (const ps of pl.sounds) {
      for (const li of root.querySelectorAll(`.sound[data-sound-id="${ps.id}"]`)) {
        const sb = badgeHTML(ps);
        if (sb) (li.querySelector(".sound-name, h4") ?? li).append(sb);
      }
    }
  }
}

/* -------------------------------------------- */
/*  Hooks                                        */
/* -------------------------------------------- */

Hooks.once("init", () => {
  // Attach a rack to every PlaylistSound's Sound at creation time.
  const PS = CONFIG.PlaylistSound.documentClass;
  const original = PS.prototype._createSound;
  PS.prototype._createSound = function (...args) {
    const sound = original.apply(this, args);
    try {
      if (sound?.context && !getRack(sound)) {
        const rack = new FilterRack(sound.context, sound);
        rack.setState(effectiveState(this), 0);
        sound.effects.push(rack);
      }
    } catch (err) { console.error(`${MODULE_ID} | rack creation failed`, err); }
    return sound;
  };

  game.modules.get(MODULE_ID).api = { FilterRack, FILTERS, applyTo, effectiveState, clearFilters, FADE_SECONDS };
});

Hooks.on("getPlaylistContextOptions", (app, options) => {
  options.push(...menuEntries(playlistFromLi));
});

Hooks.on("getPlaylistSoundContextOptions", (app, options) => {
  options.push(...menuEntries(soundFromLi, { forSound: true }));
});

Hooks.on("updatePlaylist", (playlist, change) => {
  if (!("flags" in change)) return;
  applyToPlaylist(playlist);
  ui.playlists?.render();
});

Hooks.on("updatePlaylistSound", (ps, change) => {
  if (!("flags" in change)) return;
  applyTo(ps);
  ui.playlists?.render();
});

Hooks.once("ready", () => {
  for (const pl of game.playlists) applyToPlaylist(pl, { instant: true });
});

Hooks.on("renderPlaylistDirectory", decorateDirectory);
Hooks.on("closeContextMenu", closeFlyout);
