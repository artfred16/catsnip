# CLAUDE.md

Guidance for working in this repo.

**Snip** is a Manifest V3 Chrome extension that captures a screenshot — a dragged region,
the visible tab, a full scrollable page, or **any screen / app window outside the browser**
— then crops, annotates, OCRs, copies, and saves it. See `README.md` for the user-facing
overview and `GUIDELINES.md` for development conventions.

## Quick facts

- **No build step, no framework, no `npm install`.** Plain ES2020+ JavaScript with
  HTML/CSS. Editing a source file *is* the change — just reload the unpacked extension at
  `chrome://extensions`. There is no transpile/bundle stage.
- **No runtime network access of any kind.** Everything happens locally in the browser,
  including OCR (the Tesseract engine is vendored under `lib/tesseract/`). This is a hard
  invariant — see [Invariants](#invariants--do-not-break).
- `node` is used by `build.sh` (to read `version` from `manifest.json`) and to run the unit
  tests. Icons are hand-written SVGs rasterized via the LogoLoom MCP kit (or headless Chrome +
  `sips`). `fetch-ocr.sh` (curl) vendors the OCR engine once. None of these are runtime
  dependencies of the extension.
- **Unit tests:** `node --test` (Node's built-in runner, zero deps). `test/harness.js` loads the
  shipped scripts as-is into a `node:vm` context with `chrome.*` + DOM stubs and pulls out their
  functions — no build, no export plumbing. Cover pure logic (crop/region math, stitching, history,
  step markers) there; still smoke-test real capture by hand (see `GUIDELINES.md`).
- Current version: `manifest.json` → `version` (currently `1.2.0`).

## Commands

| Task | Command | Output |
| --- | --- | --- |
| Package the Web Store zip | `./build.sh` | `dist/snip-v<version>.zip` |
| Run the unit tests | `node --test` | `test/*.test.js` (pass/fail) |
| Regenerate icons | LogoLoom kit, or `./icons/render-icons.sh` (fallback) | `icons/icon{16,32,48,128}.png` |
| Vendor the OCR engine (one-time) | `./fetch-ocr.sh` | `lib/tesseract/*` |

Each has a matching skill in `.claude/skills/` — see [Skills](#skills). Cutting a release
(bump → build → tag → GitHub release) is the `cut-release` skill.

## Architecture / file map

| File | Role | Key symbols |
| --- | --- | --- |
| `manifest.json` | MV3 manifest: name, permissions, `action` popup, `background` service worker, `snip-region` command, `wasm-unsafe-eval` CSP (for OCR). | — |
| `popup.html/.css/.js` | **Launcher.** Pick a mode (region / visible / full page / screen-or-window); message the worker and close so the overlay or desktop picker can take focus. | `start`, `PAGE_MODES`, `RESTRICTED` |
| `background.js` | **Service worker.** Runs the three in-browser engines and hands a captured snip to the editor as a Blob via IndexedDB. | `startSnip`, `captureFullPage`, `pageProgress`, `fullPageRuns`, `cropToRegion`, `idbPut`/`idbPrune`, `pendingRegion`, `MAX_DIM`/`MAX_AREA` |
| `overlay.js` / `overlay.css` | **Region marquee** (injected content script). Shows the frozen clean shot and reports the dragged rectangle (CSS px + dpr). | `snip-overlay-selected`, `snip-overlay-cancel` |
| `editor.html/.css/.js` | **Editor tab.** Claims the snip (or captures a desktop frame here), then crop / annotate / OCR / gallery / copy / save / ZIP. | `addSnip`, `isBlank`, `render`, `drawOp`, `applyCrop`, `markShows`, `runOCR`, `captureDesktop`, history (`pushHistory`/`undo`/`redo`) |
| `encode.js` | **Encoding worker** of the editor page: bitmap in, PNG/JPEG Blob out. | — |
| `lib/jszip.min.js` | **Vendored** ZIP lib for "Save all". No network/CDN. | — |
| `lib/tesseract/*` | **Vendored** OCR engine + English model (via `fetch-ocr.sh`; gitignored). Loaded only from local URLs. | — |
| `icons/icon.svg`, `icons/icon-16.svg` | Hand-written icon sources (white cat head in corner brackets + yellow scissors; simplified 16px variant). `render-icons.sh` is the no-MCP rasterizer. | — |
| `test/*.test.js`, `test/harness.js` | `node --test` unit tests; the harness runs the real scripts in a `vm` with stubs. | `load`, `chromeStub`, `anything` |
| `about.html/.css/.js` | **About page**, opened in a tab from the popup footer: icon, tagline, version (from the manifest), Buy me a coffee, releases page, portfolio. Static links only. | — |
| `build.sh` | Packages a whitelisted Web Store zip (manifest at root). | — |

## The four capture modes (the most important behavior)

A snip is captured one of four ways; the result always lands in the **editor tab**.

1. **Region** (`background.js → startSnip("region")`). `captureVisibleTab` grabs a CLEAN
   shot *before* any overlay exists, then `overlay.js` is injected to freeze that image and
   let the user drag a marquee. The worker crops the clean shot to the selected rectangle
   (`cropToRegion`, scaled by `devicePixelRatio`). Capturing before injecting is why the
   overlay never appears in the result.
2. **Visible** — `captureVisibleTab` of the current viewport; no overlay (crop in the editor).
3. **Full page** — `captureFullPage` detects the dominant scroller (the **window or an inner
   container** — `pageMetrics` tags it; SPAs often scroll a div, not the window), scrolls it,
   and stitches tiles cropped to the scroller's on-screen rect into one tall image. `planFullPage`
   caps it by `MAX_DIM` (64000) **and** `MAX_AREA` (memory budget, 64M px); a page that doesn't fit
   at the screen's sharpness is saved at 1 px per CSS px (`reduced`) before anything is cut; stays under `captureVisibleTab`'s rate
   limit (`CAPTURE_GAP_MS`); stops if scrolling stalls and trims the blank tail; restores scroll.
   `position:fixed`/`sticky` bars (headers/footers/CTAs) are tagged (`pageMarkFixed`) and shown
   on the **first tile only** (`pageSetFixedHidden`), so they don't repeat down every cut.
   The pre-pass re-measures as it scrolls (`pageHeight`), so lazy-loaded parts are captured too, up to
   the caps; a page that still grows after that is flagged (`grew`) and the editor says so. Meanwhile
   `pageProgress` shows a pill in the page with **Stop & keep** and **Cancel** (or Esc), and
   `pageProgressHide` takes it away before every shot. Stop & keep ends the picture at the last captured
   row (`stopped`); pressed while the page is still being read, it captures the part read so far. Cancel,
   stop, failure and success all end in `pageRestore`.
4. **Desktop** ("outside the browser") — captured **in the editor tab**, not the worker,
   because `getUserMedia` needs a DOM. `chrome.desktopCapture.chooseDesktopMedia(["screen",
   "window"])` → `getUserMedia` desktop stream → grab one video frame to a canvas.

**Why an editor tab, not the popup:** popups close when they lose focus (which a region
overlay or the desktop picker forces). The editor tab is stable, hosts the desktop engine,
and is where the canvas, clipboard, and `chrome.downloads` share one context.

**Handoff:** captured pixels move as a **Blob through IndexedDB** (`snip-handoff`/`jobs`,
`idbPut` in the worker → `idbTake` in the editor, same extension origin) — never
`chrome.storage` or runtime messaging, which can't carry a tens-of-MB full-page Blob. IDB
survives a worker restart; if a record is missing/already-consumed the editor shows "this snip
expired". The popup awaits an immediate ack from the worker (so the message isn't dropped by
`window.close()`), and the capture itself runs detached.

## The editor model

- Each gallery snip is `{ base: <canvas>, annotations: [...], history, histIndex, ocrText }`.
  `base` is the (possibly cropped) image; annotations are **vector ops** (each with an `id`)
  re-rendered each frame (`render` → `drawOp`), which is what makes undo/redo and re-editing
  possible.
- **Inline text editing:** the Text tool / double-click opens a real `<textarea>` (`#text-input`,
  inside `.canvas-shell`) positioned over the canvas — `beginTextEdit`/`commitTextEditor`/
  `cancelTextEditor`. While it's open the edited op is hidden (`state.editingId`, skipped in
  `drawContent`); commit happens on Enter or blur, cancel on Esc. No `window.prompt`.
- **Interactive elements:** the **Select** tool (default) hit-tests ops + handles
  (`hitTest`/`handleAt`) and `applyMove`/`applyResize` mutate the selected op in **content
  space** (`canvasPoint` subtracts the frame padding; handle sizes use `scaleFactor`). Geometry
  per type lives in `getBBox`/`handlePoints`/`applyMove`/`applyResize`. `drawSelection` (dashed
  box + handles) is drawn **only on the live canvas**, never in `compose`/`ocrImage`, so it never
  leaks into exports/OCR. `pushHistory` records one undo step per discrete edit; selection is
  cleared on undo/redo/`setActive`/`applyCrop`/tool-switch.
- **Blur/redact** samples `snip.base` (the original pixels), so it genuinely obscures content. Under a blur
  `base` still holds the originals, also after a crop: **anything that leaves the editor must be painted
  through `drawContent`, never copied from `base`.** `drawBlur` stays inside the picture, because sampling
  past its edge gives see-through blocks. Text read before a blur or crop is removed (`clearHiddenText`).
- **Numbered steps** (`step` tool, key N): each click drops `{type:"step", x, y, r, color, seq}` (center +
  radius; `r = stepRadius(width)`) and the tool stays active. The **number is not stored** — it's
  the op's rank by `seq` among step ops (`stepNumbers`, computed in `drawContent`), so deleting one
  renumbers the rest and undo/redo can't create duplicates. The toolbar's Step field (or a digit key
  with a marker selected; `[`/`]` pick markers) calls `moveStep`: the marker takes that place and the
  ones in between shift. Array order stays the paint order. Digits use `contrastText(color)`.
- **OCR results are tied to a history snapshot** (`ocrStillValid`): if the snip was edited while
  OCR ran, the result is dropped rather than cached (it could resurrect text that was just blurred).
- **Crop** cuts only the pixels (a new, smaller `base`). The ops move along (`applyMove`) and may reach past
  the edge; ones with no paint inside (`markShows`) are dropped, so steps can be renumbered (a toast says so);
  undo restores the previous `base` + ops (history snapshots hold a `base` reference + a deep
  copy of the ops).
- **Background frame** ("beautify") is a global, persisted presentation setting (`state.frame`),
  **not** per-snip and **not** in undo history (like the export format). `frameMetrics` computes
  padding/radius from the base size; `paintSnip` draws the chosen background, a rounded white
  backing (shadow), then clips + translates and draws the content. `canvasPoint` subtracts the
  padding so annotation/crop coords stay in content space regardless of the frame.
- **Two composites:** `ocrImage(snip)` = content only (base + ops) without the step markers, for **OCR**.
  `compose(snip, scale)` = the framed output, used by **copy / save / Save-all**.
- **Grab-text mode** (`state.textSelect`) is separate from editing: `ocrRecognize` + `extractLines`
  get per-line boxes, `buildTextLayer` overlays invisible, selectable `.tl-line` divs (positioned
  by `fm.pad`+`ds`, width-fit via `scaleX`) inside `.canvas-shell`; the user drag-selects and
  copies natively (in this mode `onKey` leaves ⌘C/⌘A native). It's a DOM overlay — never in
  `compose`/`ocrImage`, so exports are unaffected. `runOCR` (side panel) shares `ocrRecognize`.
- **Blank captures:** `isBlank` (every pixel the same; stops at the first that differs) sets `snip.blank`, and
  `#blank-bar` offers **Try again** / **Keep it**. A screen is captured again in the editor; for a page the
  editor sends `snip-retry`, the worker goes back to that tab (`from` in `startSnip`) and answers the same
  editor with `snip-again` (a job or an error). The new snip replaces the blank one unless that was kept or
  marked. A failed capture never replaces or removes a snip (`captureFailed`). `activeTab` lasts until the
  tab moves to another site; then only a click on the icon helps, and the error says so.
- **Very tall snips:** `#view` may hold fewer pixels than the picture (`MAX_VIEW_AREA`), so never use
  `view.width` as the picture's width — use `frameMetrics(snip).outW`. Mid-drag, `render` repaints only
  the visible part. `frameMetrics` shrinks the padding to stay inside `MAX_OUT_AREA`. Canvas shadows
  ignore the context's scale: set them with `setShadow`. OCR reads tall pictures in bands (`ocrBands`)
  because Tesseract refuses a side over 32767 px.
- **Export** = `encodeSnip(snip, mime)` → PNG/JPEG/clipboard/ZIP, at 1× or 2× (`state.exportScale`). 2× is of
  the captured pixels, whatever the screen: those are doubled exactly (no smoothing, no added detail) and
  marks, text and frame are drawn at that size. Over the limits (`fitsDouble`) it saves at 1× and says so.
  Encode with `canvasToBlob` (worker), never a bare
  `canvas.toBlob`: Chrome runs that in the page's idle time and may start it 1 to 7 s late. Measuring
  this from a test that polls the page hides it, because the polling makes Chrome draw frames.

## Invariants — do not break

These are load-bearing and will be asserted in the published privacy policy. Breaking one
silently makes that policy false.

1. **Nothing leaves the device.** No `fetch`/`XMLHttpRequest`/`WebSocket`/`sendBeacon` to any
   server, no analytics/telemetry. The only pixels handled are the user's own captures.
2. **No remote code or external resources at runtime.** No CDN scripts/styles/fonts. Libs
   are vendored in `lib/` (JSZip, Tesseract) and loaded from `chrome.runtime.getURL(...)`.
   `fetch-ocr.sh` downloads the OCR engine at **dev time**, not runtime.
3. **OCR is fully local.** Tesseract's `workerPath`/`corePath`/`langPath` are extension URLs
   and `workerBlobURL` is off; it must never fall back to a CDN.
4. **Captured pixels never persist to `chrome.storage`** — the handoff is a transient IndexedDB
   Blob (deleted on read; pruned after ~5 min), plus the in-tab editor session.
   `chrome.storage.local` holds only `snipSettings`.
5. **Permissions are minimal.** Each entry in `manifest.json` is justified in the Web Store
   listing. Adding one means new review + a privacy-policy update — don't add one casually.
6. **Full-page capture cap**: 64M px in all (`MAX_AREA`) and 64000 px tall (`MAX_DIM`), e.g. 52428 px
   at 1280 px wide. Chrome's own limits are 65535 px a side and 268M px. Longer pages are truncated
   and flagged; so are pages saved less sharp to fit.

If a change would touch any of these, call it out explicitly rather than landing it silently.

## Skills

Project skills live in `.claude/skills/` (each is a `SKILL.md`):

- **`package-extension`** — run `build.sh` to produce the Web Store zip.
- **`regenerate-icons`** — rasterize `icons/icon.svg` / `icon-16.svg` via LogoLoom (`optimize_svg` →
  `export_brand_kit`), or `icons/render-icons.sh` as a fallback.
- **`generate-promo`** — render the 1280×800 Web Store screenshots from `promo/*.html`.
- **`fetch-ocr`** — vendor the Tesseract OCR engine into `lib/tesseract/` (offline OCR).
- **`cut-release`** — bump version → write `docs/releases/v<version>.md` → build → tag →
  publish a GitHub release.

## Conventions

See `GUIDELINES.md`. In short: 2-space indent, double-quoted strings, small `async/await`
functions, vanilla DOM, `chrome.*` callback APIs wrapped in promises, match the surrounding
comment density (explain *why*), no new runtime dependencies.

## Gotchas / context

- **Capture before overlay.** Region mode must `captureVisibleTab` *before* injecting
  `overlay.js`, or the marquee UI ends up in the screenshot.
- `chrome.tabs.captureVisibleTab` is rate-limited (~2/sec) and only reads the **active** tab
  of a window — that's why full-page stitching paces itself and the desktop engine renders a
  `getUserMedia` frame in the editor rather than poking other windows.
- **Desktop capture needs the editor tab** (DOM for `getUserMedia`); the worker only opens
  `editor.html?mode=desktop`. The picker may need a user gesture, so the editor also exposes
  a "Choose screen or window" button as the reliable entry point.
- **OCR + CSP.** WebAssembly needs `wasm-unsafe-eval` in `content_security_policy.extension_pages`,
  and a blob: worker would be blocked by `script-src 'self'` — hence `workerBlobURL: false`.
- Restricted pages (`chrome://`, the Web Store, other extensions) can't be region/visible/
  full-page captured; the popup disables those and points to "Screen or window" instead.
