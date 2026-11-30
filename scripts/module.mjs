/**
 * Moinen's Sound Filters
 * Right-click a playlist or a playlist sound -> "Filters >" flyout with toggles, plus "Disable filters".
 * A bar at the bottom of the Playlists tab sets filters for everything at once.
 * State lives in document flags (playlist / sound) and a world setting (everything),
 * so every client hears the same thing.
 * Each Sound gets one persistent FilterRack node in its effects pipeline. A stage's processing
 * graph is only built while that filter is on (or fading out); toggling ramps gains over 3 s.
 */
const MODULE_ID = "moinens-sound-filters";
const FADE_SECONDS = 3;
const SLOWMO_RATE = 0.72;        // playback rate at 100 % intensity
const INTENSITY_SECONDS = 0.6;   // glide when only the intensity of a running filter changes

/** 0/false/undefined -> 0, true -> 1, numbers clamped to 0..1. */
function amountOf(v) {
  if (v === true) return 1;
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0;
}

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

const nativeConnect = AudioNode.prototype.connect;
const nativeDisconnect = AudioNode.prototype.disconnect;

/* -------------------------------------------- */
/*  Impulse responses (lazy, cached per context) */
/* -------------------------------------------- */

const IR_SPECS = {
  cave: { seconds: 5, rt60: 4.2, damping: 0.85, predelay: 0.02,
    early: [[0.041, 0.6], [0.067, 0.45], [0.093, 0.4], [0.131, 0.3], [0.187, 0.25]] },
  cathedral: { seconds: 5, rt60: 4.5, damping: 0.35, predelay: 0.06,
    early: [[0.071, 0.35], [0.113, 0.3], [0.162, 0.25], [0.231, 0.2]] },
  hall: { seconds: 2.2, rt60: 1.8, damping: 0.5, predelay: 0.03,
    early: [[0.05, 0.3], [0.09, 0.2]] },
  outdoor: { seconds: 2.5, rt60: 1.8, damping: 0.7, predelay: 0.03,
    early: [[0.092, 0.3], [0.171, 0.2], [0.26, 0.12]] },
  water: { seconds: 2, rt60: 1.6, damping: 0.95, predelay: 0.01,
    early: [[0.023, 0.3], [0.051, 0.25]] },
  room: { seconds: 0.6, rt60: 0.45, damping: 0.6,
    early: [[0.007, 0.5], [0.013, 0.35], [0.021, 0.25]] }
};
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

function getImpulse(ctx, name) {
  let irs = IR_CACHE.get(ctx);
  if (!irs) IR_CACHE.set(ctx, irs = {});
  return irs[name] ??= makeImpulse(ctx, IR_SPECS[name]);
}

/** Soft-clip curve (tanh). */
function driveCurve(amount = 3, n = 2048) {
  const c = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const x = (i / (n - 1)) * 2 - 1;
    c[i] = Math.tanh(amount * x) / Math.tanh(amount);
  }
  return c;
}

const BUFFER_CACHE = new WeakMap(); // context -> {noise, crackle}

function sharedBuffer(ctx, name, make) {
  let c = BUFFER_CACHE.get(ctx);
  if (!c) BUFFER_CACHE.set(ctx, c = {});
  return c[name] ??= make();
}

function noiseBuffer(ctx) {
  return sharedBuffer(ctx, "noise", () => {
    const buf = ctx.createBuffer(1, Math.floor(ctx.sampleRate * 2), ctx.sampleRate);
    const d = buf.getChannelData(0);
    for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
    return buf;
  });
}

/** Vinyl crackle: sparse clicks and pops of random size; long, so the loop is not obvious. */
function crackleBuffer(ctx) {
  return sharedBuffer(ctx, "crackle", () => {
    const rate = ctx.sampleRate;
    const seconds = 17;
    const buf = ctx.createBuffer(1, Math.floor(rate * seconds), rate);
    const d = buf.getChannelData(0);
    const clicks = Math.floor(seconds * 18);
    for (let c = 0; c < clicks; c++) {
      const at = Math.floor(Math.random() * (d.length - 200));
      const big = Math.random() < 0.06;
      const amp = (big ? 0.9 : 0.25 + Math.random() * 0.35) * (Math.random() < 0.5 ? -1 : 1);
      const len = big ? 60 + Math.random() * 80 : 4 + Math.random() * 14;
      for (let i = 0; i < len; i++) d[at + i] += amp * Math.exp(-i / (len / 4)) * (i % 2 ? -0.6 : 1);
    }
    return buf;
  });
}

/* -------------------------------------------- */
/*  Stage builder                                */
/* -------------------------------------------- */

