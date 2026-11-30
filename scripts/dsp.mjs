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

export { MODULE_ID, FADE_SECONDS, SLOWMO_RATE, INTENSITY_SECONDS, amountOf, nativeConnect, nativeDisconnect, StageBuilder, STAGES, FILTERS };
