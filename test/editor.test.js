"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { load, chromeStub, anything } = require("./harness");

// editor.js boots against stubbed DOM; tests then drive its real functions.
function loadEditor({ chrome = chromeStub(), extra = {} } = {}) {
  const urls = { created: 0, revoked: [] };
  const FakeURL = { createObjectURL: () => `blob:${++urls.created}`, revokeObjectURL: (u) => urls.revoked.push(u) };
  const ed = load("editor.js", {
    chrome,
    extra: { addEventListener() {}, removeEventListener() {}, createImageBitmap: async () => anything("bmp"), URL: FakeURL, ...extra },
  });
  // Pointer → content-space mapping depends on layout; tests pass content coords directly.
  ed.get("canvasPoint = (e) => ({ x: e.x, y: e.y })");
  ed.get("scaleFactor = () => 1");               // 1 content px per screen px
  return { ...ed, urls };
}
function newSnip(ed, w = 400, h = 300) {
  ed.get("addSnip")({ base: { width: w, height: h }, mode: "visible", source: "example.com" });
  return ed.get("active()");
}
const plain = (o) => JSON.parse(JSON.stringify(o));

/* ---------- crop math ---------- */
test("clampRect: an in-bounds rect is unchanged", () => {
  const ed = loadEditor();
  assert.deepEqual(plain(ed.get("clampRect")({ x: 10, y: 20, w: 100, h: 50 }, 400, 300)), { x: 10, y: 20, w: 100, h: 50 });
});
test("clampRect: a crop dragged past the top-left keeps its far edge (regression)", () => {
  const ed = loadEditor();
  // Old code clamped only the origin: x=0 but w stayed 150, so the crop slid 50px right.
  assert.deepEqual(plain(ed.get("clampRect")({ x: -50, y: -20, w: 150, h: 120 }, 400, 300)), { x: 0, y: 0, w: 100, h: 100 });
});
test("clampRect: past the bottom-right is trimmed; fully outside is empty", () => {
  const ed = loadEditor();
  const f = ed.get("clampRect");
  assert.deepEqual(plain(f({ x: 350, y: 250, w: 100, h: 100 }, 400, 300)), { x: 350, y: 250, w: 50, h: 50 });
  assert.equal(f({ x: 500, y: 0, w: 10, h: 10 }, 400, 300).w, 0);
});

