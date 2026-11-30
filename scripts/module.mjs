/**
 * Moinen's Sound Filters
 * Right-click a playlist or a playlist sound -> "Filters >" flyout with toggles, plus "Disable filters".
 * A bar at the bottom of the Playlists tab sets filters for everything at once.
 * State lives in document flags (playlist / sound) and a world setting (everything),
 * so every client hears the same thing.
 * Each Sound gets one persistent FilterRack node in its effects pipeline. A stage's processing
 * graph is only built while that filter is on (or fading out); toggling ramps gains over 3 s.
 */
import { MODULE_ID, FADE_SECONDS, FILTERS } from "./dsp.mjs";
import { FilterRack } from "./rack.mjs";
import { globalState, globalAmounts, effectiveState, getRack, attachRack, applyTo, applyToPlaylist, applyToAll, destroyRackOf, GLOBAL_QUERY, runGlobalOp, setGlobal, clearGlobal, clearFilters } from "./state.mjs";
import { playlistFromLi, soundFromLi, refreshFlyout, menuEntries, decorate, decorateAll } from "./ui.mjs";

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
