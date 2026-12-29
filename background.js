"use strict";

/*
 * Snip — background service worker.
 *
 * Owns the three "inside the browser" capture engines and hands the result to the
 * stable editor tab (editor.html), which does crop / annotate / OCR / export:
 *
 *   1. REGION   — captureVisibleTab grabs a CLEAN shot of the current page, then
 *      overlay.js is injected so the user drags a marquee on the frozen image; we
 *      crop the clean shot (OffscreenCanvas) to the selected rectangle.
 *   2. VISIBLE  — captureVisibleTab of the current viewport, no overlay (crop in the editor).
 *   3. FULLPAGE — scroll-and-stitch the live tab into one tall image (see planFullPage).
 *
 * The fourth mode, DESKTOP (screen / specific window — "outside the browser"), is captured
 * IN the editor tab via chrome.desktopCapture + getUserMedia (getUserMedia needs a DOM),
 * so this worker only opens editor.html?mode=desktop for it.
 *
 * Pixels never touch chrome.storage or runtime messaging: a captured snip is written as a Blob
 * to the IndexedDB "snip-handoff"/"jobs" store (idbPut), then the editor tab reads-and-deletes
 * it (idbTake) — same extension origin. IDB carries a tens-of-MB full-page Blob that the old
 * base64-over-message handoff could not, and it survives a worker restart. Nothing leaves the
 * device. (pendingRegion below is unrelated — it holds the overlay marquee context.)
 */

// Stitched-picture height ceiling (px). Chrome refuses a canvas side over 65535 and libjpeg one over
// 65500; the rest is room for the editor's background frame. (16384 is only the GPU texture size:
// taller canvases work, drawn by the CPU.)
const MAX_DIM = 64000;
const MAX_AREA = 64 * 1024 * 1024; // stitched-canvas area budget (device px) — keeps memory sane
const SETTLE_MS = 250;            // let the page settle after a scroll
const CAPTURE_GAP_MS = 550;       // stay under captureVisibleTab's rate limit

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const RESTRICTED = /^(chrome|edge|brave|about|devtools|view-source|chrome-extension|moz-extension):|^https?:\/\/(chrome\.google\.com\/webstore|chromewebstore\.google\.com)/i;

const uid = () => `${Date.now().toString(36)}${Math.floor(Math.random() * 1e9).toString(36)}`;
function hostOf(url) { try { return new URL(url).host || ""; } catch { return ""; } }

// Region captures waiting for the user's marquee selection (tabId -> { dataUrl, source }).
// The captured snip itself is handed to the editor via IndexedDB (see idbPut), not memory.
const pendingRegion = new Map();

/* ---------- promisified chrome APIs ---------- */
function captureVisible(windowId) {
  return new Promise((resolve, reject) => {
    const cb = (d) => { const e = chrome.runtime.lastError; if (e) reject(new Error(e.message)); else resolve(d); };
    if (windowId != null) chrome.tabs.captureVisibleTab(windowId, { format: "png" }, cb);
    else chrome.tabs.captureVisibleTab({ format: "png" }, cb);
  });
}
async function captureVisibleRetry(windowId) {
  let last;
  for (let i = 0; i < 6; i++) {
    try { return await captureVisible(windowId); }
    catch (e) { last = e; if (/MAX_CAPTURE|quota/i.test(e.message || "")) { await sleep(700); continue; } throw e; }
  }
  throw last;
}
function createTab(props) {
  return new Promise((resolve, reject) => chrome.tabs.create(props, (t) => {
    const e = chrome.runtime.lastError; if (e) reject(new Error(e.message)); else resolve(t);
  }));
}

/* ---------- image helpers (service-worker friendly: OffscreenCanvas + btoa) ---------- */
function dataUrlToBlob(dataUrl) {
  const comma = dataUrl.indexOf(",");
  const mime = (dataUrl.slice(0, comma).match(/data:([^;]+)/) || [])[1] || "image/png";
  const bin = atob(dataUrl.slice(comma + 1));
  const arr = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
  return new Blob([arr], { type: mime });
}
async function bitmapFromDataUrl(dataUrl) { return createImageBitmap(dataUrlToBlob(dataUrl)); }

