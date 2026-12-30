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
    extra: { addEventListener() {}, removeEventListener() {}, scrollBy() {}, createImageBitmap: async () => anything("bmp"), URL: FakeURL, ...extra },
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

/* ---------- setting a step number by hand (feature) ---------- */
function dropSteps(ed, n) {
  ed.get("selectTool")("step");
  for (let i = 0; i < n; i++) ed.get("onPointerDown")({ button: 0, x: 50 * (i + 1), y: 30, pointerId: 1, preventDefault() {} });
  ed.get("selectTool")("select");
  return plain(ed.get("active()").annotations.filter((o) => o.type === "step").map((o) => o.id));
}
const numbersOf = (ed, ids) => { const m = ed.get("stepNumbers")(ed.get("active()").annotations); return ids.map((id) => m.get(id)); };
// Give the script one real (stateful) element for #step-num; the stub hands out a new one per query.
function stepField(ed) {
  const el = { value: "", disabled: false, focused: 0, focus() { this.focused++; }, blur() {}, select() {}, addEventListener() {} };
  const doc = ed.ctx.document, old = doc.querySelector;
  doc.querySelector = (s) => (s === "#step-num" ? el : old(s));
  return el;
}
test("moveStep: the others shift, with no gaps or duplicates, and out-of-range numbers are clamped", () => {
  const ed = loadEditor();
  const snip = newSnip(ed), ids = dropSteps(ed, 4), move = ed.get("moveStep");
  assert.deepEqual(numbersOf(ed, ids), [1, 2, 3, 4]);
  assert.equal(move(snip.annotations, ids[3], 2), true);
  assert.deepEqual(numbersOf(ed, ids), [1, 3, 4, 2]);
  move(snip.annotations, ids[0], 99);
  assert.deepEqual(numbersOf(ed, ids), [4, 2, 3, 1]);
  move(snip.annotations, ids[0], -5);
  assert.deepEqual(numbersOf(ed, ids), [1, 3, 4, 2]);
  assert.equal(move(snip.annotations, ids[0], 1), false, "already number 1");
});
test("moveStep keeps the paint order: a marker covered by a shape stays covered", () => {
  const ed = loadEditor();
  const snip = newSnip(ed), ids = dropSteps(ed, 2);
  snip.annotations.splice(1, 0, { id: "r", type: "blur", x: 0, y: 0, w: 90, h: 90 });
  ed.get("moveStep")(snip.annotations, ids[0], 2);
  assert.deepEqual(plain(snip.annotations.map((o) => o.id)), [ids[0], "r", ids[1]]);
  assert.deepEqual(numbersOf(ed, ids), [2, 1]);
});
test("step number: one undo step per change; delete and new markers stay consistent", () => {
  const ed = loadEditor();
  const snip = newSnip(ed), ids = dropSteps(ed, 3), field = stepField(ed);
  const at = snip.histIndex;
  ed.get("state").selectedId = ids[2];
  field.value = "1"; ed.get("commitStepNumber")();
  assert.deepEqual(numbersOf(ed, ids), [2, 3, 1]);
  assert.equal(snip.histIndex, at + 1);
  assert.equal(field.value, 1);
  ed.get("commitStepNumber")();                   // the blur after Enter changes nothing
  assert.equal(snip.histIndex, at + 1);
  field.value = "abc"; ed.get("commitStepNumber")();
  assert.equal(field.value, 1, "not a number → the old one comes back");
  ed.get("undo")();
  assert.deepEqual(numbersOf(ed, ids), [1, 2, 3]);
  assert.equal(field.disabled, true);
  ed.get("redo")();
  assert.deepEqual(numbersOf(ed, ids), [2, 3, 1]);
  ed.get("state").selectedId = ids[2]; ed.get("deleteSelected")();
  assert.deepEqual(numbersOf(ed, ids), [1, 2, undefined]);
  ed.get("undo")();
  assert.deepEqual(numbersOf(ed, ids), [2, 3, 1]);
  const all = dropSteps(ed, 1);                   // a new marker always gets the last number
  assert.deepEqual(numbersOf(ed, all), [2, 3, 1, 4]);
});
test("step number by keyboard: ] and [ walk the markers in number order, a digit starts the field", () => {
  const ed = loadEditor();
  const snip = newSnip(ed), ids = dropSteps(ed, 3), field = stepField(ed);
  ed.get("moveStep")(snip.annotations, ids[2], 1);
  const key = (k) => ed.get("onKey")({ key: k, target: {}, preventDefault() {} });
  const picked = () => ids.indexOf(ed.get("state").selectedId);
  key("5"); assert.equal(field.focused, 0, "no marker selected → digits do nothing");
  key("]"); assert.equal(picked(), 2);
  key("]"); assert.equal(picked(), 0);
  key("["); key("["); assert.equal(picked(), 1, "wraps around");
  key("2"); assert.equal(field.focused, 1); assert.equal(field.value, "2");
});
test("a typed but unconfirmed number goes to the marker it was typed for, not the one clicked next", () => {
  const ed = loadEditor();
  newSnip(ed);
  const ids = dropSteps(ed, 3), field = stepField(ed);
  ed.get("state").selectedId = ids[2];
  field.value = "1"; ed.ctx.document.activeElement = field;
  ed.get("onPointerDown")({ button: 0, x: 50, y: 30, pointerId: 1, preventDefault() {} });   // click marker 1
  assert.equal(ed.get("state").selectedId, ids[0]);
  assert.deepEqual(numbersOf(ed, ids), [2, 3, 1]);
});