/** Creates nodes for one stage and remembers them, so the stage can be torn down completely. */
class StageBuilder {
  constructor(ctx) {
    this.ctx = ctx;
    this.nodes = [];
    this.sources = [];
  }
  #keep(n) { this.nodes.push(n); return n; }
  #source(n, offset = 0) { this.#keep(n); this.sources.push(n); n.start(0, offset); return n; }
  link(a, b) { nativeConnect.call(a, b); }
  g(v) { return this.#keep(new GainNode(this.ctx, { gain: v })); }
  mono() { return this.#keep(new GainNode(this.ctx, { gain: 1, channelCount: 1, channelCountMode: "explicit", channelInterpretation: "speakers" })); }
  biquad(type, frequency, Q = 0.7, gain = 0) { return this.#keep(new BiquadFilterNode(this.ctx, { type, frequency, Q, gain })); }
  delay(delayTime, maxDelayTime) { return this.#keep(new DelayNode(this.ctx, { delayTime, maxDelayTime })); }
  /** Mono in, stereo IR out: half the cost of a true-stereo convolution, no audible loss for a reverb send. */
  conv(ir) {
    return this.#keep(new ConvolverNode(this.ctx, {
      buffer: getImpulse(this.ctx, ir), channelCount: 1, channelCountMode: "explicit", channelInterpretation: "speakers"
    }));
  }
  shaper(amount) { return this.#keep(new WaveShaperNode(this.ctx, { curve: driveCurve(amount), oversample: "2x" })); }
  comp(o) { return this.#keep(new DynamicsCompressorNode(this.ctx, o)); }
  osc(type, frequency) { return this.#source(new OscillatorNode(this.ctx, { type, frequency })); }
  /** Sine LFO added onto an AudioParam: param = base + depth * sin. */
  lfo(param, { rate, depth }) {
    const amp = this.g(depth);
    this.link(this.osc("sine", rate), amp);
    nativeConnect.call(amp, param);
  }
  loop(buffer) {
    const src = new AudioBufferSourceNode(this.ctx, { buffer, loop: true });
    return this.#source(src, Math.random() * buffer.duration);
  }
  /** Stop every source and detach every node of this stage. */
  destroy() {
    for (const s of this.sources) { try { s.stop(); } catch { /* not started */ } }
    for (const n of this.nodes) { try { nativeDisconnect.call(n); } catch { /* ignore */ } }
    this.nodes.length = this.sources.length = 0;
  }
}

/**
 * Stage recipes: build(b, input, out) wires input -> ... -> out with StageBuilder b.
 * `dryOn` = dry level kept while the filter is on (0 = fully replaced).
 * Order here = order in the chain: the medium first, then the space, then the listener.
 */
const STAGES = {
  // Muffled, wobbling, dark and boomy: everything heard through water.
  underwater: {
    dryOn: 0,
    build(b, input, out) {
      const wobble = b.delay(0.02, 0.1);
      b.lfo(wobble.delayTime, { rate: 0.35, depth: 0.006 }); // slow pitch wobble
      const lp1 = b.biquad("lowpass", 550, 1.6);
      const lp2 = b.biquad("lowpass", 900, 0.5);
      b.lfo(lp1.frequency, { rate: 0.17, depth: 160 }); // swaying muffle
      const bass = b.biquad("lowshelf", 150, 0.7, 4);
      const direct = b.g(0.6);
      const conv = b.conv("water");
      const verb = b.g(0.45);
      b.link(input, wobble); b.link(wobble, lp1); b.link(lp1, lp2); b.link(lp2, bass);
      b.link(bass, direct); b.link(direct, out);
      b.link(bass, conv); b.link(conv, verb); b.link(verb, out);
    }
  },

  // Big stone space: long dark reverb + slap-back echoes off far walls.
  cave: {
    dryOn: 0.55,
    build(b, input, out) {
      const hp = b.biquad("highpass", 120);
      const conv = b.conv("cave");
      const verb = b.g(0.75);
      b.link(input, hp); b.link(hp, conv); b.link(conv, verb); b.link(verb, out);
      const delay = b.delay(0.42, 2);
      const lp = b.biquad("lowpass", 2200, 0.5);
      const fb = b.g(0.4);
      const echo = b.g(0.32);
      b.link(hp, delay); b.link(delay, lp); b.link(lp, fb); b.link(fb, delay);
      b.link(lp, echo); b.link(echo, out);
      b.link(echo, conv); // echoes smear into the cave
    }
  },

  // Huge bright stone hall: very long, airy reverb, the sound stays clear.
  cathedral: {
    dryOn: 0.7,
    build(b, input, out) {
      const hp = b.biquad("highpass", 180);
      const air = b.biquad("highshelf", 6000, 0.7, 2);
      const conv = b.conv("cathedral");
      const verb = b.g(0.85);
      b.link(input, hp); b.link(hp, air); b.link(air, conv); b.link(conv, verb); b.link(verb, out);
    }
  },

  // Far away down the street: quiet, thin, highs gone, mostly reflections.
  distant: {
    dryOn: 0,
    build(b, input, out) {
      const hp = b.biquad("highpass", 160);
      const lp1 = b.biquad("lowpass", 1800, 0.5);
      const lp2 = b.biquad("lowpass", 2600, 0.5);
      const direct = b.g(0.32);
      const conv = b.conv("outdoor");
      const verb = b.g(0.5);
      b.link(input, hp); b.link(hp, lp1); b.link(lp1, lp2);
      b.link(lp2, direct); b.link(direct, out);
      b.link(lp2, conv); b.link(conv, verb); b.link(verb, out);
    }
  },

  // Music through a wall: bass thump, highs gone, a bit of small-room ring.
  otherRoom: {
    dryOn: 0,
    build(b, input, out) {
      const hp = b.biquad("highpass", 45);
      const shelf = b.biquad("lowshelf", 120, 0.7, 6);
      const lp1 = b.biquad("lowpass", 420, 0.8);
      const lp2 = b.biquad("lowpass", 520, 0.6);
      const direct = b.g(0.65);
      const conv = b.conv("room");
      const verb = b.g(0.3);
      b.link(input, hp); b.link(hp, shelf); b.link(shelf, lp1); b.link(lp1, lp2);
      b.link(lp2, direct); b.link(direct, out);
      b.link(lp2, conv); b.link(conv, verb); b.link(verb, out);
    }
  },

  // Slow motion: the tape slows down (playback rate, handled by the rack) and the world gets dreamy.
  slowMo: {
    dryOn: 0.45,
    build(b, input, out) {
      const lp = b.biquad("lowpass", 4500, 0.5);
      const warm = b.biquad("lowshelf", 200, 0.7, 3);
      const conv = b.conv("hall");
      const verb = b.g(0.4);
      const direct = b.g(0.55);
      b.link(input, lp); b.link(lp, warm);
      b.link(warm, direct); b.link(direct, out);
      b.link(warm, conv); b.link(conv, verb); b.link(verb, out);
    }
  },

  // Old gramophone record: mono, narrow band, slight wow, warm overdrive, crackle and hiss.
  oldRecord: {
    dryOn: 0,
    build(b, input, out) {
      const mono = b.mono();
      const wow = b.delay(0.012, 0.05);
      b.lfo(wow.delayTime, { rate: 0.55, depth: 0.0011 });
      const hp = b.biquad("highpass", 140, 0.8);
      const lp1 = b.biquad("lowpass", 4800, 0.8);
      const lp2 = b.biquad("lowpass", 5600, 0.6);
      const mid = b.biquad("peaking", 1200, 0.9, 3);
      const pre = b.g(1.3);
      const drive = b.shaper(1.6);
      const level = b.g(0.75);
      b.link(input, mono); b.link(mono, wow); b.link(wow, hp); b.link(hp, mid); b.link(mid, pre);
      b.link(pre, drive); b.link(drive, lp1); b.link(lp1, lp2); b.link(lp2, level); b.link(level, out);
      const crackle = b.loop(crackleBuffer(b.ctx));
      const crackleHP = b.biquad("highpass", 900, 0.7);
      const crackleGain = b.g(0.05);
      b.link(crackle, crackleHP); b.link(crackleHP, crackleGain); b.link(crackleGain, out);
      const hiss = b.loop(noiseBuffer(b.ctx));
      const hissBP = b.biquad("bandpass", 3500, 0.6);
      const hissGain = b.g(0.006);
      b.link(hiss, hissBP); b.link(hissBP, hissGain); b.link(hissGain, out);
    }
  },

  // Radio / phone: mono, narrow mid band, nasal peak, overdriven speaker, hiss.
  radio: {
    dryOn: 0,
    build(b, input, out) {
      const mono = b.mono();
      const hp1 = b.biquad("highpass", 380, 0.9);
      const hp2 = b.biquad("highpass", 300, 0.6);
      const peak = b.biquad("peaking", 1600, 1.2, 7);
      const pre = b.g(1.8);
      const drive = b.shaper(2.5);
      const lp1 = b.biquad("lowpass", 3400, 0.9);
      const lp2 = b.biquad("lowpass", 3800, 0.6);
      const comp = b.comp({ threshold: -24, knee: 6, ratio: 6, attack: 0.004, release: 0.15 });
      const level = b.g(0.7);
      b.link(input, mono); b.link(mono, hp1); b.link(hp1, hp2); b.link(hp2, peak); b.link(peak, pre);
      b.link(pre, drive); b.link(drive, lp1); b.link(lp1, lp2); b.link(lp2, comp); b.link(comp, level); b.link(level, out);
      const hiss = b.loop(noiseBuffer(b.ctx));
      const hissBP = b.biquad("bandpass", 2500, 0.7);
      const hissGain = b.g(0.012);
      b.link(hiss, hissBP); b.link(hissBP, hissGain); b.link(hissGain, out);
    }
  },

  // Deafened by a blast: world muffled and quiet, high ringing in the ears.
  deafened: {
    dryOn: 0,
    build(b, input, out) {
      const lp1 = b.biquad("lowpass", 300, 0.7);
      const lp2 = b.biquad("lowpass", 450, 0.5);
      const direct = b.g(0.3);
      b.link(input, lp1); b.link(lp1, lp2); b.link(lp2, direct); b.link(direct, out);
      const ring = b.osc("sine", 3900);
      const ringGain = b.g(0.03);
      b.lfo(ringGain.gain, { rate: 0.23, depth: 0.008 }); // the ringing breathes a little
      b.lfo(ring.frequency, { rate: 0.11, depth: 25 });
      b.link(ring, ringGain); b.link(ringGain, out);
    }
  }
};

/* -------------------------------------------- */
/*  FilterRack                                   */
/* -------------------------------------------- */

const LIMITER = { threshold: -3, knee: 3, ratio: 20, attack: 0.003, release: 0.15 };

/**
 * A GainNode used as the rack input. Foundry's Sound pipeline calls connect()/disconnect()
 * on it; we redirect those to the rack's output so the internal graph survives replays.
 * Each stage:  in ─┬─ dry ────────────────────────────────────┬─ next stage
 *                  └─ [process, built while on] ─ limiter ─ wet ┘
 */
class FilterRack extends GainNode {
  constructor(ctx, { sound = null, doc = null } = {}) {
    super(ctx, { gain: 1 });
    this.sound = sound;
    this.doc = doc;
    this.rate = 1;
    this.stages = {};
    let node = this;
    for (const [key, def] of Object.entries(STAGES)) {
      const dry = new GainNode(ctx, { gain: 1 });
      const wet = new GainNode(ctx, { gain: 0 });
      const next = new GainNode(ctx, { gain: 1 });
      nativeConnect.call(node, dry); nativeConnect.call(dry, next); nativeConnect.call(wet, next);
      this.stages[key] = { key, def, from: node, dry, wet, built: null, timer: null };
      node = next;
    }
    this.out = node;
    if (sound) this.#hookSound(sound);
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
   * @param {Record<string, number|boolean>} state  per filter: 0/false = off, 0..1 = intensity, true = 1
   * @param {number} seconds  0 = jump (switching on/off uses this; an intensity change while on is quicker)
   */
  setState(state, seconds = FADE_SECONDS) {
    const prev = this.state ?? {};
    const amounts = {};
    for (const [key, st] of Object.entries(this.stages)) {
      const amt = amountOf(state[key]);
      const was = amountOf(prev[key]);
      amounts[key] = amt;
      if (this.state && Math.abs(amt - was) < 1e-4 && seconds > 0) continue; // unchanged stage
      // Switching on/off: the full fade. Only the intensity of a running filter: a short glide.
      const secs = (seconds > 0 && amt > 0 && was > 0) ? INTENSITY_SECONDS : seconds;
      this.#setBuilt(st, amt > 0, secs);
      // Dry follows a dB-linear curve: clarity comes and goes evenly to the ear
      // (a linear amplitude ramp brings the clean sound back within ~0.5 s).
      this.#ramp(st.dry.gain, 1 - amt * (1 - st.def.dryOn), secs, "db");
      this.#ramp(st.wet.gain, amt, secs, "power");
      if (key === "slowMo") this._rateSeconds = secs;
    }
    this.state = amounts;
    const rate = 1 - amounts.slowMo * (1 - SLOWMO_RATE);
    if (Math.abs(rate - this.rate) > 1e-4 || seconds <= 0) {
      this.#setRate(rate, seconds <= 0 ? 0 : (this._rateSeconds ?? seconds));
    }
  }

  /** Free everything (Sound replaced or document deleted). */
  destroy() {
    for (const st of Object.values(this.stages)) {
      clearTimeout(st.timer);
      st.built?.destroy();
      st.built = null;
    }
    this.#cancelTimeouts();
    clearInterval(this._rateTimer);
    try { nativeDisconnect.call(this.out); } catch { /* ignore */ }
    this.destroyed = true;
  }

  /* -------------------------------------------- */
  /*  Stage graph lifetime                         */
  /* -------------------------------------------- */

  #setBuilt(st, on, seconds) {
    clearTimeout(st.timer);
    st.timer = null;
    if (on) {
      if (!st.built) {
        const b = new StageBuilder(this.context);
        const tap = b.g(1);
        const limiter = b.comp(LIMITER);
        st.def.build(b, tap, limiter);
        b.link(limiter, st.wet);
        nativeConnect.call(st.from, tap);
        b.tap = tap;
        st.built = b;
      }
      return;
    }
    if (!st.built) return;
    const free = () => {
      if (this.state?.[st.key] || !st.built) return;
      try { nativeDisconnect.call(st.from, st.built.tap); } catch { /* ignore */ }
      st.built.destroy();
      st.built = null;
    };
    if (seconds <= 0) free();
    else st.timer = setTimeout(free, (seconds + 0.5) * 1000);
  }

  /**
   * Ramp an AudioParam from its current value to target along a perceptual curve.
   * @param {"db"|"power"} shape  db = linear in decibels (floor -60 dB); power = equal-power (sin/cos)
   */
  #ramp(param, target, seconds, shape) {
    const now = this.context.currentTime;
    holdAt(param, now);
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
    try {
      param.setValueCurveAtTime(curve, start, seconds);
      param.setValueAtTime(target, start + seconds + 0.001); // land exactly (true silence, not -60 dB)
    } catch (err) {
      // Some engines reject overlapping automation: fall back to an exponential approach.
      param.cancelScheduledValues(now);
      param.setValueAtTime(from, now);
      param.setTargetAtTime(target, now, seconds / 4);
    }
  }

  /* -------------------------------------------- */
  /*  Slow motion: playback rate + Foundry timing  */
  /* -------------------------------------------- */

  /**
   * Foundry measures a sound's position with the context clock (assumes rate 1). We keep a
   * rate-integrated clock instead, so pause/resume, the progress bar and the end-of-track
   * fade-out stay right while slowed down.
   */
  #hookSound(sound) {
    const rack = this;
    const proto = Object.getPrototypeOf(sound);
    const nativeTime = findGetter(proto, "currentTime");
    const nativeSchedule = proto.schedule;
    if (nativeTime) {
      Object.defineProperty(sound, "currentTime", {
        configurable: true,
        get() {
          if (!this.playing) return undefined;
          if (this.pausedTime) return this.pausedTime;
          const pos = rack.#position();
          if (pos === null) return nativeTime.call(this);
          return Number.isFinite(this.duration) ? pos % this.duration : pos;
        }
      });
    }
    sound.schedule = function (fn, playbackTime) {
      if (rack.#isNormalSpeed()) return nativeSchedule.call(this, fn, playbackTime);
      return rack.#schedule(fn, playbackTime);
    };
    sound.addEventListener("play", () => {
      this.#resetClock();
      this.#applySourceRate(0);
      if (!this.#isNormalSpeed()) this.#rescheduleFadeOut();
    });
    sound.addEventListener("stop", () => this.#cancelTimeouts());
    sound.addEventListener("end", () => this.#cancelTimeouts());
  }

  #isNormalSpeed() {
    const c = this.clock;
    return !c || (c.r0 === 1 && c.r1 === 1);
  }

  /** Start a fresh clock at the sound's current (rate 1) position. */
  #resetClock() {
    const s = this.sound;
    const now = this.context.currentTime;
    const p0 = Number.isFinite(s?.startTime) ? Math.max(0, now - s.startTime) : 0;
    this.clock = { startTime: s?.startTime, t0: now, p0, r0: this.rate, r1: this.rate, t1: now };
  }

  #rateAt(t) {
    const c = this.clock;
    if (t >= c.t1 || c.t1 <= c.t0) return c.r1;
    return c.r0 + (c.r1 - c.r0) * ((t - c.t0) / (c.t1 - c.t0));
  }

  /** Track position in seconds (unwrapped), or null when no clock applies. */
  #position(t = this.context.currentTime) {
    const c = this.clock;
    if (!c || c.startTime !== this.sound?.startTime) return null; // a new play we have not seen yet
    if (t <= c.t1) return c.p0 + (t - c.t0) * (c.r0 + this.#rateAt(t)) / 2;
    return c.p0 + (c.t1 - c.t0) * (c.r0 + c.r1) / 2 + (t - c.t1) * c.r1;
  }

  #setRate(target, seconds) {
    const now = this.context.currentTime;
    if (this.sound?.playing) {
      if (!this.clock || this.clock.startTime !== this.sound.startTime) this.#resetClock();
      const p = this.#position(now);
      const r = this.#rateAt(now);
      this.clock = { startTime: this.sound.startTime, t0: now, p0: p, r0: r, r1: target, t1: now + Math.max(0, seconds) };
    }
    this.rate = target;
    if (this.clock && !this.sound?.playing) Object.assign(this.clock, { r0: target, r1: target });
    this.#applySourceRate(seconds);
    if (this.sound?.playing) this.#rescheduleFadeOut();
  }

  /** Ramp the live source's playback rate (pitch drops with it, like tape). */
  #applySourceRate(seconds) {
    const sound = this.sound;
    if (!sound) return;
    const target = this.rate;
    const src = sound.sourceNode;
    if (src instanceof AudioBufferSourceNode) {
      const p = src.playbackRate;
      const now = this.context.currentTime;
      holdAt(p, now);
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
    }, 16);
  }