// Map the user's marquee (CSS px in the page viewport) to device px in the clean screenshot.
// The scale comes from the screenshot itself (image px / viewport CSS px) when the overlay
// reports its viewport size — window.devicePixelRatio can drift from the captured image (window
// dragged to another display between capture and release). The rect is intersected with the
// image, so a drag that ran off an edge (negative clientX/Y) keeps its far edge instead of
// shifting the whole selection. Pure — unit-tested.
function regionToDeviceRect(rect, imgW, imgH, view, dpr) {
  const sx = view && view.w > 0 ? imgW / view.w : (dpr || 1);
  const sy = view && view.h > 0 ? imgH / view.h : (dpr || 1);
  const x0 = Math.max(0, Math.min(imgW, Math.round(rect.x * sx)));
  const y0 = Math.max(0, Math.min(imgH, Math.round(rect.y * sy)));
  const x1 = Math.max(0, Math.min(imgW, Math.round((rect.x + rect.w) * sx)));
  const y1 = Math.max(0, Math.min(imgH, Math.round((rect.y + rect.h) * sy)));
  return { x: x0, y: y0, w: Math.max(0, x1 - x0), h: Math.max(0, y1 - y0) };
}

// Crop the clean screenshot to the user's marquee. Returns a PNG Blob + dims.
async function cropToRegion(dataUrl, rect, dpr, view) {
  const bmp = await bitmapFromDataUrl(dataUrl);
  const r = regionToDeviceRect(rect, bmp.width, bmp.height, view, dpr);
  if (r.w < 1 || r.h < 1) { bmp.close(); throw new Error("The selected region is outside the page."); }
  const canvas = new OffscreenCanvas(r.w, r.h);
  canvas.getContext("2d").drawImage(bmp, r.x, r.y, r.w, r.h, 0, 0, r.w, r.h);
  bmp.close();
  const blob = await canvas.convertToBlob({ type: "image/png" });
  return { blob, mime: "image/png", width: canvas.width, height: canvas.height };
}

async function dataUrlToSnip(dataUrl) {
  const blob = dataUrlToBlob(dataUrl);
  const bmp = await createImageBitmap(blob);
  const out = { blob, mime: "image/png", width: bmp.width, height: bmp.height };
  bmp.close();
  return out;
}

/* ---------- snip handoff via IndexedDB (shared by the worker and the editor page) ----------
 * Captured pixels move as a Blob through IndexedDB — NOT chrome.storage or runtime messaging.
 * A full-page shot can be tens of MB, which those channels can't carry (the old base64-over-
 * message handoff silently failed for big captures). IDB stores the Blob natively, has a large
 * quota, is shared across the extension origin, and survives a worker restart. */