/* ---------- very tall snips ---------- */
test("frameMetrics: the frame's padding shrinks so a very tall picture stays inside the pixel budget", () => {
  const ed = loadEditor();
  const f = (w, h) => ed.get("frameMetrics")({ base: { width: w, height: h } });
  assert.equal(f(1200, 800).pad, 96);             // ordinary sizes are unchanged
  assert.equal(f(2880, 16384).pad, 1311);
  for (const [w, h] of [[1280, 52428], [2560, 26214], [1048, 64000], [5000, 13421]]) {
    const m = f(w, h);
    assert.ok(m.outW * m.outH <= ed.get("MAX_OUT_AREA"), `${w}x${h}`);
    assert.ok(m.pad > 100 && Math.max(m.outW, m.outH) <= 65500, `${w}x${h}`);
  }
});
test("a very tall snip is drawn smaller on screen, but pointer positions stay in picture px", () => {
  const ed = load("editor.js", { extra: { addEventListener() {}, innerHeight: 800 } });
  newSnip(ed, 1280, 52000);
  const view = ed.get("view"), fm = ed.get("frameMetrics(active())");
  assert.ok(view.width * view.height <= ed.get("MAX_VIEW_AREA") * 1.001);
  view.getBoundingClientRect = () => ({ left: 0, top: 0, width: fm.outW / 2, height: fm.outH / 2 });
  assert.equal(ed.get("scaleFactor()"), 2);
  assert.deepEqual(plain(ed.get("canvasPoint")({ clientX: (100 + fm.pad) / 2, clientY: (50000 + fm.pad) / 2 })), { x: 100, y: 50000 });
});
test("addSnip says when a long page was saved less sharp or cut off", () => {
  const ed = loadEditor(), said = [];
  ed.ctx.said = said; ed.get("toast = (m) => said.push(m)");
  const base = { width: 100, height: 100 };
  ed.get("addSnip")({ base, reduced: true });
  ed.get("addSnip")({ base, reduced: true, truncated: true });
  ed.get("addSnip")({ base });
  assert.equal(said.length, 2);
  assert.match(said[0], /less sharp/);
  assert.match(said[1], /cut off/);
});
test("quietRow cuts between text lines, not through one", () => {
  const ed = loadEditor();
  const w = 20, h = 60, data = new Uint8ClampedArray(w * h * 4).fill(255);
  for (let y = 0; y < h; y++) if (y < 20 || y >= 40) for (let x = 0; x < w; x += 2) data.fill(0, (y * w + x) * 4, (y * w + x) * 4 + 3);
  assert.equal(ed.get("quietRow")(data, w, h), 30);
});
test("OCR reads a snip over Tesseract's 32767 px limit in bands and puts the lines back in place", async () => {
  const heights = [];
  const worker = { terminate: async () => {}, recognize: async (img) => { heights.push(img.height); return { data: { text: `band ${heights.length}\n`, lines: [{ text: "x", bbox: { x0: 0, y0: 5, x1: 9, y1: 15 } }] } }; } };
  const ed = loadEditor({ extra: { Tesseract: { createWorker: async () => worker } } });
  ed.get("quietRow = () => 300");
  const out = await ed.get("ocrRecognize")({ width: 100, height: 40000, getContext: () => ({ getImageData: () => ({ data: [] }) }) });
  assert.ok(heights.every((v) => v <= 16384));
  assert.equal(heights.reduce((a, b) => a + b), 40000);
  assert.equal(out.text, "band 1\nband 2\nband 3");
  assert.deepEqual(plain(out.lines.map((l) => l.y0)), [5, heights[0] + 5, heights[0] + heights[1] + 5]);
});

