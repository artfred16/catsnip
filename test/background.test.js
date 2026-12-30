"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { load, chromeStub, anything } = require("./harness");

function loadBg(chromeOverrides = {}, extra = {}) {
  const listeners = {};
  const ev = (name) => ({ addListener: (f) => { listeners[name] = f; } });
  const chrome = chromeStub({ runtime: { onMessage: ev("message"), lastError: null, getURL: (p) => "chrome-extension://x/" + p }, commands: { onCommand: ev("command") }, ...chromeOverrides });
  const bg = load("background.js", { chrome, extra: { OffscreenCanvas: function () { return anything("canvas"); }, ...extra } });
  return { ...bg, listeners, chrome };
}

test("regionToDeviceRect scales by dpr when no viewport is reported", () => {
  const { get } = loadBg();
  const f = get("regionToDeviceRect");
  assert.deepEqual({ ...f({ x: 10, y: 20, w: 100, h: 50 }, 2000, 1200, null, 2) }, { x: 20, y: 40, w: 200, h: 100 });
});

test("regionToDeviceRect uses the screenshot's real px ratio over a stale devicePixelRatio", () => {
  const { get } = loadBg();
  // Image is 2x the 1000x600 viewport, but the window now reports dpr 1 (moved displays).
  const r = get("regionToDeviceRect")({ x: 100, y: 100, w: 200, h: 100 }, 2000, 1200, { w: 1000, h: 600 }, 1);
  assert.deepEqual({ ...r }, { x: 200, y: 200, w: 400, h: 200 });
});

test("regionToDeviceRect: a drag that ran off the top-left keeps its far edge (regression)", () => {
  const { get } = loadBg();
  // Marquee from (-30,-10) to (70,40) in CSS px at dpr 1 — only 0..70 x 0..40 is real.
  const r = get("regionToDeviceRect")({ x: -30, y: -10, w: 100, h: 50 }, 800, 600, null, 1);
  assert.deepEqual({ ...r }, { x: 0, y: 0, w: 70, h: 40 });
});

test("regionToDeviceRect clamps a drag past the bottom-right and returns empty when fully outside", () => {
  const { get } = loadBg();
  const f = get("regionToDeviceRect");
  assert.deepEqual({ ...f({ x: 700, y: 500, w: 300, h: 300 }, 800, 600, null, 1) }, { x: 700, y: 500, w: 100, h: 100 });
  const out = f({ x: 900, y: 10, w: 50, h: 50 }, 800, 600, null, 1);
  assert.equal(out.w, 0);
});

test("tileSlice: consecutive tiles butt exactly at fractional DPR (no seams) (regression)", () => {
  const { get } = loadBg();
  const tileSlice = get("tileSlice");
  for (const dpr of [1, 1.25, 1.5, 1.75, 2, 2.625, 3]) {
    const vh = 853, fullH = 5000, srcY = 0, bmpH = Math.round(vh * dpr) + 1;
    let expectTop = 0;
    for (let ay = 0; ay < fullH; ay += vh) {
      const { dy, h } = tileSlice(ay, vh, fullH, dpr, srcY, bmpH);
      assert.equal(dy, expectTop, `gap/overlap at dpr ${dpr}, ay ${ay}`);
      expectTop = dy + h;
    }
    assert.equal(expectTop, Math.round(fullH * dpr), `bottom edge at dpr ${dpr}`);
  }
});

test("tileSlice: last tile is cut at the capture height; source never reads past the tile", () => {
  const { get } = loadBg();
  const tileSlice = get("tileSlice");
  assert.deepEqual({ ...tileSlice(1000, 1000, 1500, 2, 0, 2000) }, { dy: 2000, h: 1000 });
  // Inner scroller starting 100 CSS px down: only bmpH - srcY rows are available.
  assert.deepEqual({ ...tileSlice(0, 800, 5000, 1, 100, 850) }, { dy: 0, h: 750 });
});