  /** Our own Sound#schedule while the rate is not 1: wall-clock delay = track delay / rate. */
  #schedule(fn, playbackTime) {
    const sound = this.sound;
    const cur = sound.currentTime ?? 0;
    const dur = sound.duration;
    let pt = Number.isFinite(dur) ? Math.clamp(playbackTime, 0, dur) : playbackTime;
    if (sound.loop && Number.isFinite(dur) && dur > 0) while (pt < cur) pt += dur;
    const rate = Math.max(0.05, this.clock?.r1 ?? this.rate);
    const timeout = new foundry.audio.AudioTimeout(Math.max(0, (pt - cur) / rate * 1000), { context: this.context });
    this.timeouts ??= new Set();
    this.timeouts.add(timeout);
    // AudioTimeout#complete RESOLVES (not rejects) when cancelled: like Sound#schedule, check the flag,
    // or a cancelled end-of-track fade-out runs at once and silences the track.
    const promise = timeout.complete.then(() => (timeout.cancelled ? undefined : fn(sound))).catch(() => null)
      .finally(() => this.timeouts?.delete(timeout));
    promise.timeout = timeout;
    return promise;
  }

  /** Wall-clock seconds needed to play `trackSeconds` more of the track at the current rate ramp. */
  #wallSecondsFor(trackSeconds) {
    const c = this.clock;
    const now = this.context.currentTime;
    const rEnd = Math.max(0.05, c?.r1 ?? this.rate);
    if (!c || now >= c.t1) return trackSeconds / rEnd;
    const rNow = Math.max(0.05, this.#rateAt(now));
    const rampWall = c.t1 - now;
    const rampTrack = rampWall * (rNow + rEnd) / 2;
    if (trackSeconds <= rampTrack) return trackSeconds / ((rNow + rEnd) / 2);
    return rampWall + (trackSeconds - rampTrack) / rEnd;
  }

  #cancelTimeouts() {
    for (const t of this.timeouts ?? []) t.cancel();
    this.timeouts?.clear();
  }

  #rescheduleFadeOut() {
    const doc = this.doc;
    if (!doc?.playing || doc.repeat || doc.sound !== this.sound) return;
    // Already inside the end fade-out: re-fading with the full length would end the track at
    // a still-audible level. Fade from where we are so silence lands exactly on the last sample.
    const sound = this.sound;
    const fadeSec = (doc.fadeDuration ?? 0) / 1000;
    const pos = sound.currentTime;
    const left = Number.isFinite(sound.duration) && Number.isFinite(pos) ? sound.duration - pos : Infinity;
    if (fadeSec > 0 && left < fadeSec) {
      try {
        doc._cancelFadeOut?.();
        sound.fade(0, { duration: Math.max(50, this.#wallSecondsFor(left) * 1000) });
      } catch (err) { console.warn(`${MODULE_ID} | fade-out reschedule failed`, err); }
      return;
    }
    try { doc._scheduleFadeOut(); } catch (err) { console.warn(`${MODULE_ID} | fade-out reschedule failed`, err); }
  }
}

/** Freeze automation at `now` with an explicit anchor (a plain old setValueAtTime would make the next ramp start in the past). */
function holdAt(param, now) {
  if (typeof param.cancelAndHoldAtTime === "function") param.cancelAndHoldAtTime(now);
  else param.cancelScheduledValues(now);
  param.setValueAtTime(param.value, now);
}

function findGetter(proto, name) {
  for (let p = proto; p; p = Object.getPrototypeOf(p)) {
    const d = Object.getOwnPropertyDescriptor(p, name);
    if (d?.get) return d.get;
  }
  return null;
}

/* -------------------------------------------- */
/*  State                                        */
/* -------------------------------------------- */

function docFlag(doc, key) {
  return !!doc?.getFlag?.(MODULE_ID, key);
}

function ownFilters(doc) {
  return Object.keys(FILTERS).filter(k => docFlag(doc, k));
}

/**
 * The one place this module reads its settings (cleanup C6; S9 `settings.get` of
 * dev-shared/sync-primitives.md replaces it): an exception (e.g. before the setting is
 * registered) gives `fallback`.
 */
function readSetting(key, fallback) {
  try { return game.settings.get(MODULE_ID, key); } catch { return fallback; }
}

/** World-wide filters from the bottom bar (apply to every playlist sound). */
function globalState() {
  return readSetting("global", {}) ?? {};
}

function globalOn(key) {
  return !!globalState()[key];
}

/** Intensity (0..1) of a playlist's or sound's filters; default 100 %. */
function docIntensity(doc) {
  const v = doc?.getFlag?.(MODULE_ID, "intensity");
  return v === undefined || v === null ? 1 : amountOf(v);
}

/** Intensity (0..1) of the bottom bar's filters. */
function globalIntensity() {
  return amountOf(readSetting("globalIntensity", 1) ?? 1);
}

/** The bottom bar's state as per-filter amounts. */
function globalAmounts() {
  const g = globalState(), k = globalIntensity(), out = {};
  for (const key of Object.keys(FILTERS)) out[key] = g[key] ? k : 0;
  return out;
}

/**
 * Effective state of a PlaylistSound: per filter, the strongest of its sources
 * (bottom bar, its playlist, itself), each at that source's intensity.
 */
function effectiveState(ps) {
  const out = {};
  const g = globalAmounts();
  for (const key of Object.keys(FILTERS)) {
    out[key] = Math.max(
      g[key],
      docFlag(ps.parent, key) ? docIntensity(ps.parent) : 0,
      docFlag(ps, key) ? docIntensity(ps) : 0
    );
  }
  return out;
}

function sameState(a, b) {
  return !!a && Object.keys(FILTERS).every(k => Math.abs(amountOf(a[k]) - amountOf(b[k])) < 1e-4);
}

function getRack(sound) {
  return sound?.effects?.find?.(e => e instanceof FilterRack);
}

function attachRack(ps, sound) {
  const rack = new FilterRack(sound.context, { sound, doc: ps });
  rack.setState({}, 0);
  sound.effects.push(rack);
  return rack;
}

/** Make sure a Sound carries a rack, and drive it to the document's state. */
function applyTo(ps, { instant = false } = {}) {
  const sound = ps?.sound;
  if (!sound?.context) return;
  let rack = getRack(sound);
  if (!rack) {
    // Fallback (e.g. someone replaced the effects array): add a rack, then fade in.
    rack = attachRack(ps, sound);
    if (sound.playing) {
      sound.applyEffects();
      if (!ps.repeat) ps._scheduleFadeOut?.(); // applyEffects cancels scheduled events
    }
  }
  const state = effectiveState(ps);
  if (sameState(rack.state, state)) return;
  rack.setState(state, instant ? 0 : FADE_SECONDS);
}

function applyToPlaylist(playlist, opts) {
  for (const ps of playlist.sounds) applyTo(ps, opts);
}

function applyToAll(opts) {
  for (const pl of game.playlists) applyToPlaylist(pl, opts);
}

function destroyRackOf(ps) {
  const rack = getRack(ps?.sound);
  if (rack && !rack.destroyed) rack.destroy();
}

/*
 * The "global" setting is one world value: every write replaces the whole object.
 * Two GMs writing it from their own (stale) copies lose each other's toggles, so all
 * writes are operations run by ONE executor (the active GM), one at a time, each on a
 * fresh read. Operations are idempotent ("set key to X", "clear"), so a repeat is harmless.
 */
const GLOBAL_QUERY = `${MODULE_ID}.globalOp`;
const GLOBAL_QUERY_TIMEOUT = 5000;
let globalQueue = Promise.resolve();

/** Pure: the next "global" value after an operation ({clear:true} or {key, on}). */
function applyGlobalOp(current, op) {
  if (op?.clear) return {};
  const next = { ...(current ?? {}) };
  if (!(op?.key in FILTERS)) return next;
  if (op.on) next[op.key] = true;
  else delete next[op.key];
  return next;
}

/** Run an operation here: queued behind this page's earlier ones, on a fresh read. */
function runGlobalOp(op) {
  const run = async () => {
    const current = globalState();
    const next = applyGlobalOp(current, op);
    const same = Object.keys(FILTERS).every(k => !!current[k] === !!next[k]);
    if (same && Object.keys(current).length === Object.keys(next).length) return next;
    await game.settings.set(MODULE_ID, "global", next);
    return next;
  };
  const p = globalQueue.then(run, run);
  globalQueue = p.catch(() => {});
  return p;
}

/** Send an operation to the executor (the active GM); run it here when that is us. */
async function globalOp(op) {
  const gm = game.users?.activeGM;
  if (!gm || gm.isSelf) return runGlobalOp(op);
  try {
    return await gm.query(GLOBAL_QUERY, op, { timeout: GLOBAL_QUERY_TIMEOUT });
  } catch (err) {
    // Executor unreachable: write ourselves (still a fresh read; the op is idempotent).
    console.warn(`${MODULE_ID} | global op via active GM failed, writing locally`, err);
    return runGlobalOp(op);
  }
}

/** Set one bottom-bar filter to the intended value (never "toggle what I read"). */
async function setGlobal(key, on) {
  return globalOp({ key, on: !!on });
}

/** Turn every bottom-bar filter off. */
async function clearGlobal() {
  return globalOp({ clear: true });
}

function flagDeletion(keys) {
  const flags = {};
  for (const k of keys) flags[k] = _del;
  return { flags: { [MODULE_ID]: flags } };
}

/**
 * "Disable filters": on a playlist, clears the playlist and every sound in it;
 * on a sound, clears that sound's own filters.
 */
async function clearFilters(doc) {
  if (!doc) return;
  if (doc?.documentName === "Playlist") {
    const updates = doc.sounds.filter(s => ownFilters(s).length)
      .map(s => ({ _id: s.id, ...flagDeletion(ownFilters(s)) }));
    if (updates.length) await doc.updateEmbeddedDocuments("PlaylistSound", updates);
  }
  const keys = ownFilters(doc);
  if (keys.length) await doc.update(flagDeletion(keys));
}

function hasAnyFilters(doc) {
  if (ownFilters(doc).length) return true;
  return (doc?.documentName === "Playlist") && doc.sounds.some(s => ownFilters(s).length);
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
  try { openFlyout.el.hidePopover?.(); } catch { /* not shown */ }
  openFlyout.el.remove();
  openFlyout = null;
}

/** Build the toggle rows for a document. */
function renderFlyoutItems(fly, doc, forSound) {
  const rows = Object.entries(FILTERS).map(([key, { icon }]) => {
    const own = docFlag(doc, key);
    const fromGlobal = !own && globalOn(key);
    const fromPlaylist = forSound && !own && !fromGlobal && docFlag(doc.parent, key);
    const inherited = fromGlobal || fromPlaylist;
    const checked = own || inherited;
    const box = checked ? "fa-solid fa-square-check" : "fa-regular fa-square";
    const tipKey = fromGlobal ? "MSF.FromGlobal" : "MSF.FromPlaylist";
    const tip = inherited ? ` data-tooltip="${game.i18n.localize(tipKey)}"` : "";
    return `<li class="msf-item${checked ? " msf-on" : ""}${inherited ? " msf-inherited" : ""}" data-key="${key}"${tip}`
      + ` role="menuitemcheckbox" aria-checked="${checked}">`
      + `<i class="${box} fa-fw msf-box"></i><i class="${icon} fa-fw"></i><span>${filterName(key)}</span></li>`;
  });
  let list = fly.querySelector(":scope > ol");
  if (!list) {
    list = fly.ownerDocument.createElement("ol");
    fly.prepend(list);
    fly.append(intensityRow(fly.ownerDocument, docIntensity(doc)));
  } else if (!fly.classList.contains("msf-dragging")) {
    setIntensityRow(fly.querySelector(".msf-intensity"), docIntensity(doc));
  }
  list.innerHTML = rows.join("");
}

/** A labelled 5-100 % range slider (shared by the flyout and the bottom bar). */
function intensityRow(ownerDoc, value) {
  const row = ownerDoc.createElement("div");
  row.className = "msf-intensity";
  const label = game.i18n.localize("MSF.Intensity");
  row.innerHTML = `<i class="fa-solid fa-gauge-high fa-fw" data-tooltip="${label}"></i>`
    + `<input type="range" min="5" max="100" step="5" aria-label="${label}">`
    + `<span class="msf-pct"></span>`;
  setIntensityRow(row, value);
  row.querySelector("input").addEventListener("input", ev => {
    row.querySelector(".msf-pct").textContent = `${ev.target.value}%`;
  });
  return row;
}

function setIntensityRow(row, value) {
  if (!row) return;
  const pct = Math.round(amountOf(value) * 100);
  row.querySelector("input").value = String(pct);
  row.querySelector(".msf-pct").textContent = `${pct}%`;
}

/** Track dragging so re-renders and auto-hide leave the slider alone mid-drag. */
function trackDrag(container, onDrag) {
  const input = container.querySelector(".msf-intensity input");
  input?.addEventListener("pointerdown", () => {
    container.classList.add("msf-dragging");
    onDrag?.(true);
    const win = container.ownerDocument.defaultView;
    win.addEventListener("pointerup", () => {
      container.classList.remove("msf-dragging");
      onDrag?.(false);
    }, { once: true });
  });
}

/** Copy the look of Foundry's context menu onto the flyout so it matches any theme. */
function styleLike(fly, nav) {
  const win = nav.ownerDocument.defaultView;
  for (const c of nav.classList) if (c === "themed" || c.startsWith("theme-")) fly.classList.add(c);
  const cs = win.getComputedStyle(nav);
  for (const p of ["backgroundColor", "backgroundImage", "border", "borderRadius", "boxShadow", "color", "fontFamily", "fontSize"]) {
    fly.style[p] = cs[p];
  }
  const item = nav.querySelector(".context-item");
  if (item) {
    const ics = win.getComputedStyle(item);
    fly.style.setProperty("--msf-item-padding", ics.padding);
    fly.style.setProperty("--msf-item-line", ics.lineHeight);
  }
  if (!fly.style.backgroundColor || fly.style.backgroundColor === "rgba(0, 0, 0, 0)") fly.style.backgroundColor = "#0b0a13";
}

function positionFlyout(fly, anchor) {
  const win = anchor.ownerDocument.defaultView;
  const r = anchor.getBoundingClientRect();
  const nav = anchor.closest("#context-menu")?.getBoundingClientRect() ?? r;
  const w = fly.offsetWidth, h = fly.offsetHeight;
  const vw = win.innerWidth, vh = win.innerHeight;
  let left = nav.left - w - 2;                     // prefer the left side (the sidebar sits on the right)
  if (left < 4) left = Math.min(nav.right + 2, vw - w - 4);
  const top = Math.min(r.top - 4, vh - h - 4);
  fly.style.left = `${Math.max(4, left)}px`;
  fly.style.top = `${Math.max(4, top)}px`;
}

/** Re-draw the open flyout if it shows `doc` (or a sound of playlist `doc`). */
function refreshFlyout(doc) {
  if (!openFlyout) return;
  const shown = openFlyout.resolve();
  if (!shown) return closeFlyout();
  if (doc && shown !== doc && shown.parent !== doc) return;
  renderFlyoutItems(openFlyout.el, shown, openFlyout.forSound);
}

function showFlyout(anchor, target, resolveDoc, forSound) {
  if (openFlyout?.anchor === anchor) { clearTimeout(openFlyout.hideTimer); return; }
  closeFlyout();
  const doc = resolveDoc(target);
  if (!doc) return;
  const ownerDoc = anchor.ownerDocument;
  const fly = ownerDoc.createElement("nav");
  fly.className = "msf-flyout";
  fly.setAttribute("role", "menu");
  if ("popover" in fly) fly.popover = "manual"; // top layer, above Foundry's popover menu
  renderFlyoutItems(fly, doc, forSound);
  ownerDoc.body.append(fly);
  try { fly.showPopover?.(); } catch { /* old engine: z-index fallback */ }
  const nav = anchor.closest("#context-menu");
  if (nav) styleLike(fly, nav);
  positionFlyout(fly, anchor);

  const state = { el: fly, anchor, forSound, hideTimer: null, watch: null, busy: new Set(),
    resolve: () => resolveDoc(target) };
  openFlyout = state;
  const scheduleHide = () => {
    clearTimeout(state.hideTimer);
    state.hideTimer = setTimeout(() => {
      if (openFlyout !== state) return;
      if (fly.classList.contains("msf-dragging")) return scheduleHide(); // never close mid-drag
      closeFlyout();
    }, 300);
  };
  const cancelHide = () => clearTimeout(state.hideTimer);
  anchor.addEventListener("mouseleave", scheduleHide);
  anchor.addEventListener("mouseenter", cancelHide);
  fly.addEventListener("mouseleave", scheduleHide);
  fly.addEventListener("mouseenter", cancelHide);
  fly.addEventListener("contextmenu", ev => { ev.preventDefault(); ev.stopPropagation(); });
  trackDrag(fly);
  // Intensity: save when the slider is released (a single update, not one per pixel).
  fly.querySelector(".msf-intensity input").addEventListener("change", async ev => {
    const live = state.resolve();
    if (!live) return closeFlyout();
    try { await live.setFlag(MODULE_ID, "intensity", Number(ev.target.value) / 100); }
    catch (err) { console.error(`${MODULE_ID} | intensity failed`, err); }
  });
  fly.addEventListener("click", async ev => {
    // Keep the context menu open: Foundry closes it on any document click.
    ev.stopPropagation();
    if (ev.target.closest(".msf-intensity")) return; // let the slider work normally
    ev.preventDefault();
    const row = ev.target.closest(".msf-item");
    if (!row || row.classList.contains("msf-inherited")) return;
    const key = row.dataset.key;
    if (state.busy.has(key)) return; // a double click must not lose the second toggle state
    const live = state.resolve();
    if (!live) return closeFlyout();
    // Intended value = the opposite of what this row shows (a fresh read may already
    // carry another GM's change; toggling that would silently undo it).
    const want = !row.classList.contains("msf-on");
    state.busy.add(key);
    try {
      const has = docFlag(live, key);
      if (has && !want) await live.unsetFlag(MODULE_ID, key);
      else if (!has && want) await live.setFlag(MODULE_ID, key, true);
    } catch (err) {
      console.error(`${MODULE_ID} | toggle failed`, err);
    } finally {
      state.busy.delete(key);
    }
    if (openFlyout === state) refreshFlyout();
  });
  // Tear down together with the context menu.
  state.watch = setInterval(() => { if (!anchor.isConnected) closeFlyout(); }, 100);
}

/** Wire the "Filters" entry's element (called right after Foundry assigns it). */
function armAnchor(el, target, resolveDoc, forSound) {
  if (!el || el.dataset.msfArmed) return;
  el.dataset.msfArmed = "1";
  el.classList.add("msf-anchor");
  const caret = el.ownerDocument.createElement("i");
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
      // Foundry sets entry.element synchronously after the visibility pass; a microtask runs
      // after that and before the next menu can render, so it always grabs this render's element.
      queueMicrotask(() => armAnchor(anchorEntry.element, target, resolveDoc, forSound));
      return true;
    },
    onClick: () => {} // never reached: armAnchor stops the click
  };
  const clearEntry = {
    label: "MSF.DisableAll",
    icon: "fa-solid fa-ban",
    group: MODULE_ID,
    visible: li => game.user.isGM && hasAnyFilters(resolveDoc(li)),
    onClick: (event, li) => clearFilters(resolveDoc(li))?.catch(err => console.error(`${MODULE_ID} |`, err))
  };
  return [anchorEntry, clearEntry];
}