/* ---------- saving ---------- */
// `reply` is what the encoding worker answers; an Error makes the worker fail to start.
function loadSaver(reply) {
  const jobs = [], toasts = [];
  const ed = loadEditor({ extra: { Worker: function (file) {
    this.postMessage = (msg) => { jobs.push({ file, ...msg }); setImmediate(() => (reply instanceof Error ? this.onerror(reply) : this.onmessage({ data: reply }))); };
    this.terminate = () => { jobs.at(-1).terminated = true; };
  } } });
  newSnip(ed);
  ed.ctx.__toast = (msg, kind, sticky) => toasts.push([msg, !!sticky]);
  ed.get("toast = __toast");
  return { ed, jobs, toasts };
}
test("canvasToBlob: encodes in the worker, not with the page's idle-time toBlob (regression)", async () => {
  const { ed, jobs } = loadSaver("the blob");
  const canvas = { toBlob: () => assert.fail("toBlob waits for idle time") };
  assert.equal(await ed.get("canvasToBlob")(canvas, "image/jpeg", 0.9), "the blob");
  assert.deepEqual([jobs[0].file, jobs[0].mime, jobs[0].quality, jobs[0].terminated], ["encode.js", "image/jpeg", 0.9, true]);
});
test("canvasToBlob: falls back to toBlob when the worker can't start or can't encode", async () => {
  for (const reply of [new Error("no worker"), null]) {
    const { ed } = loadSaver(reply);
    assert.equal(await ed.get("canvasToBlob")({ toBlob: (cb, mime) => cb("own " + mime) }, "image/png"), "own image/png");
  }
});
test("saveImage: says a save is under way before it paints and encodes", async () => {
  const { ed, jobs, toasts } = loadSaver("the blob");
  const done = ed.get("saveImage")();
  assert.deepEqual(toasts, [["Saving…", true]]);
  assert.equal(jobs.length, 0);
  await done;
  assert.equal(jobs.length, 1);
  assert.deepEqual(toasts.at(-1), ["Saved to Downloads", false]);
});
test("saveImage: a failure replaces the Saving message", async () => {
  const { ed, toasts } = loadSaver("the blob");
  ed.get("compose = () => { throw new Error('out of memory'); }");
  await ed.get("saveImage")();
  assert.deepEqual(toasts.at(-1), ["Couldn't save: out of memory", false]);
});
test("addSnip: says when the page grew during the capture, unless the bottom was cut off anyway", () => {
  const { ed, toasts } = loadSaver("");
  const add = (o) => ed.get("addSnip")({ base: { width: 400, height: 300 }, mode: "fullpage", source: "x", ...o });
  add({ grew: true }); add({ grew: true, truncated: true }); add({});
  assert.equal(toasts.length, 2);
  assert.match(toasts[0][0], /kept growing/);
  assert.match(toasts[1][0], /cut off/);
});
test("addSnip: says when the capture was stopped early", () => {
  const { ed, toasts } = loadSaver("");
  ed.get("addSnip")({ base: { width: 400, height: 300 }, mode: "fullpage", source: "x", stopped: true, reduced: true });
  assert.equal(toasts.length, 1);
  assert.match(toasts[0][0], /Stopped early/);
});