test("RESTRICTED matches browser pages and the Web Store, and popup.js uses the same pattern", () => {
  const { get } = loadBg();
  const re = get("RESTRICTED");
  for (const u of ["chrome://extensions", "chrome-extension://abc/editor.html", "about:blank", "view-source:https://a.com", "https://chromewebstore.google.com/detail/x", "https://chrome.google.com/webstore/detail/x"]) assert.ok(re.test(u), u);
  for (const u of ["https://example.com", "http://localhost:3000", "file:///tmp/a.html"]) assert.ok(!re.test(u), u);
  const popup = load("popup.js", { extra: { addEventListener() {} } });
  assert.equal(popup.get("RESTRICTED").source, re.source);
});

test("overlay selection with no pending shot opens an explanatory error instead of failing silently (regression)", async () => {
  const created = [];
  const { listeners } = loadBg({ tabs: { create: (p, cb) => { created.push(p.url); cb({ id: 9 }); }, query: async () => [] } });
  let resp;
  listeners.message({ type: "snip-overlay-selected", rect: { x: 0, y: 0, w: 10, h: 10 }, dpr: 1 }, { tab: { id: 42 } }, (r) => { resp = r; });
  assert.equal(resp.ok, false);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(created.length, 1);
  assert.match(decodeURIComponent(created[0]), /expired/);
});

test("overlay keep-alive ping is answered", () => {
  const { listeners } = loadBg();
  let resp;
  listeners.message({ type: "snip-overlay-ping" }, { tab: { id: 1 } }, (r) => { resp = r; });
  assert.deepEqual({ ...resp }, { ok: false });
});

test("region snip does not re-capture while an overlay is already up (regression)", async () => {
  let captures = 0;
  const { get } = loadBg({
    tabs: {
      query: async () => [{ id: 5, windowId: 1, url: "https://example.com/", title: "Ex" }],
      captureVisibleTab: (_w, _o, cb) => { captures++; cb("data:image/png;base64,AAAA"); },
      create: (_p, cb) => cb({ id: 2 }),
    },
    scripting: { executeScript: async () => [{ result: true }], insertCSS: async () => {} },
  });
  await get("startSnip")("region");
  assert.equal(captures, 0);
});

test("full-page capture aborts if the user switches tabs mid-stitch (regression)", async () => {
  const errors = [];
  const metrics = { useEl: false, dpr: 1, vw: 800, vh: 600, sh: 1200, rx: 0, ry: 0, scrollY: 0, winY: 0 };
  let captures = 0;
  const { get } = loadBg({
    tabs: {
      query: async () => [{ id: 5, windowId: 1, url: "https://example.com/", title: "Ex" }],
      get: async () => ({ id: 5, windowId: 1, active: false }),
      captureVisibleTab: (_w, _o, cb) => { captures++; cb("data:image/png;base64,AAAA"); },
      create: (p, cb) => { errors.push(decodeURIComponent(p.url.replace(/\+/g, " "))); cb({ id: 2 }); },
    },
    scripting: {
      executeScript: async ({ func, args }) => [{ result: func.name === "pageMetrics" ? metrics : func.name === "pageScrollTo" ? args[0] : null }],
      insertCSS: async () => {},
    },
  });
  await get("startSnip")("fullpage");
  assert.equal(captures, 0, "no tile should be captured from the wrong tab");
  assert.equal(errors.length, 1);
  assert.match(errors[0], /tab was switched/);
});

