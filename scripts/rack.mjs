import { MODULE_ID, FADE_SECONDS, SLOWMO_RATE, INTENSITY_SECONDS, amountOf, nativeConnect, nativeDisconnect, StageBuilder, STAGES } from "./dsp.mjs";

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
    // A Sound that outlives its rack (a looping bed played again) must not be slowed by this rack's old rate.
    for (const [type, fn] of this._soundListeners ?? []) this.sound.removeEventListener(type, fn);
    this._soundListeners = null;
    // The currentTime / schedule overrides stay on the Sound: at rate 1 with no clock they defer to the native ones.
    this.rate = 1;
    this.clock = null;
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
    this._soundListeners = [
      ["play", () => {
        this.#resetClock();
        this.#applySourceRate(0);
        if (!this.#isNormalSpeed()) this.#rescheduleFadeOut();
      }],
      ["stop", () => this.#cancelTimeouts()],
      ["end", () => this.#cancelTimeouts()]
    ];
    for (const [type, fn] of this._soundListeners) sound.addEventListener(type, fn);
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

export { FilterRack };
