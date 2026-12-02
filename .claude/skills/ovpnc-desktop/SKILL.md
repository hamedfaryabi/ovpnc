---
name: ovpnc-desktop
description: Desktop integration for ovpnc — logo assets, .desktop entry installation, and the release checklist (git commit hygiene).
---

# ovpnc desktop integration & release

## Logo assets

The identity is one idea in one colour: a **power glyph** (the same shape as the
connect orb in the GUI). No gradients, no second colour, no background in the
mark itself.

| File | Purpose |
|---|---|
| `assets/logo.svg` | Bare mark, ink `#0b1020`, transparent — light backgrounds |
| `assets/logo-dark.svg` | Same mark in `#f4f6ff` — dark backgrounds (README dark mode) |
| `assets/icon.svg` | App icon: 512 rounded tile `#0b1020` + `#f4f6ff` mark |
| `assets/icon-maskable.svg` | Full-bleed tile, mark kept inside the 80 % safe zone |
| `assets/icon-{128,192,512}.png`, `assets/icon-maskable-512.png` | Rasterised icons |

The GUI header **inlines** the same path with `currentColor` (`.brand .mark`),
so the mark follows the interface ink — don't ship the PNG there.

Regenerate the PNGs whenever an SVG changes and commit them together:

```bash
for s in 128 192 512; do
  inkscape assets/icon.svg --export-type=png --export-filename="assets/icon-$s.png" \
    --export-width=$s --export-height=$s
done
inkscape assets/icon-maskable.svg --export-type=png \
  --export-filename=assets/icon-maskable-512.png --export-width=512 --export-height=512
```

(ImageMagick works too: `magick -background none assets/icon.svg -resize 512x512 out.png`.)

The mark is stroke-based (4.4 on a 48 grid, round caps), so it stays legible at
16 px — check any change at 16 px before committing.

`assets/screenshot.png` is the README hero (470×860, cropped from a 1200×860
headless-Chrome capture of the demo config).

## Desktop entry

`scripts/install-desktop.sh` (idempotent) writes:

- `~/.local/share/applications/ovpnc.desktop` — `Exec=<bun|node> <repo>/src/gui.js`,
  `Path=<repo>`, `Icon=ovpnc`, `Terminal=false`, `Categories=Network;`
- icons into `~/.local/share/icons/hicolor/{scalable,512x512,128x128}/apps/ovpnc.*`
- refreshes `update-desktop-database` and `kbuildsycoca6/5` (best effort)

Run it after cloning or after renaming the repo directory. The launcher starts the
GUI server, which opens the browser itself; a second launch just reopens the
already-running instance (port 7877, `EADDRINUSE` path).

## Release checklist

1. `npm test` — syntax, CLI scan and the read-only GUI API (no root needed).
2. Bump `version` in `package.json` if user-visible behavior changed and add a
   matching `CHANGELOG` entry if one exists.
3. Update `README.md` (usage, GUI section, screenshot) when behavior or the UI
   changes; regenerate `assets/screenshot.png` from the demo config.
4. `git status` clean except intended files; commit in small units.
5. Verify the desktop entry still resolves: re-run `scripts/install-desktop.sh`
   if the repo moved, then search "ovpnc" in the app launcher.
6. Pushing a tag (`git tag v1.2.0 && git push --tags`) is what publishes a GitHub
   release — only do it when the tree is clean and CI is green.