/* ---------- what OCR reads ---------- */
test("ocrImage: leaves out the step markers only, at the picture's own size", () => {
  const ed = loadEditor(), snip = newSnip(ed), drawn = [];
  snip.annotations = ["arrow", "step", "text", "blur", "step"].map((type, i) => ({ id: String(i), type }));
  ed.ctx.__draw = (_c, _b, o) => drawn.push(o.type);
  ed.get("drawOp = __draw");
  const c = ed.get("ocrImage")(snip);
  assert.deepEqual(drawn, ["arrow", "text", "blur"]);
  assert.deepEqual([c.width, c.height], [400, 300]);
});

/* ---------- 2x export ---------- */
test("compose: at 2x the drawing is scaled, not the finished picture", () => {
  const ed = loadEditor(), snip = newSnip(ed), scales = [], create = ed.ctx.document.createElement;
  ed.ctx.document.createElement = () => ({ getContext: () => new Proxy({}, { get: (_t, k) => (k === "scale" ? (x, y) => scales.push([x, y]) : k === "getTransform" ? () => ({ a: 2 }) : k === "createLinearGradient" ? () => ({ addColorStop() {} }) : () => {}), set: () => true }) });
  const fm = ed.get("frameMetrics")(snip), c = ed.get("compose")(snip, 2);
  ed.ctx.document.createElement = create;   // the editor's own start-up is still running
  assert.deepEqual([c.width, c.height], [fm.outW * 2, fm.outH * 2]);
  assert.deepEqual(scales, [[2, 2]]);
});
test("fitsDouble: respects the side and area limits", () => {
  const f = loadEditor().get("fitsDouble");
  assert.equal(f({ outW: 1280, outH: 25000 }), true);
  assert.equal(f({ outW: 1280, outH: 27000 }), false, "area");
  assert.equal(f({ outW: 300, outH: 32000 }), true);
  assert.equal(f({ outW: 300, outH: 32001 }), false, "side");
});
test("encodeSnip: 2x when it fits, otherwise 1x and says so; also when the browser fails at 2x", async () => {
  const { ed } = loadSaver("blob"), used = [];
  let failAt = 0;
  ed.ctx.__export = (_s, _m, scale) => { used.push(scale); if (scale === failAt) throw new Error("no memory"); return {}; };
  ed.get("exportCanvas = __export");
  const run = async (w, h) => { used.length = 0; const r = await ed.get("encodeSnip")({ base: { width: w, height: h } }, "image/png"); return [r.blob, r.tooBig, used.join()]; };
  ed.get("state.frame.enabled = false");
  assert.deepEqual(await run(400, 300), ["blob", false, "1"]);
  ed.get("state.exportScale = 2");
  assert.deepEqual(await run(400, 300), ["blob", false, "2"]);
  assert.deepEqual(await run(1280, 52000), ["blob", true, "1"]);
  failAt = 2;
  assert.deepEqual(await run(400, 300), ["blob", true, "2,1"]);
});
test("saveImage: says when 2x was too big", async () => {
  const { ed, toasts } = loadSaver("the blob");
  ed.get("state.exportScale = 2"); ed.get("fitsDouble = () => false");
  await ed.get("saveImage")();
  assert.match(toasts.at(-1)[0], /Saved at 1× — too big for 2×/);
});
test("the export size is remembered with the other settings", async () => {
  let stored = { snipSettings: { exportScale: 2 } };
  const chrome = chromeStub({ storage: { local: { get: async () => stored, set: async (v) => { stored = v; } } } });
  const ed = loadEditor({ chrome });
  await ed.get("loadSettings")();
  assert.equal(ed.get("state.exportScale"), 2);
  ed.get("state.exportScale = 1"); ed.get("saveSettings")();
  assert.equal(stored.snipSettings.exportScale, 1);
  stored = { snipSettings: { exportScale: 9 } };
  await ed.get("loadSettings")();
  assert.equal(ed.get("state.exportScale"), 1);
});

