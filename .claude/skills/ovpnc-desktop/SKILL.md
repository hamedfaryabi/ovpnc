---
name: ovpnc-desktop
description: Desktop integration for ovpnc — logo assets, .desktop entry installation, and the release checklist (git commit hygiene).
---

# ovpnc desktop integration & release

## Logo assets

- Source of truth: `assets/icon.svg` (512×512 viewBox, shield + V, teal/blue on dark).
- Rasterized with ImageMagick:
  ```bash
  magick -background none assets/icon.svg -resize 512x512 assets/icon-512.png
  magick -background none assets/icon.svg -resize 128x128 assets/icon-128.png
  ```
- When changing the SVG, always regenerate both PNGs and commit them together
  (`desktop: refresh logo`).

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

1. `node --check` all `src/*.js`; smoke-run GUI + CLI help.
2. Bump `version` in `package.json` if user-visible behavior changed.
3. Update `README.md` (usage, GUI section) when behavior/flags change.
4. `git status` clean except intended files; commit in small units.
5. Verify the desktop entry still resolves: re-run `scripts/install-desktop.sh`
   if the repo moved, then search "ovpnc" in the app launcher.