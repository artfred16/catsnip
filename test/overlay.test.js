"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { load, chromeStub, anything } = require("./harness");

function loadOverlay() {
  const winL = {}, rootL = {}, sent = [], intervals = new Set();
  const chrome = chromeStub();
  chrome.runtime.sendMessage = async (m) => { sent.push(m); return {}; };
  let root;
  const document = anything("document");
  document.createElement = () => {
    root = anything("root");
    root.addEventListener = (t, f) => { rootL[t] = f; };
    root.focus = () => { root.focused = true; };
    return root;
  };
  const ov = load("overlay.js", { chrome, extra: {
    document,
    __SNIP_IMAGE: "data:image/png;base64,QUJD",
    devicePixelRatio: 2, innerWidth: 1000, innerHeight: 600,
    addEventListener: (t, f) => { winL[t] = f; },
    removeEventListener: (t, f) => { if (winL[t] === f) delete winL[t]; },
    setInterval: () => { const id = {}; intervals.add(id); return id; },
    clearInterval: (id) => intervals.delete(id),
  } });
  return { ...ov, winL, rootL, sent, intervals, root: () => root };
}
const ev = (o) => ({ button: 0, preventDefault() {}, stopPropagation() {}, ...o });

test("overlay releases the multi-MB image global and focuses itself for Esc", () => {
  const o = loadOverlay();
  assert.equal(o.ctx.__SNIP_IMAGE, null);
  assert.ok(o.root().focused);
  assert.equal(o.intervals.size, 1, "keep-alive ping is running");
});

test("Esc cancels and removes every window listener + the keep-alive (regression)", () => {
  const o = loadOverlay();
  o.winL.keydown(ev({ key: "Escape" }));
  assert.equal(o.sent.at(-1).type, "snip-overlay-cancel");
  assert.deepEqual(Object.keys(o.winL), [], "mousemove/mouseup/keydown must all be removed");
  assert.equal(o.intervals.size, 0);
  assert.equal(o.ctx.__SNIP_OVERLAY_ACTIVE, false);
});

test("a selection reports the rect plus the viewport size, then tears down", () => {
  const o = loadOverlay();
  o.rootL.mousedown(ev({ clientX: 10, clientY: 20 }));
  o.winL.mousemove(ev({ clientX: 110, clientY: 70 }));
  o.winL.mouseup(ev({ clientX: 110, clientY: 70 }));
  const m = o.sent.at(-1);
  assert.equal(m.type, "snip-overlay-selected");
  assert.deepEqual({ ...m.rect }, { x: 10, y: 20, w: 100, h: 50 });
  assert.deepEqual({ ...m.view }, { w: 1000, h: 600 });
  assert.equal(m.dpr, 2);
  assert.deepEqual(Object.keys(o.winL), []);
});

test("a tiny click doesn't snip; the overlay stays up", () => {
  const o = loadOverlay();
  o.rootL.mousedown(ev({ clientX: 10, clientY: 20 }));
  o.winL.mouseup(ev({ clientX: 12, clientY: 21 }));
  assert.equal(o.sent.length, 0);
  assert.ok(o.winL.keydown);
});