/* ---------- history stack ---------- */
test("history: push / undo / redo / branch truncation / no-op guard", () => {
  const ed = loadEditor();
  const snip = newSnip(ed);
  const push = ed.get("pushHistory"), undo = ed.get("undo"), redo = ed.get("redo");
  assert.equal(snip.history.length, 1);
  snip.annotations.push({ id: "a", type: "rect", x: 1, y: 1, w: 10, h: 10, color: "#f00", width: 2 });
  push(snip);
  snip.annotations.push({ id: "b", type: "rect", x: 5, y: 5, w: 10, h: 10, color: "#f00", width: 2 });
  push(snip);
  assert.equal(snip.histIndex, 2);
  push(snip);                                    // unchanged state → no new step
  assert.equal(snip.history.length, 3);
  undo();
  assert.deepEqual(plain(snip.annotations.map((o) => o.id)), ["a"]);
  undo(); undo();                                 // extra undo is a no-op at the bottom
  assert.equal(snip.histIndex, 0);
  assert.equal(snip.annotations.length, 0);
  redo();
  assert.deepEqual(plain(snip.annotations.map((o) => o.id)), ["a"]);
  snip.annotations.push({ id: "c", type: "ellipse", x: 0, y: 0, w: 9, h: 9, color: "#00f", width: 2 });
  push(snip);                                     // new branch drops the old redo ("b")
  assert.equal(snip.history.length, 3);
  redo();
  assert.deepEqual(plain(snip.annotations.map((o) => o.id)), ["a", "c"]);
});
test("history: snapshots are deep copies (mutating a live op doesn't rewrite the past)", () => {
  const ed = loadEditor();
  const snip = newSnip(ed);
  snip.annotations.push({ id: "p", type: "pen", color: "#000", width: 2, points: [{ x: 1, y: 1 }, { x: 2, y: 2 }] });
  ed.get("pushHistory")(snip);
  snip.annotations[0].points[0].x = 99;
  ed.get("pushHistory")(snip);
  ed.get("undo")();
  assert.equal(snip.annotations[0].points[0].x, 1);
});
test("history: undo/redo are ignored mid-drag so the gesture can't wipe the redo branch (regression)", () => {
  const ed = loadEditor();
  const snip = newSnip(ed);
  snip.annotations.push({ id: "a", type: "rect", x: 1, y: 1, w: 10, h: 10, color: "#f00", width: 2 });
  ed.get("pushHistory")(snip);
  ed.get('draft = { type: "rect", color: "#f00", width: 2, x1: 0, y1: 0, x2: 50, y2: 50 }');
  ed.get("undo")();
  assert.equal(snip.histIndex, 1, "undo must not run while a shape is being drawn");
  ed.get("draft = null");
  ed.get("undo")();
  assert.equal(snip.histIndex, 0);
});
test("crop: applyCrop records one undo step and undo restores the original base", () => {
  const ed = loadEditor();
  const snip = newSnip(ed);
  const before = snip.base;
  ed.get("applyCrop")(snip, { x: -10, y: -10, w: 60, h: 60 });
  assert.notEqual(snip.base, before);
  assert.equal(snip.base.width, 50);
  assert.equal(snip.base.height, 50);
  ed.get("undo")();
  assert.equal(snip.base, before);
});

/* ---------- OCR staleness ---------- */
test("ocrStillValid: an OCR result is discarded if the snip was edited mid-run (regression)", () => {
  const ed = loadEditor();
  const snip = newSnip(ed);
  const valid = ed.get("ocrStillValid");
  const snapAtStart = snip.history[snip.histIndex];
  assert.equal(valid(snip, snapAtStart), true);
  snip.annotations.push({ id: "z", type: "blur", x: 0, y: 0, w: 50, h: 20 });   // user redacts during OCR
  ed.get("pushHistory")(snip);
  assert.equal(valid(snip, snapAtStart), false);
  ed.get("undo")();                               // back to the exact same snapshot → valid again
  assert.equal(valid(snip, snapAtStart), true);
});

/* ---------- export / clipboard / downloads ---------- */
test("copyImage hands ClipboardItem a promise so a slow encode can't lose user activation (regression)", async () => {
  let item = null, written = false;
  const ed = loadEditor({ extra: {
    ClipboardItem: function (data) { item = data; },
    navigator: { clipboard: { write: async () => { written = true; } } },
  } });
  newSnip(ed);
  await ed.get("copyImage")();
  assert.ok(written);
  assert.equal(typeof item["image/png"].then, "function", "expected a Promise<Blob>, not an awaited Blob");
});
test("download resolves false (no success toast) when Chrome refuses, and revokes the URL", async () => {
  const chrome = chromeStub();
  chrome.downloads.download = (_o, cb) => { chrome.runtime.lastError = { message: "blocked" }; cb(undefined); chrome.runtime.lastError = null; };
  const ed = loadEditor({ chrome });
  const ok = await ed.get("download")({}, "a.png");
  assert.equal(ok, false);
  assert.deepEqual(ed.urls.revoked, ["blob:1"]);
});
test("download revokes the object URL if the download already finished before the callback (regression)", async () => {
  const chrome = chromeStub();
  chrome.downloads.download = (_o, cb) => cb(7);
  chrome.downloads.search = (_q, cb) => cb([{ id: 7, state: "complete" }]);
  const ed = loadEditor({ chrome });
  assert.equal(await ed.get("download")({}, "a.png"), true);
  assert.deepEqual(ed.urls.revoked, ["blob:1"]);
  assert.equal(ed.get("objectUrls").size, 0);
});