/* -------------------------------------------- */
/*  Directory: badges + bottom bar               */
/* -------------------------------------------- */

function badgeEl(doc, ownerDoc) {
  const on = Object.entries(FILTERS).filter(([k]) => docFlag(doc, k));
  if (!on.length) return null;
  const span = ownerDoc.createElement("span");
  span.className = "msf-badges";
  span.innerHTML = on.map(([k, { icon }]) => `<i class="${icon}" data-tooltip="${filterName(k)}"></i>`).join("");
  return span;
}

/** Bottom bar of the Playlists tab: filters for everything at once (GM only). */
function renderGlobalBar(root) {
  if (root.querySelector(".msf-global.msf-dragging")) return; // don't yank the slider mid-drag
  root.querySelectorAll(".msf-global").forEach(e => e.remove());
  if (!game.user.isGM) return;
  const state = globalState();
  const wrap = root.ownerDocument.createElement("div");
  wrap.className = "msf-global";
  const bar = root.ownerDocument.createElement("div");
  bar.className = "msf-global-bar";
  wrap.append(bar, intensityRow(root.ownerDocument, globalIntensity()));
  trackDrag(wrap);
  wrap.querySelector(".msf-intensity input").addEventListener("change", ev => {
    game.settings.set(MODULE_ID, "globalIntensity", Number(ev.target.value) / 100)
      .catch(err => console.error(`${MODULE_ID} |`, err));
  });
  const anyOn = Object.keys(FILTERS).some(k => state[k]);
  const clearLabel = game.i18n.localize("MSF.DisableAll");
  bar.innerHTML = `<i class="fa-solid fa-sliders msf-global-label" data-tooltip="${game.i18n.localize("MSF.GlobalHint")}"`
    + ` aria-label="${game.i18n.localize("MSF.GlobalHint")}"></i>`
    + Object.entries(FILTERS).map(([k, { icon }]) =>
      `<button type="button" class="msf-global-btn${state[k] ? " active" : ""}" data-key="${k}"`
      + ` data-tooltip="${filterName(k)}" aria-label="${filterName(k)}" aria-pressed="${!!state[k]}"><i class="${icon}"></i></button>`).join("")
    + `<button type="button" class="msf-global-btn msf-global-clear" data-clear="1"${anyOn ? "" : " disabled"}`
    + ` data-tooltip="${clearLabel}" aria-label="${clearLabel}"><i class="fa-solid fa-ban"></i></button>`;
  bar.addEventListener("click", ev => {
    const btn = ev.target.closest("button");
    if (!btn || btn.disabled) return;
    ev.preventDefault();
    // Intended value = the opposite of what this button shows, not of a fresh read
    // (another GM may have changed it since; toggling that would undo their change).
    const p = btn.dataset.clear ? clearGlobal()
      : setGlobal(btn.dataset.key, btn.getAttribute("aria-pressed") !== "true");
    p.catch(err => console.error(`${MODULE_ID} |`, err));
  });
  const footer = root.querySelector(".directory-footer");
  if (footer) footer.before(wrap);
  else root.append(wrap);
}