const DB_NAME = "snip-handoff", STORE = "jobs";
function openDB() {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open(DB_NAME, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(STORE);
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}
async function idbPut(key, val) {
  const db = await openDB();
  try {
    await new Promise((res, rej) => {
      const t = db.transaction(STORE, "readwrite");
      t.objectStore(STORE).put(val, key);
      t.oncomplete = res; t.onerror = () => rej(t.error); t.onabort = () => rej(t.error);
    });
  } finally { db.close(); }
}
async function idbPrune() {
  const db = await openDB();
  try {
    const now = Date.now();
    await new Promise((res, rej) => {
      const t = db.transaction(STORE, "readwrite");
      const cur = t.objectStore(STORE).openCursor();
      cur.onsuccess = () => { const c = cur.result; if (c) { if (now - ((c.value && c.value.ts) || 0) > 5 * 60 * 1000) c.delete(); c.continue(); } };
      t.oncomplete = res; t.onerror = () => rej(t.error);
    });
  } finally { db.close(); }
}

/* ---------- page-injected functions (run in the tab, not the worker) ----------
 * Many sites scroll an inner container (app shells / SPAs), not the window. We detect the
 * dominant scroller, tag it, and drive THAT — otherwise full-page would only ever capture the
 * top viewport. The scroller's on-screen rect (rx/ry) lets us crop each tile to it. */
function pageMetrics() {
  const de = document.scrollingElement || document.documentElement;
  const vw0 = window.innerWidth, vh0 = window.innerHeight;
  const docScrollH = Math.max(de.scrollHeight, document.body ? document.body.scrollHeight : 0);
  let el = null;
  if (docScrollH - vh0 <= 8) {
    // The window doesn't scroll — look for the biggest visible inner scroll container.
    const all = document.body ? document.body.getElementsByTagName("*") : [];
    let bestArea = 0;
    for (let i = 0; i < all.length; i++) {
      const n = all[i];
      if (n.scrollHeight - n.clientHeight <= 16) continue;
      const oy = getComputedStyle(n).overflowY;
      if (oy !== "auto" && oy !== "scroll") continue;
      const r = n.getBoundingClientRect();
      const area = Math.max(0, Math.min(r.right, vw0) - Math.max(r.left, 0)) * Math.max(0, Math.min(r.bottom, vh0) - Math.max(r.top, 0));
      if (r.height >= vh0 * 0.5 && area > bestArea) { bestArea = area; el = n; }
    }
  }
  const dpr = window.devicePixelRatio || 1;
  if (el) {
    el.setAttribute("data-snip-scroller", "1");
    const r = el.getBoundingClientRect();
    return { useEl: true, dpr, vw: el.clientWidth, vh: el.clientHeight, sh: el.scrollHeight,
      rx: Math.max(0, r.left), ry: Math.max(0, r.top), scrollY: el.scrollTop, winY: window.scrollY };
  }
  return { useEl: false, dpr, vw: vw0, vh: vh0, sh: docScrollH, rx: 0, ry: 0, scrollY: window.scrollY, winY: window.scrollY };
}
function pageScrollTo(y) {
  const el = document.querySelector('[data-snip-scroller="1"]');
  if (el) { el.scrollTop = y; return el.scrollTop; }
  window.scrollTo(0, y);
  return window.scrollY || window.pageYOffset || 0;
}
function pagePrep() {
  // Hide scrollbars (window + inner) and force instant scrolling for a clean, jump-free stitch.
  const s = document.createElement("style");
  s.id = "__snip_prep";
  s.textContent = "::-webkit-scrollbar{width:0!important;height:0!important;display:none!important}html{scroll-behavior:auto!important}";
  (document.head || document.documentElement).appendChild(s);
}
// Hide elements that are *genuinely* pinned to the viewport (sticky headers, footers, cookie/CTA
// bars) so they don't repeat in every stitched tile. Run fresh AT EACH tile (not just scroll 0)
// because many sites only make the header fixed once you scroll (a JS-toggled class). The top tile
// is skipped, so each bar still appears once.
//
// Detection is two-stage to avoid false positives: (1) candidates whose computed position is
// fixed/sticky and that are on screen — descending OPEN shadow roots, since custom-element headers
// and consent banners (OneTrust/Cookiebot, chat widgets) live there and getElementsByTagName can't
// see them; (2) a tiny probe scroll — a truly viewport-pinned bar's top doesn't move, whereas a
// "position:fixed" element trapped in a transformed/filtered ancestor (which actually scrolls) or a
// not-yet-stuck sticky element does move, so we leave those alone (they're real content).
function pageHideFixedNow() {
  const vh = window.innerHeight, vw = window.innerWidth;
  // Re-assert on already-tagged bars, in case the site re-showed them since the last tile.
  const tagged = document.querySelectorAll("[data-snip-fixed]");
  for (let i = 0; i < tagged.length; i++) tagged[i].style.setProperty("visibility", "hidden", "important");

  const cand = [];
  const visit = (root) => {
    const list = root.querySelectorAll("*");
    for (let i = 0; i < list.length; i++) {
      const el = list[i];
      if (el.shadowRoot) visit(el.shadowRoot);
      if (el.hasAttribute("data-snip-fixed")) continue;
      const p = getComputedStyle(el).position;
      if (p !== "fixed" && p !== "sticky") continue;
      const r = el.getBoundingClientRect();
      if (r.width < 4 || r.height < 4) continue;                   // not visible
      if (r.height >= vh * 0.85 && r.width >= vw * 0.85) continue; // full-screen shell/scroller — leave it
      if (r.bottom <= 0 || r.top >= vh) continue;                  // not currently on screen
      cand.push({ el, top0: r.top });
    }
  };
  if (document.body) visit(document.body);
  if (!cand.length) return;

  const sc = document.querySelector('[data-snip-scroller="1"]');
  const winY0 = window.scrollY, scY0 = sc ? sc.scrollTop : 0, D = 12;
  if (sc) sc.scrollTop = scY0 + D; else window.scrollTo(0, winY0 + D);
  for (let i = 0; i < cand.length; i++) {
    if (Math.abs(cand[i].el.getBoundingClientRect().top - cand[i].top0) <= 1) {  // didn't move → pinned
      cand[i].el.setAttribute("data-snip-fixed", "");
      cand[i].el.style.setProperty("visibility", "hidden", "important");
    }
  }
  if (sc) sc.scrollTop = scY0; else window.scrollTo(0, winY0);   // restore the tile's scroll
}
function pageRestore(scrollY, winY) {
  const s = document.getElementById("__snip_prep");
  if (s) s.remove();
  const unhide = (root) => {
    const fx = root.querySelectorAll("[data-snip-fixed]");
    for (let i = 0; i < fx.length; i++) { fx[i].style.removeProperty("visibility"); fx[i].removeAttribute("data-snip-fixed"); }
    const all = root.querySelectorAll("*");
    for (let i = 0; i < all.length; i++) if (all[i].shadowRoot) unhide(all[i].shadowRoot);
  };
  unhide(document);                                              // walk shadow roots too, or they stay hidden forever
  const el = document.querySelector('[data-snip-scroller="1"]');
  if (el) { el.scrollTop = scrollY; el.removeAttribute("data-snip-scroller"); window.scrollTo(0, winY); }
  else window.scrollTo(0, scrollY);
}

/* ---------- full-page scroll-and-stitch ---------- */
// Where one tile lands in the stitched canvas, in device px. Both edges are rounded from CSS px
// (not "round(top) + round(height)"), so consecutive tiles butt exactly at fractional DPRs
// (1.25, 1.5, 2.625) instead of leaving a transparent 1px seam; the source height is clamped to
// what the captured tile actually has below the scroller's top. Pure — unit-tested.
// `dpr`, `srcY` and `bmpH` are in the stitched picture's px, which planFullPage may have scaled down.
function tileSlice(ay, vh, fullH, dpr, srcY, bmpH) {
  const dy = Math.round(ay * dpr);
  const end = Math.round(Math.min(ay + vh, fullH) * dpr);
  const h = Math.max(0, Math.min(end - dy, bmpH - srcY));
  return { dy, h };
}

// How big the stitched picture gets. Capped by BOTH the max height and a total-area budget, so a
// tall page doesn't allocate a canvas that fails to create/encode. A page that doesn't fit at the
// screen's full sharpness (Retina / zoomed in) is saved at 1 px per CSS px instead: the whole page at
// normal sharpness beats a sharp top half. 1:1 and nothing in between, because tiles then still start
// on whole pixels, so the joins stay exact. Only what doesn't fit even so is cut off. Pure — unit-tested.
function planFullPage(vw, sh, dpr) {
  const at = (scale) => {
    const width = Math.max(1, Math.round(vw * scale));
    const maxH = Math.min(MAX_DIM, Math.floor(MAX_AREA / width));
    const fullH = Math.min(sh, Math.floor(maxH / scale));
    return { scale, width, fullH, height: Math.max(1, Math.round(fullH * scale)), truncated: sh > fullH, reduced: scale < dpr };
  };
  const full = at(dpr);
  return full.truncated && dpr > 1 ? at(1) : full;
}

async function captureFullPage(tab) {
  const tabId = tab.id;
  const exec = async (func, args) => {
    const r = await chrome.scripting.executeScript({ target: { tabId }, func, args: args || [] });
    return r && r[0] ? r[0].result : null;
  };
  const m = await exec(pageMetrics);
  if (!m) throw new Error("Couldn't read the page — it may be a restricted page.");
  if (!m.vw || !m.vh) throw new Error("Couldn't read the page viewport.");
  await exec(pagePrep);
  try {
    const dpr = m.dpr, step = Math.max(1, m.vh);
    // Pre-pass: scroll through to trigger lazy-loaded content, then back to the top.
    for (let y = 0; y < m.sh; y += step) { await exec(pageScrollTo, [y]); await sleep(60); }
    await exec(pageScrollTo, [0]);
    await sleep(SETTLE_MS);

    const plan = planFullPage(m.vw, m.sh, dpr);
    const { fullH, reduced } = plan, k = plan.scale / dpr;   // k: picture px per captured px
    let truncated = plan.truncated;
    const canvas = new OffscreenCanvas(plan.width, plan.height);
    const ctx = canvas.getContext("2d");
    ctx.imageSmoothingQuality = "high";                      // only matters when k < 1
    const srcX = Math.round(m.rx * dpr), srcY = Math.round(m.ry * dpr);

    let y = 0, first = true, prevAy = -1, bottomDev = 0;
    while (y < fullH) {
      const actualY = await exec(pageScrollTo, [y]);
      const ay = typeof actualY === "number" ? actualY : y;
      if (y > 0 && ay <= prevAy) { truncated = true; break; }  // can't scroll further — stop (avoid redrawing the top)
      prevAy = ay;
      if (!first) await sleep(CAPTURE_GAP_MS); else first = false;
      await sleep(SETTLE_MS);
      // On every tile after the top one, hide whatever is pinned to the viewport *now* (catches
      // headers that only become fixed once scrolled). The top tile keeps them, so each shows once.
      // Run after the settle (so the site's own scroll handler has applied), just before capture.
      if (ay > 0) { await exec(pageHideFixedNow); await sleep(80); }
      // captureVisibleTab reads whatever tab is in front of the window. If the user switched tabs
      // mid-stitch we'd silently splice another page into this one — stop instead.
      const cur = await chrome.tabs.get(tabId).catch(() => null);
      if (!cur || !cur.active || cur.windowId !== tab.windowId) throw new Error("Full-page capture stopped because the tab was switched or closed. Keep the tab in front while it scrolls.");
      const bmp = await bitmapFromDataUrl(await captureVisibleRetry(tab.windowId));
      const { dy, h } = tileSlice(ay, m.vh, fullH, plan.scale, Math.round(srcY * k), Math.round(bmp.height * k));
      // Crop each tile to the scroller's on-screen region (full viewport when scrolling the window).
      // The source is clamped to the tile: reading past its edge would leave a see-through join.
      if (h > 0) ctx.drawImage(bmp, srcX, srcY, Math.min(plan.width / k, bmp.width - srcX), Math.min(h / k, bmp.height - srcY), 0, dy, plan.width, h);
      bmp.close();
      bottomDev = Math.max(bottomDev, dy + h);
      if (ay + m.vh >= fullH - 1) break;
      y += step;
    }
    // If we couldn't reach the bottom, trim the unused (blank) tail rather than padding with white.
    let out = canvas;
    if (bottomDev > 0 && bottomDev < canvas.height) {
      out = new OffscreenCanvas(plan.width, bottomDev);
      out.getContext("2d").drawImage(canvas, 0, 0);
    }
    const blob = await out.convertToBlob({ type: "image/png" });
    return { blob, mime: "image/png", width: out.width, height: out.height, truncated, reduced };
  } finally {
    await exec(pageRestore, [m.scrollY, m.winY]).catch(() => {});
  }
}

/* ---------- editor handoff ---------- */
function openEditor(params) {
  const qs = new URLSearchParams(params).toString();
  return createTab({ url: chrome.runtime.getURL(`editor.html?${qs}`) });
}
async function stashAndOpen(snip, source, mode) {
  const id = uid();
  await idbPut(id, { blob: snip.blob, mime: snip.mime, width: snip.width, height: snip.height, truncated: !!snip.truncated, reduced: !!snip.reduced, source, mode, ts: Date.now() });
  await idbPrune();
  await openEditor({ job: id });
}

/* ---------- mode entry points ---------- */
async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab || null;
}