/* ---------- pages taller than 16384 px ---------- */
test("planFullPage: a page over 16384 px is captured whole at full sharpness when it fits", () => {
  const { get } = loadBg();
  const plan = get("planFullPage");
  assert.deepEqual({ ...plan(1280, 20000, 1) }, { scale: 1, width: 1280, fullH: 20000, height: 20000, truncated: false, reduced: false });
  assert.deepEqual({ ...plan(1280, 12000, 2) }, { scale: 2, width: 2560, fullH: 12000, height: 24000, truncated: false, reduced: false });
});
test("planFullPage: a Retina page that doesn't fit drops to 1 px per CSS px before anything is cut", () => {
  const { get } = loadBg();
  const plan = get("planFullPage");
  assert.deepEqual({ ...plan(1280, 40000, 2) }, { scale: 1, width: 1280, fullH: 40000, height: 40000, truncated: false, reduced: true });
  const huge = plan(1280, 90000, 2);
  assert.equal(huge.truncated, true);
  assert.equal(huge.height, 52428);               // 64M px / 1280
  assert.equal(plan(1280, 90000, 0.5).reduced, false, "a zoomed-out page is never scaled up");
});
test("planFullPage: every plan stays inside the canvas limits, with room for the frame", () => {
  const { get } = loadBg();
  for (const vw of [300, 800, 1048, 1280, 1920, 3840]) for (const dpr of [0.5, 1, 1.25, 1.5, 2, 3]) for (const sh of [500, 17000, 60000, 500000]) {
    const p = get("planFullPage")(vw, sh, dpr);
    assert.ok(p.width * p.height <= get("MAX_AREA") + p.width, `area ${vw} ${dpr} ${sh}`);
    assert.ok(p.height + p.width <= 65500, `height ${vw} ${dpr} ${sh}`);   // the frame adds at most the width
  }
});
test("full-page capture: scaled-down tiles cover every row once and never read outside the tile", async () => {
  for (const dpr of [1.25, 1.5, 2, 3]) {
    const vh = 813, sh = 60000, bmpW = Math.round(1000 * dpr), bmpH = Math.round(vh * dpr);
    const draws = [];
    const { get } = loadBg({
      tabs: { get: async () => ({ active: true, windowId: 1 }), captureVisibleTab: (_w, _o, cb) => cb("data:image/png;base64,AAAA") },
      scripting: { executeScript: async ({ func, args }) => [{ result: func.name === "pageMetrics" ? { useEl: false, dpr, vw: 1000, vh, sh, rx: 0, ry: 0, scrollY: 0, winY: 0 } : func.name === "pageScrollTo" ? Math.min(args[0], sh - vh) : null }] },
    }, {
      atob, setTimeout: (f) => setImmediate(f),
      createImageBitmap: async () => ({ width: bmpW, height: bmpH, close() {} }),
      OffscreenCanvas: function (w, h) { this.width = w; this.height = h; this.getContext = () => ({ drawImage: (...a) => draws.push(a.slice(1)) }); this.convertToBlob = async () => ({}); },
    });
    const out = await get("captureFullPage")({ id: 5, windowId: 1 });
    assert.deepEqual([out.width, out.height, out.reduced, out.truncated], [1000, 60000, true, false]);
    let next = 0;
    for (const [sx, sy, sw, shh, , dy, , dh] of draws) {
      assert.ok(dy <= next, `gap before row ${dy} at dpr ${dpr}`);
      assert.ok(sx + sw <= bmpW && sy + shh <= bmpH, "read past the tile");
      next = dy + dh;
    }
    assert.equal(next, 60000);
  }
});