/** Badges next to names (walks the DOM once) and the bottom bar. */
function decorate(root) {
  if (!root?.querySelectorAll) return;
  const ownerDoc = root.ownerDocument;
  root.querySelectorAll(".msf-badges").forEach(e => e.remove());
  for (const header of root.querySelectorAll(".playlist[data-entry-id] > header")) {
    const pl = game.playlists.get(header.parentElement.dataset.entryId);
    const b = pl && badgeEl(pl, ownerDoc);
    if (!b) continue;
    const label = header.querySelector(":scope > .playlist-name, :scope > label, :scope > h4");
    if (label) label.after(b);
    else header.append(b);
  }
  for (const li of root.querySelectorAll(".sound[data-sound-id][data-playlist-id]")) {
    const ps = game.playlists.get(li.dataset.playlistId)?.sounds.get(li.dataset.soundId);
    const b = ps && badgeEl(ps, ownerDoc);
    if (!b) continue;
    const label = li.querySelector(":scope > header > label, :scope > header > .sound-name");
    if (label) label.after(b);
    else (li.querySelector(":scope > header") ?? li).append(b);
  }
  renderGlobalBar(root);
}

function decorateAll() {
  decorate(ui.playlists?.element);
  decorate(ui.playlists?.popout?.element);
}

/* -------------------------------------------- */
/*  Hooks                                        */
/* -------------------------------------------- */