/* ---------- marks through a crop ---------- */
const step = (id, x, y, seq) => ({ id, type: "step", x, y, r: 20, color: "#ef4444", seq });
test("crop: marks stay marks, moved with the picture; undo and redo bring back each side whole", () => {
  const ed = loadEditor(), snip = newSnip(ed);
  snip.annotations = [
    { id: "r", type: "rect", x: 120, y: 90, w: 50, h: 40, color: "#f00", width: 4 },
    { id: "a", type: "arrow", x1: 110, y1: 80, x2: 160, y2: 120, color: "#f00", width: 4 },
    { id: "p", type: "pen", points: [{ x: 101, y: 61 }, { x: 140, y: 100 }], color: "#f00", width: 4 },
    { id: "b", type: "blur", x: 90, y: 50, w: 60, h: 30 },
    step("s", 150, 100, 1),
  ];
  ed.get("pushHistory")(snip);
  const before = plain(snip.annotations), base = snip.base;
  ed.get("applyCrop")(snip, { x: 100, y: 60, w: 200, h: 150 });
  const by = Object.fromEntries(plain(snip.annotations).map((o) => [o.id, o]));
  assert.deepEqual(Object.keys(by), ["r", "a", "p", "b", "s"]);
  assert.deepEqual([by.r.x, by.r.y, by.r.w], [20, 30, 50]);
  assert.deepEqual([by.a.x1, by.a.y1, by.a.x2, by.a.y2], [10, 20, 60, 60]);
  assert.deepEqual(by.p.points, [{ x: 1, y: 1 }, { x: 40, y: 40 }]);
  assert.deepEqual([by.b.x, by.b.y, by.b.w], [-10, -10, 60], "it ends at the edge, but keeps its shape");
  assert.deepEqual([by.s.x, by.s.y], [50, 40]);
  ed.get("undo")();
  assert.equal(snip.base, base);
  assert.deepEqual(plain(snip.annotations), before);
  ed.get("redo")();
  assert.equal(snip.base.width, 200);
  assert.deepEqual(plain(snip.annotations), Object.values(by));
});
test("crop: marks wholly outside go, the steps left are renumbered and it says so", () => {
  const { ed, toasts } = loadSaver(""), snip = ed.get("active()");
  snip.annotations = [step("s1", 30, 30, 1), step("s2", 150, 100, 2), step("s3", 200, 100, 3)];
  ed.get("applyCrop")(snip, { x: 100, y: 60, w: 200, h: 150 });
  assert.deepEqual([...ed.get("stepNumbers")(snip.annotations)], [["s2", 1], ["s3", 2]]);
  assert.match(toasts.at(-1)[0], /renumbered/);
  toasts.length = 0;
  ed.get("applyCrop")(snip, { x: 0, y: 0, w: 150, h: 150 });
  assert.equal(toasts.length, 0);
});
test("markShows: a mark counts only if its paint reaches the picture, not just its box", () => {
  const shows = (o) => loadShows({ width: 4, ...o }, 100, 100), loadShows = loadEditor().get("markShows");
  assert.equal(shows({ type: "rect", x: -20, y: -20, w: 140, h: 140 }), false, "a frame around the picture");
  assert.equal(shows({ type: "rect", x: -20, y: 50, w: 140, h: 140 }), true);
  assert.equal(shows({ type: "ellipse", x: -100, y: -100, w: 300, h: 300 }), false);
  assert.equal(shows({ type: "ellipse", x: -5, y: -5, w: 110, h: 110 }), true, "it crosses the corners");
  assert.equal(shows({ type: "arrow", x1: -90, y1: 50, x2: 50, y2: -90 }), false, "past the corner");
  assert.equal(shows({ type: "arrow", x1: -50, y1: 50, x2: 150, y2: 50 }), true, "straight through");
  assert.equal(shows({ type: "pen", points: [{ x: -50, y: -50 }, { x: 150, y: 150 }] }), true, "no point inside, the line is");
  assert.equal(shows({ type: "pen", points: [{ x: -50, y: 0 }, { x: -50, y: 90 }] }), false);
  assert.equal(shows({ type: "highlight", width: 10, points: [{ x: -14, y: 0 }, { x: -14, y: 90 }] }), true, "painted 3x as wide");
  assert.equal(shows({ type: "blur", x: -20, y: -20, w: 140, h: 140 }), true, "it fills its box");
  assert.equal(shows({ type: "blur", x: -20, y: 0, w: 20, h: 40 }), false);
  assert.equal(shows({ type: "step", x: -21, y: 50, r: 20 }), true);
  assert.equal(shows({ type: "step", x: -30, y: 50, r: 20 }), false);
});
test("drawBlur: samples and paints only inside the picture, so no block is see-through (regression)", () => {
  const ed = loadEditor(), calls = [], create = ed.ctx.document.createElement;
  const rec = (name) => new Proxy({}, { get: (_t, k) => (k === "drawImage" ? (_i, ...a) => calls.push([name, ...a]) : () => {}), set: () => true });
  ed.ctx.document.createElement = () => ({ getContext: () => rec("sample") });
  const base = { width: 200, height: 100 };
  ed.get("drawBlur")(rec("paint"), base, { x: -50, y: 80, w: 150, h: 60 });
  assert.deepEqual(calls, [["sample", 0, 80, 100, 20, 0, 0, 7, 1], ["paint", 0, 0, 7, 1, 0, 80, 100, 20]]);
  calls.length = 0;
  ed.get("drawBlur")(rec("paint"), base, { x: 10.4, y: 10.4, w: 20.4, h: 20.4 });
  assert.deepEqual(calls[1].slice(-4), [10, 10, 21, 21], "part-covered pixels are covered whole");
  calls.length = 0;
  ed.get("drawBlur")(rec("paint"), base, { x: 200, y: 0, w: 50, h: 50 });
  assert.equal(calls.length, 0);
  ed.ctx.document.createElement = create;
});
test("drawBlur: the blocks grow with the area, so large letters can't be read through it", () => {
  const block = loadEditor().get("blurBlock");
  assert.equal(block(300, 20), 14, "a line of text, as before");
  assert.equal(block(400, 120), 30, "four rows over a big heading");
  assert.equal(block(120, 400), 30);
  assert.equal(block(2000, 1500), 60, "a whole page stays recognizable as a page");
});