/* ---------- full page: progress, cancel, growing pages ---------- */
// A fake page behind chrome.scripting: `heightAt(y, log)` is its height once scrolled to y. Records what was
// asked of it, in order, and what ended up in the picture.
function fakePage({ vh = 600, sh = 3000, dpr = 1, vw = 1000, heightAt = () => sh, onCapture = () => {} } = {}) {
  const log = [], draws = [], created = [];
  let y = 0, h = sh;
  const tab = { id: 5, windowId: 1, active: true, url: "https://example.com/", title: "Ex" };
  const bg = loadBg({
    tabs: {
      query: async () => [tab], get: async () => tab, create: (p, cb) => { created.push(p.url); cb({ id: 2 }); },
      captureVisibleTab: (_w, _o, cb) => { log.push("capture"); onCapture(bg, log); cb("data:image/png;base64,AAAA"); },
    },
    scripting: { executeScript: async ({ func, args }) => {
      log.push(func.name);
      if (func.name === "pageMetrics") return [{ result: { useEl: false, dpr, vw, vh, sh, rx: 0, ry: 0, scrollY: 40, winX: 7, winY: 40 } }];
      if (func.name === "pageScrollTo") { y = Math.max(0, Math.min(args[0], h - vh)); h = heightAt(y, log); return [{ result: y }]; }
      if (func.name === "pageHeight") return [{ result: h }];
      if (func.name === "pageRestore") log.push(args.join());
      return [{ result: null }];
    } },
  }, {
    atob, setTimeout: (f) => setImmediate(f),
    createImageBitmap: async () => ({ width: vw * dpr, height: vh * dpr, close() {} }),
    OffscreenCanvas: function (w, ch) { this.width = w; this.height = ch; this.getContext = () => ({ drawImage: (...a) => draws.push(a.slice(1)) }); this.convertToBlob = async () => ({}); },
  });
  const cancel = () => { let r; bg.listeners.message({ type: "snip-fullpage-cancel" }, { tab: { id: 5 } }, (x) => { r = x; }); return r; };
  return { bg, log, draws, created, tab, cancel, run: () => bg.get("captureFullPage")(tab) };
}
const rowsCovered = (draws) => { let next = 0; for (const d of draws) { assert.ok(d[5] <= next, `gap before row ${d[5]}`); next = d[5] + d[7]; } return next; };

test("full page: the progress pill is hidden before every shot", async () => {
  const p = fakePage();
  await p.run();
  assert.equal(p.log.filter((x) => x === "capture").length, 5);
  let shown = false;
  for (const x of p.log) {
    if (x === "pageProgress") shown = true;
    if (x === "pageProgressHide") shown = false;
    if (x === "capture") assert.equal(shown, false, "captured with the pill on screen");
  }
});
test("full page: cancelling stops the capture, opens nothing and restores the page", async () => {
  let shots = 0;
  const p = fakePage({ onCapture: () => { if (++shots === 2) assert.equal(p.cancel().ok, true); } });
  await p.bg.get("startSnip")("fullpage");
  assert.equal(shots, 2);
  assert.deepEqual(p.created, []);
  assert.deepEqual(p.log.slice(-2), ["pageRestore", "40,40,7"]);
  assert.equal(p.bg.get("fullPageRuns").size, 0);
  assert.equal(p.cancel().ok, false, "nothing left to cancel");
});
test("full page: a failed shot still restores the page", async () => {
  const p = fakePage({ onCapture: () => { throw new Error("boom"); } });
  await assert.rejects(p.run(), /boom/);
  assert.equal(p.log.at(-2), "pageRestore");
  assert.equal(p.bg.get("fullPageRuns").size, 0);
});
test("full page: no other snip starts in a tab that is being captured", async () => {
  let once = false;
  const p = fakePage({ onCapture: () => { if (!once) { once = true; for (const m of ["fullpage", "visible", "region"]) p.bg.get("startSnip")(m); } } });
  await p.run();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(p.log.filter((x) => x === "pageMetrics").length, 1);
  assert.equal(p.log.filter((x) => x === "capture").length, 5);
  assert.deepEqual(p.created, []);
});
test("full page: the part a page adds while it is read is captured too (regression)", async () => {
  let h = 3000;
  const p = fakePage({ heightAt: (y) => { if (h < 6000 && y + 600 >= h) h += 1000; return h; } });
  const out = await p.run();
  assert.deepEqual([out.height, out.truncated, out.grew], [6000, false, false]);
  assert.equal(rowsCovered(p.draws), 6000);
});
test("full page: a page that grows after it was measured says so", async () => {
  const p = fakePage({ heightAt: (_y, log) => (log.includes("capture") ? 4000 : 3000) });
  const out = await p.run();
  assert.deepEqual([out.height, out.truncated, out.grew], [3000, false, true]);
  assert.equal(rowsCovered(p.draws), 3000);
});
test("full page: an endless page stops at the cap, still sharp on a Retina screen", async () => {
  for (const [dpr, height] of [[1, 64000], [2, 33554]]) {
    let h = 3000;
    const p = fakePage({ dpr, heightAt: (y) => { if (y + 1200 >= h) h += 2000; return h; } });
    const out = await p.run();
    assert.deepEqual([out.height, out.truncated, out.reduced], [height, true, false], `dpr ${dpr}`);
    assert.equal(rowsCovered(p.draws), height);
  }
});
test("full page: hiding and restoring a pinned bar keeps the site's own inline visibility (regression)", () => {
  const mk = (value, priority = "") => {
    const attrs = {}; let v = value, pr = priority;
    return {
      attrs, get now() { return [v, pr]; }, shadowRoot: null,
      hasAttribute: (k) => k in attrs, getAttribute: (k) => attrs[k], setAttribute: (k, x) => { attrs[k] = x; }, removeAttribute: (k) => { delete attrs[k]; },
      getBoundingClientRect: () => ({ top: 0, bottom: 40, width: 800, height: 40 }),
      style: { getPropertyValue: () => v, getPropertyPriority: () => pr, setProperty: (_k, x, q) => { v = x; pr = q || ""; }, removeProperty: () => { v = ""; pr = ""; } },
    };
  };
  const bars = [mk(""), mk("hidden"), mk("visible", "important")];
  const root = { querySelectorAll: (s) => (s === "*" ? bars : bars.filter((b) => "data-snip-fixed" in b.attrs)) };
  const { get } = loadBg({}, {
    document: { ...root, body: root, querySelector: () => null, getElementById: () => null },
    innerHeight: 600, innerWidth: 1000, scrollY: 0, scrollTo() {}, getComputedStyle: () => ({ position: "fixed" }),
  });
  get("pageHideFixedNow")();
  get("pageHideFixedNow")();   // once per tile: the second pass must not record our own "hidden"
  for (const b of bars) assert.deepEqual(b.now, ["hidden", "important"]);
  get("pageRestore")(0, 0, 0);
  assert.deepEqual(bars.map((b) => b.now), [["", ""], ["hidden", ""], ["visible", "important"]]);
});