function touchesOurFlags(change) {
  return !!change?.flags && (MODULE_ID in change.flags || `-=${MODULE_ID}` in change.flags);
}

/* -------------------------------------------- */
/*  Sounds outside playlists (other modules)     */
/* -------------------------------------------- */

/** Racks on standalone Sounds that follow the bottom bar ("everything"). */
const LOOSE_RACKS = new Set();

/**
 * Public API for other modules (e.g. SoundPads one-shots): make a standalone Sound follow the
 * filters of the bottom bar. Call it after game.audio.create() and before play().
 * The rack is removed when the Sound stops or ends.
 * @param {foundry.audio.Sound} sound
 * @returns {FilterRack|null}
 */
function attachGlobal(sound) {
  if (!sound?.context || !Array.isArray(sound.effects)) return null;
  const existing = getRack(sound);
  if (existing) return existing;
  const rack = new FilterRack(sound.context, { sound });
  rack.setState({}, 0);
  rack.setState(globalAmounts(), 0);
  sound.effects.push(rack);
  LOOSE_RACKS.add(rack);
  const done = () => {
    LOOSE_RACKS.delete(rack);
    const i = sound.effects.indexOf(rack);
    if (i >= 0) sound.effects.splice(i, 1);
    rack.destroy();
  };
  sound.addEventListener("stop", done, { once: true });
  sound.addEventListener("end", done, { once: true });
  return rack;
}

