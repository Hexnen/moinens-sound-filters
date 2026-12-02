import { MODULE_ID, amountOf, FILTERS } from "./dsp.mjs";
import { docFlag, globalState, globalOn, docIntensity, globalIntensity, setGlobal, clearGlobal, clearFilters, hasAnyFilters } from "./state.mjs";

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
  openFlyout.watch?.disconnect();
  openFlyout.listeners?.abort();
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
    listeners: new AbortController(), resolve: () => resolveDoc(target) };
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
  // Anchor listeners live only as long as this flyout (aborted in closeFlyout).
  const { signal } = state.listeners;
  anchor.addEventListener("mouseleave", scheduleHide, { signal });
  anchor.addEventListener("mouseenter", cancelHide, { signal });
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
  // Tear down together with the context menu (MSF-4): a DOM observer instead of a 100 ms poll.
  // Foundry removes the menu (or a re-render replaces an ancestor) -> the anchor leaves the
  // document -> close. Disconnected in closeFlyout, so nothing outlives the flyout.
  state.watch = new MutationObserver(() => { if (!anchor.isConnected) closeFlyout(); });
  state.watch.observe(ownerDoc.body, { childList: true, subtree: true });
  if (!anchor.isConnected) closeFlyout();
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

export { playlistFromLi, soundFromLi, refreshFlyout, menuEntries, decorate, decorateAll };
