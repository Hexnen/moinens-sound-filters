import { MODULE_ID, FADE_SECONDS, amountOf, FILTERS } from "./dsp.mjs";
import { FilterRack } from "./rack.mjs";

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

export { docFlag, globalState, globalOn, docIntensity, globalIntensity, setGlobal, clearGlobal, clearFilters, hasAnyFilters, globalAmounts, effectiveState, getRack, attachRack, applyTo, applyToPlaylist, applyToAll, destroyRackOf, GLOBAL_QUERY, runGlobalOp };