/* ---------- full page: Stop & keep ---------- */
const stopRun = (p) => { let r; p.bg.listeners.message({ type: "snip-fullpage-stop" }, { tab: { id: 5 } }, (x) => { r = x; }); return r; };
test("full page: Stop & keep ends the picture at the last captured row", async () => {
  let shots = 0;
  const p = fakePage({ sh: 6000, onCapture: () => { if (++shots === 3) assert.equal(stopRun(p).ok, true); } });
  const out = await p.run();
  assert.equal(shots, 3);
  assert.deepEqual([out.height, out.stopped, out.truncated, out.grew], [1800, true, false, false]);
  assert.ok(p.log.includes("pageRestore"));
});
test("full page: Stop & keep during the last shot is a whole page, not an early stop", async () => {
  let shots = 0;
  const p = fakePage({ onCapture: () => { if (++shots === 5) stopRun(p); } });
  const out = await p.run();
  assert.deepEqual([out.height, out.stopped], [3000, false]);
});
test("full page: Stop & keep while the page is being read captures the part read so far", async () => {
  let h = 3000, pressed = false;
  const p = fakePage({ heightAt: (y) => { if (y + 1200 >= h) h += 2000; if (y >= 4200 && !pressed) { pressed = true; stopRun(p); } return h; } });
  const out = await p.run();
  assert.deepEqual([out.height, out.stopped, out.truncated], [4800, true, false]);
  assert.equal(rowsCovered(p.draws.slice(0, 8)), 4800);
});
test("full page: Stop & keep in the first tile still takes that tile", async () => {
  const p = fakePage();
  const execute = p.bg.chrome.scripting.executeScript;
  p.bg.chrome.scripting.executeScript = async (o) => { if (o.func.name === "pageProgressHide") stopRun(p); return execute(o); };
  const out = await p.run();
  assert.deepEqual([out.height, out.stopped], [600, true]);
});
test("full page: smooth scrolling is switched off on the page and on an inner scroller (regression)", () => {
  let css = "";
  const { get } = loadBg({}, { document: { createElement: () => ({ set textContent(v) { css = v; } }), head: { appendChild() {} } } });
  get("pagePrep")();
  const rule = css.split("}").find((r) => r.includes("scroll-behavior:auto!important"));
  assert.deepEqual(rule.split("{")[0].split(",").sort(), ["[data-snip-scroller]", "html"]);
});