Hooks.once("init", () => {
  // Filters for everything (bottom bar of the Playlists tab). World scope = synced to all clients.
  const onGlobalChange = () => {
    applyToAll();
    for (const rack of LOOSE_RACKS) rack.setState(globalAmounts());
    decorateAll();
    refreshFlyout();
  };
  game.settings.register(MODULE_ID, "global", {
    scope: "world",
    config: false,
    type: Object,
    default: {},
    onChange: onGlobalChange
  });
  game.settings.register(MODULE_ID, "globalIntensity", {
    scope: "world",
    config: false,
    type: new foundry.data.fields.NumberField({ min: 0, max: 1, initial: 1, nullable: false }),
    onChange: onGlobalChange
  });
  // The active GM is the one executor of "global" writes (see globalOp).
  CONFIG.queries[GLOBAL_QUERY] = async (op, { user } = {}) => {
    if (!user?.isGM) throw new Error("Only a GM may change the global filters");
    return runGlobalOp(op);
  };

  // Attach a rack to every PlaylistSound's Sound at creation time; free the old one when replaced.
  const PS = CONFIG.PlaylistSound.documentClass;
  const original = PS.prototype._createSound;
  PS.prototype._createSound = function (...args) {
    destroyRackOf(this);
    const sound = original.apply(this, args);
    try {
      if (sound?.context && !getRack(sound)) {
        const rack = attachRack(this, sound);
        rack.setState(effectiveState(this), 0);
      }
    } catch (err) { console.error(`${MODULE_ID} | rack creation failed`, err); }
    return sound;
  };

  game.modules.get(MODULE_ID).api = {
    FilterRack, FILTERS, applyTo, effectiveState, clearFilters, setGlobal, clearGlobal, FADE_SECONDS,
    attachGlobal, globalState
  };
});

Hooks.on("getPlaylistContextOptions", (app, options) => {
  options.push(...menuEntries(playlistFromLi));
});

Hooks.on("getPlaylistSoundContextOptions", (app, options) => {
  options.push(...menuEntries(soundFromLi, { forSound: true }));
});

Hooks.on("updatePlaylist", (playlist, change) => {
  if (!touchesOurFlags(change)) return;
  applyToPlaylist(playlist);
  decorateAll();
  refreshFlyout(playlist);
});

Hooks.on("updatePlaylistSound", (ps, change) => {
  if (!touchesOurFlags(change)) return;
  applyTo(ps);
  decorateAll();
  refreshFlyout(ps);
});

Hooks.on("deletePlaylistSound", ps => destroyRackOf(ps));
Hooks.on("deletePlaylist", pl => { for (const ps of pl.sounds) destroyRackOf(ps); });

Hooks.once("ready", () => applyToAll({ instant: true }));

Hooks.on("renderPlaylistDirectory", (app, html) => {
  decorate(html instanceof HTMLElement ? html : (html?.[0] ?? app.element));
});
