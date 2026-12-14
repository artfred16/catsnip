"use strict";
// Load an extension script (plain, non-module JS) into a fresh vm context with minimal chrome.* and
// DOM stubs, so its pure functions can be unit-tested exactly as shipped — no build step, no deps.
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const ROOT = path.join(__dirname, "..");

// A do-anything stand-in for DOM nodes / canvas contexts: every property is another stub, every
// call returns a stub, assignments are accepted. `then` is undefined so it is never mistaken for a
// promise (top-level `await` on it would hang).
function anything(name = "stub") {
  const store = {};
  const fn = function () { return anything(name + "()"); };
  return new Proxy(fn, {
    get(_t, k) {
      if (k === "then") return undefined;
      if (k === Symbol.toPrimitive) return () => 0;
      if (k === Symbol.iterator) return function* () {};
      if (k in store) return store[k];
      return (store[k] = anything(name + "." + String(k)));
    },
    set(_t, k, v) { store[k] = v; return true; },
    apply() { return anything(name + "()"); },
    construct() { return anything("new " + name); },
  });
}

function chromeStub(overrides = {}) {
  const ev = () => ({ addListener() {}, removeListener() {} });
  return {
    runtime: { onMessage: ev(), lastError: null, getURL: (p) => "chrome-extension://test/" + p, sendMessage: async () => ({}) },
    commands: { onCommand: ev(), getAll: async () => [] },
    tabs: { query: async () => [], get: async () => null, create: (_p, cb) => cb && cb({ id: 1 }), onRemoved: ev(), onUpdated: ev() },
    scripting: { executeScript: async () => [], insertCSS: async () => {} },
    downloads: { onChanged: ev(), download: (_o, cb) => cb && cb(1), search: (_q, cb) => cb && cb([]) },
    storage: { local: { get: async () => ({}), set: async () => {} } },
    desktopCapture: { chooseDesktopMedia() {} },
    ...overrides,
  };
}

function load(file, { chrome = chromeStub(), extra = {} } = {}) {
  const doc = anything("document");
  const ctx = {
    console, setTimeout, clearTimeout, setInterval, clearInterval, URL, URLSearchParams, Blob, Map, Set,
    chrome,
    document: doc,
    location: { search: "", pathname: "/editor.html" },
    history: { replaceState() {} },
    navigator: { clipboard: {} },
    indexedDB: anything("indexedDB"),
    requestAnimationFrame: (f) => setTimeout(f, 0),
    ...extra,
  };
  ctx.window = ctx; ctx.self = ctx; ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(ROOT, file), "utf8"), ctx, { filename: file });
  // Top-level `const`/`function` live in the context's script scope — read them by evaluating.
  return { ctx, get: (expr) => vm.runInContext(expr, ctx) };
}

module.exports = { load, chromeStub, anything, ROOT };