async function startSnip(mode) {
  // Desktop capture happens in the editor (needs getUserMedia / a DOM).
  if (mode === "desktop") { await openEditor({ mode: "desktop" }); return; }

  const tab = await getActiveTab();
  if (!tab || !tab.url || RESTRICTED.test(tab.url)) {
    await openEditor({ error: "This page can't be captured (browser/system pages are off-limits). Try “Screen or window” instead, or open a normal web page." });
    return;
  }
  const source = hostOf(tab.url) || tab.title || "page";

  try {
    if (mode === "region") {
      // A second trigger (shortcut pressed twice) while the marquee is already up would capture the
      // dimmed overlay itself and swap it in as the "clean" shot. The overlay's isolated world is
      // shared with executeScript, so ask it first.
      const probe = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: () => !!window.__SNIP_OVERLAY_ACTIVE }).catch(() => null);
      if (probe && probe[0] && probe[0].result) return;
      const dataUrl = await captureVisibleRetry(tab.windowId);
      pendingRegion.set(tab.id, { dataUrl, source });
      // Pass the clean shot into the page's isolated world, then inject the overlay.
      await chrome.scripting.insertCSS({ target: { tabId: tab.id }, files: ["overlay.css"] });
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: (img) => { window.__SNIP_IMAGE = img; }, args: [dataUrl] });
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["overlay.js"] });
      return; // continues in onMessage when the user finishes the marquee
    }
    if (mode === "visible") {
      const snip = await dataUrlToSnip(await captureVisibleRetry(tab.windowId));
      await stashAndOpen(snip, source, "visible");
      return;
    }
    if (mode === "fullpage") {
      const snip = await captureFullPage(tab);
      await stashAndOpen(snip, source, "fullpage");
      return;
    }
  } catch (e) {
    pendingRegion.delete(tab.id);
    await openEditor({ error: (e && e.message) || "Capture failed." });
  }
}