/* ---------- Try again on a blank snip ---------- */
function loadRetry({ tabs = {}, inject = async () => [{ result: null }] } = {}) {
  const front = [], told = [], opened = [];
  const bg = loadBg({
    tabs: {
      update: async (id) => { front.push(id); return { id, windowId: 1, url: "https://example.com/", title: "Ex" }; },
      sendMessage: async (id, m) => { told.push([id, { ...m }]); return { ok: true }; },
      captureVisibleTab: (_w, _o, cb) => cb("data:image/png;base64,AAAA"),
      create: (p, cb) => { opened.push(p.url); cb({ id: 2 }); }, query: async () => [], ...tabs,
    },
    windows: { update: async () => {} },
    scripting: { executeScript: inject, insertCSS: async () => {} },
  }, { createImageBitmap: async () => anything("bmp"), atob });
  const stored = []; bg.ctx.__put = async (_k, v) => { stored.push(v); };
  bg.get("idbPut = __put"); bg.get("idbPrune = async () => {}");
  const send = (m, tab) => new Promise((r) => bg.listeners.message(m, { tab: { id: tab } }, r));
  const settle = () => new Promise((r) => setTimeout(r, 330));
  return { ...bg, front, told, opened, stored, send, settle };
}
const RETRY = { type: "snip-retry", mode: "visible", tabId: 5, snipId: "s_1" };
test("Try again: captures the page it came from and hands the result to the editor that asked", async () => {
  const t = loadRetry();
  await t.send(RETRY, 8); await t.settle();
  assert.deepEqual(t.front, [5, 8]);
  assert.equal(t.stored[0].tabId, 5);
  assert.equal(t.told[0][0], 8);
  assert.equal(t.told[0][1].snipId, "s_1");
  assert.ok(t.told[0][1].job);
  assert.equal(t.opened.length, 0);
});
test("Try again: a closed page or a lost permission is explained in the editor that asked", async () => {
  const closed = loadRetry({ tabs: { update: async (id) => { if (id === 5) throw new Error("No tab with id: 5."); return { id, windowId: 1 }; } } });
  await closed.send(RETRY, 8); await closed.settle();
  assert.match(closed.told[0][1].error, /closed/);
  const chrome = loadRetry({ tabs: { captureVisibleTab: (_w, _o, cb) => cb() } });
  chrome.get("captureVisible = async () => { throw new Error(\"Either the '<all_urls>' or 'activeTab' permission is required.\"); }");
  await chrome.send(RETRY, 8); await chrome.settle();
  assert.match(chrome.told[0][1].error, /Click the Catsnip icon/);
  assert.equal(chrome.opened.length, 0);
});
test("Try again: with the asking editor gone, the result opens in a new one", async () => {
  const t = loadRetry({ tabs: { sendMessage: async () => { throw new Error("Receiving end does not exist."); } } });
  await t.send(RETRY, 8); await t.settle();
  assert.equal(t.opened.length, 1);
  assert.match(t.opened[0], /job=/);
});
test("Try again on a region: cancelling the marquee goes back to the editor", async () => {
  const t = loadRetry();
  await t.send({ ...RETRY, mode: "region" }, 8); await t.settle();
  assert.deepEqual(t.front, [5]);
  await t.send({ type: "snip-overlay-cancel" }, 5); await t.settle();
  assert.deepEqual(t.front, [5, 8]);
  assert.equal(t.told.length + t.opened.length, 0);
});
