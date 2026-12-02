---
name: ovpnc-development
description: Day-to-day development workflow for the ovpnc project (Bun/Node ESM) — conventions, how to make a change, and how to verify before committing.
---

# ovpnc development workflow

## Layout

- `src/lib.js` — the only place with real logic (config, profile scan, remote parse,
  config rewrite, TCP ping, secure temp dirs, last-choice memory, root-password
  vault + sudo probes).
- `src/index.js` — CLI commands (`setup`, `list`, `ping`, `connect`, `root`, `filter`, `google`).
- `src/gui.js` — GUI HTTP API (127.0.0.1 only), serves `src/gui/index.html`.
- `assets/` — logo sources; `scripts/install-desktop.sh` — desktop integration.

## Rules

1. ESM only; built-ins imported as `node:fs`. No new dependencies.
2. New capability? Add it to `src/lib.js` first, then wire CLI + GUI.
3. Never log credentials; temp auth files always mode `0600` under `/dev/shm`.
   The optional root-password vault (`root.json`) must stay `0600`, forgettable,
   and never printed or logged.
4. CLI errors go through `fail()` (red `✖`); GUI errors are JSON `{error}` + status code.

## Steps for a change

1. `git status` — confirm a clean tree (or intentionally scoped dirty state).
2. Read the relevant file section; keep naming/style consistent with neighbors.
3. Implement: lib → CLI → GUI (all three when adding an ability).
4. Verify (no openvpn/sudo/pkexec runs, config untouched):
   ```bash
   node --check src/lib.js && node --check src/index.js && node --check src/gui.js
   OVPNC_CONFIG_DIR=/tmp/ovpnc-test OVPNC_PORT=7878 OVPNC_NO_BROWSER=1 bun src/gui.js &
   curl -s localhost:7878/api/state | head -c 300; kill %1
   ```
   `OVPNC_CONFIG_DIR` keeps tests away from `~/.config/ovpnc`; use a fake `sudo`
   on `PATH` if you must exercise the connect/elevation paths.
5. Commit: one logical unit per commit, imperative message (`cli: ...`, `gui: ...`,
   `desktop: ...`, `docs: ...`).