/* ---------- messages ---------- */
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg) return;

  if (msg.type === "snip-start") {
    // Ack immediately so the popup can close right away (a full-page capture takes seconds);
    // the capture runs detached and is kept alive by its own chrome.* calls. Any failure opens
    // the editor with an error message.
    startSnip(msg.mode).catch((e) => openEditor({ error: String((e && e.message) || e) }));
    sendResponse({ ok: true });
    return false;
  }

  // Region overlay finished: crop the clean shot to the marquee and open the editor.
  if (msg.type === "snip-overlay-selected") {
    const tabId = sender.tab && sender.tab.id;
    const ctx = tabId != null ? pendingRegion.get(tabId) : null;
    if (!ctx) {
      // The clean shot is gone (e.g. the worker was restarted). Say so instead of silently
      // swallowing the user's selection.
      openEditor({ error: "That region snip expired before it was selected. Please snip again." }).catch(() => {});
      sendResponse({ ok: false });
      return false;
    }
    pendingRegion.delete(tabId);
    cropToRegion(ctx.dataUrl, msg.rect, msg.dpr || 1, msg.view)
      .then((snip) => stashAndOpen(snip, ctx.source, "region"))
      .then(() => sendResponse({ ok: true }))
      .catch((e) => openEditor({ error: String((e && e.message) || e) }).then(() => sendResponse({ ok: false })));
    return true;
  }

  // Keep-alive from an open overlay: any extension event resets the worker's idle timer, so the
  // in-memory clean shot (pendingRegion) survives a selection that takes longer than ~30s.
  if (msg.type === "snip-overlay-ping") { sendResponse({ ok: pendingRegion.has(sender.tab && sender.tab.id) }); return false; }

  if (msg.type === "snip-overlay-cancel") {
    const tabId = sender.tab && sender.tab.id;
    if (tabId != null) pendingRegion.delete(tabId);
    sendResponse({ ok: true });
    return false;
  }
});

// Toolbar/keyboard shortcut → region snip (the snipping-tool muscle memory).
chrome.commands.onCommand.addListener((command) => {
  if (command === "snip-region") startSnip("region").catch((e) => openEditor({ error: String((e && e.message) || e) }).catch(() => {}));
});