test("extracted text on show goes when a blur or crop may hide part of it, and stays for other marks", () => {
  const ed = loadEditor(), snip = newSnip(ed), doc = ed.ctx.document, old = doc.querySelector, box = { value: "" };
  doc.querySelector = (s) => (s === "#ocr-text" ? box : old(s));
  const add = (o) => { snip.annotations.push(o); ed.get("pushHistory")(snip); };
  box.value = "secret"; add({ id: "r", type: "rect", x: 1, y: 1, w: 9, h: 9 });
  assert.equal(box.value, "secret");
  add({ id: "b", type: "blur", x: 1, y: 1, w: 9, h: 9 });
  assert.equal(box.value, "");
  ed.get("undo")(); box.value = "secret"; ed.get("redo")();
  assert.equal(box.value, "", "redo puts the blur back");
  box.value = "secret"; ed.get("applyCrop")(snip, { x: 0, y: 0, w: 50, h: 50 });
  assert.equal(box.value, "");
});
test("undo and redo leave Grab-text mode: its words were read from the other state", () => {
  const ed = loadEditor(), snip = newSnip(ed);
  snip.annotations.push({ id: "b", type: "blur", x: 1, y: 1, w: 9, h: 9 }); ed.get("pushHistory")(snip);
  ed.get("undo")();
  ed.get("state").textSelect = true;
  ed.get("redo")();
  assert.equal(ed.get("state").textSelect, false);
});

