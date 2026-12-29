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