/* ---------- desktop capture ---------- */
test("grabDesktopFrame stops the screen stream even when grabbing the frame fails (regression)", async () => {
  let stopped = 0;
  const stream = { getTracks: () => [{ stop: () => stopped++ }] };
  const ed = loadEditor({ extra: { navigator: { clipboard: {}, mediaDevices: { getUserMedia: async () => stream } } } });
  const doc = ed.ctx.document;
  doc.createElement = (tag) => {
    if (tag === "canvas") throw new Error("canvas exploded");
    const v = anything(tag); v.play = async () => {}; v.videoWidth = 640; v.videoHeight = 480; return v;
  };
  await assert.rejects(ed.get("grabDesktopFrame")("id"), /canvas exploded/);
  assert.equal(stopped, 1);
});

/* ---------- numbered step markers (feature) ---------- */
test("step tool: each click adds a marker + one undo step, and the tool stays active", () => {
  const ed = loadEditor();
  const snip = newSnip(ed);
  ed.get("selectTool")("step");
  const down = ed.get("onPointerDown");
  down({ button: 0, x: 20, y: 30, pointerId: 1, preventDefault() {} });
  down({ button: 0, x: 80, y: 30, pointerId: 1, preventDefault() {} });
  assert.equal(snip.annotations.length, 2);
  assert.ok(snip.annotations.every((o) => o.type === "step" && o.id));
  assert.equal(snip.annotations[0].r, ed.get("stepRadius")(ed.get("state").width));
  assert.equal(snip.histIndex, 2);
  assert.equal(ed.get("state").tool, "step");
  ed.get("undo")();
  assert.equal(snip.annotations.length, 1);
});
test("stepNumbers: numbers follow order among steps and renumber after a delete", () => {
  const ed = loadEditor();
  const nums = ed.get("stepNumbers");
  const ops = [{ id: "s1", type: "step" }, { id: "r", type: "rect" }, { id: "s2", type: "step" }, { id: "s3", type: "step" }];
  assert.deepEqual([...nums(ops)], [["s1", 1], ["s2", 2], ["s3", 3]]);
  assert.deepEqual([...nums(ops.filter((o) => o.id !== "s2"))], [["s1", 1], ["s3", 2]]);
});
test("step geometry: bbox, corner-only handles, move, and resize keep it a circle", () => {
  const ed = loadEditor();
  const o = { id: "s", type: "step", x: 100, y: 100, r: 20, color: "#ef4444" };
  assert.deepEqual(plain(ed.get("getBBox")(o)), { x: 80, y: 80, w: 40, h: 40 });
  assert.deepEqual(plain(ed.get("handlePoints")(o).map((h) => h.name).sort()), ["ne", "nw", "se", "sw"]);
  ed.get("applyMove")(o, { ...o }, 10, -5);
  assert.deepEqual([o.x, o.y], [110, 95]);
  const orig = { ...o };
  ed.get("applyResize")(o, { handle: "se", orig, origBBox: ed.get("getBBox")(orig) }, { x: 150, y: 135 });
  assert.equal(o.r, 30);                          // box 60x60 → radius 30, centred in it
  assert.deepEqual([o.x, o.y], [120, 105]);
});
test("contrastText picks readable digits for light and dark fills", () => {
  const ed = loadEditor();
  const c = ed.get("contrastText");
  assert.equal(c("#ffffff"), "#111827");
  assert.equal(c("#111827"), "#ffffff");
  assert.equal(c("#ef4444"), "#ffffff");
  assert.equal(c("#3b82f6"), "#ffffff");
  assert.equal(c("not-a-color"), "#ffffff");
});
test("step markers are hotkeyed to N", () => {
  const ed = loadEditor();
  newSnip(ed);
  ed.get("onKey")({ key: "n", target: {}, preventDefault() {} });
  assert.equal(ed.get("state").tool, "step");
});