/* ---------- blank captures ---------- */
// A picture given as px(x, y) → 32-bit colour; counts how many pixels are read.
function blankTester(w, h, px) {
  const ed = loadEditor(), create = ed.ctx.document.createElement, out = { read: 0 };
  ed.ctx.document.createElement = () => {
    let top = 0;
    return { getContext: () => ({ clearRect() {}, drawImage: (_p, _x, y) => { top = y; }, getImageData: (_x, _y, cw, n) => {
      const a = new Uint32Array(cw * n); out.read += a.length;
      for (let i = 0; i < a.length; i++) a[i] = px(i % cw, top + Math.floor(i / cw));
      return { data: { buffer: a.buffer } };
    } }) };
  };
  out.blank = ed.get("isBlank")({ width: w, height: h });
  ed.ctx.document.createElement = create;
  return out;
}
test("isBlank: one flat colour or see-through is blank; a single other pixel anywhere is not", () => {
  assert.equal(blankTester(1500, 1500, () => 0xffffffff).blank, true);
  assert.equal(blankTester(1500, 1500, () => 0).blank, true);
  assert.equal(blankTester(1500, 1500, (x, y) => (x === 1499 && y === 1499 ? 0xfffefefe : 0xffffffff)).blank, false);
});
test("isBlank: a very large picture with content is settled in the first strip", () => {
  const r = blankTester(1280, 52000, (_x, y) => (y === 300 ? 0xff000000 : 0xffffffff));
  assert.equal(r.blank, false);
  assert.ok(r.read <= 1024 * 1024);
});
test("Try again: the new capture replaces the blank snip, but not one that was kept or marked", () => {
  const ed = loadEditor(), base = { width: 100, height: 100 };
  const add = (o) => { ed.get("addSnip")({ base, mode: "visible", source: "x", ...o }); return ed.get("active()"); };
  const other = add({}), b1 = add({ blank: true, tabId: 4 });
  const n1 = add({ replaces: b1.id });
  assert.deepEqual(plain(ed.get("state").snips.map((s) => s.id)), [other.id, n1.id]);
  const b2 = add({ blank: true }); ed.get("keepBlank")();
  assert.equal(b2.blank, false);
  add({ replaces: b2.id });
  assert.ok(ed.get("state").snips.includes(b2));
  const b3 = add({ blank: true }); ed.get("applyCrop")(b3, { x: 0, y: 0, w: 50, h: 50 });
  add({ replaces: b3.id });
  assert.ok(ed.get("state").snips.includes(b3));
});
test("Try again: asks the worker for the same page; a failed capture leaves the snips alone", async () => {
  const sent = [], shown = []; let hear;
  const chrome = chromeStub();
  chrome.runtime.sendMessage = async (m) => { sent.push(plain(m)); };
  chrome.runtime.onMessage.addListener = (f) => { hear = f; };
  const ed = loadEditor({ chrome });
  ed.ctx.__show = (w) => shown.push(w); ed.get("show = __show");
  ed.get("addSnip")({ base: { width: 9, height: 9 }, mode: "fullpage", source: "x", blank: true, tabId: 4 });
  const snip = ed.get("active()");
  await ed.get("retryCapture")();
  assert.deepEqual(sent, [{ type: "snip-retry", mode: "fullpage", tabId: 4, snipId: snip.id }]);
  let answer; hear({ type: "snip-again", error: "no", snipId: snip.id }, {}, (r) => { answer = r; });
  assert.equal(answer.ok, true);
  assert.equal(ed.get("active()"), snip);
  assert.equal(shown.at(-1), "editor");
});
test("a failed or empty screen capture keeps the snip being edited", async () => {
  const ed = loadEditor(), snip = newSnip(ed), shown = [];
  await new Promise((r) => setTimeout(r, 5));     // let the editor's own start-up end
  ed.ctx.__show = (w) => shown.push(w); ed.get("show = __show");
  ed.get('chooseDesktopMedia = async () => "id"');
  for (const grab of ['async () => { throw new Error("no") }', "async () => ({ width: 0, height: 0 })"]) {
    ed.get("grabDesktopFrame = " + grab);
    await ed.get("captureDesktop")();
    assert.equal(ed.get("active()"), snip);
    assert.equal(ed.get("state").snips.length, 1);
    assert.equal(shown.at(-1), "editor");
  }
});
