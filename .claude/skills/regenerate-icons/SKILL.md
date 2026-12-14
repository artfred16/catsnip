---
name: regenerate-icons
description: Regenerate the Catsnip extension icons (16/32/48/128 px) from the hand-written SVG sources via the LogoLoom MCP pipeline (optimize_svg → export_brand_kit), with a headless-Chrome fallback script. Use when the icon design changed, the PNGs are missing, or after editing icons/icon.svg or icons/icon-16.svg.
---

# Regenerate the Catsnip icons

The icon is a **hand-written vector SVG** — no image editor, no procedural generator. The PNGs
that `manifest.json` references are rasterized from it.

## The design (keep it consistent)

Same recipe as the author's other extension icons (Monieover, Satchel): one bold white hero
shape on a rich two-stop gradient rounded square, plus one contrasting accent.

- **Tile** — rounded square `x=y=40, 432×432, rx=96` on a 512 viewBox, diagonal gradient
  `#3b82f6 → #1e40af` (the Catsnip blue). The transparent margin matches Chrome's icon guidance.
- **Hero** — a single white cat-head silhouette (two ears + round head), navy `#1e3a8a` eyes
  and nose. No whiskers or stripes — it must survive 16px.
- **Snip motif** — chunky white selection-corner brackets (stroke 30, round caps) on three
  corners, a dotted cut line along the bottom.
- **Accent** — yellow `#ffcf3f` scissors snipping the fourth (bottom-right) corner.

Files:

| File | Use |
| --- | --- |
| `icons/icon.svg` | The full mark → `icon32/48/128.png`. Commented source of truth. |
| `icons/icon-16.svg` | Toolbar variant → `icon16.png`: full-bleed tile, bigger cat head, no brackets/dots/scissors (they smear at 16px). |

## Pipeline (preferred: LogoLoom MCP)

1. Edit `icons/icon.svg` (and `icons/icon-16.svg` if the head/colors changed). Keep it to a
   handful of shapes with round caps/joins.
2. Load the tools: `ToolSearch` → `select:mcp__logoloom__optimize_svg,mcp__logoloom__export_brand_kit`.
3. `mcp__logoloom__optimize_svg` with the SVG content → optimized SVG.
4. `mcp__logoloom__export_brand_kit` with that SVG, `name: "Catsnip"`, an `outputDir` in a
   scratch folder (not the repo), and colors `primary #2563eb`, `secondary #ffcf3f`,
   `bgDark #1e40af`, `textDark #1e3a8a`. It writes `icon-{16…1024}.png`, favicon, OG image,
   mono variants and `BRAND.md`.
5. Copy the kit's exact-size renders: `icon-32.png → icons/icon32.png`,
   `icon-48.png → icons/icon48.png`, `icon-128.png → icons/icon128.png`.
6. `icon16.png` comes from the **simplified** `icon-16.svg`, not the kit's 16px (which would be
   the full mark): render it big and downscale, e.g. with the fallback script below, or
   `sips -s format png -z 16 16 <512px render> --out icons/icon16.png`.
7. Verify every size: `sips -g pixelWidth -g pixelHeight icons/icon*.png`, and look at them
   (the Read tool shows PNGs) — the 16px must still read as a cat.

## Fallback (no LogoLoom): headless Chrome + sips

```bash
./icons/render-icons.sh
```

Renders `icon.svg` at 1024px and `icon-16.svg` at 512px with headless Chrome (throwaway
`--user-data-dir`, transparent background) and downsizes with `sips` to the four exact sizes.
macOS only (`sips`); override Chrome with `CHROME=...`.

## After regenerating

- Reload the unpacked extension to see the toolbar icon.
- The popup and editor headers use `icons/icon32.png`; the promo scenes (`promo/*.html`) use
  the icon too — re-run `./promo/shoot.sh` (skill: `generate-promo`).
- The old procedural generator (`icons/gen_icons.py`, gray tabby face) was removed with the
  redesign; the SVGs are the only source now.
