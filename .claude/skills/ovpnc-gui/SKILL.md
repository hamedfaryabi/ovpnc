---
name: ovpnc-gui
description: How the ovpnc GUI works and how to add a feature end-to-end (shared lib → HTTP API → web UI), including the pkexec root model and log streaming.
---

# ovpnc GUI

## Architecture

- `src/gui.js` — `node:http` server on `127.0.0.1:7877` (override with `OVPNC_PORT`).
  No framework, no dependencies; JSON API + static files (PWA shell: `index.html`,
  `manifest.webmanifest`, `sw.js`, icons).
- `src/gui/index.html` — self-contained UI (vanilla JS, dark theme). Polls
  `/api/logs?since=N` every 1.2 s and renders connection state from the same payload.
  Registers `/sw.js` for PWA installability.
- `src/gui/sw.js` — app-shell service worker: cache-first for static assets with
  background revalidation, network-first for navigations, **network-only for
  `/api/*`**. Bump the `CACHE` version string when the UI shell changes.
- Root access: openvpn is spawned via **pkexec** (`pkexec /usr/sbin/openvpn ...`)
  so the desktop shows a polkit password dialog. `OVPNC_USE_SUDO=1` switches to sudo
  (terminal-only fallback). Disconnect pkexec-spawns `pkill -f "openvpn --config <tmpdir>"`.

## API surface (keep in sync with the UI)

| Route | Method | Purpose |
|---|---|---|
| `/api/state` | GET | configured? + config summary + connection summary |
| `/api/config` | POST | save setup (empty password = keep saved one) |
| `/api/profiles` | GET | scan profiles folder → entries + skipped warnings |
| `/api/ping` | POST | TCP-ping unique servers, sorted fastest first |
| `/api/connect` | POST | `{file, host, port}` → validate remote, build temp config, spawn openvpn |
| `/api/disconnect` | POST | stop the root openvpn process |
| `/api/logs` | GET | `?since=idx` → new log lines + connection summary (incl. `google`, `googleChecking`) |
| `/api/logs/clear` | POST | empty the ring buffer |
| `/api/google` | GET | remembered Google verdicts (`checks` keyed `host:port`) + `current`/`currentKey` |
| `/api/google/check` | POST | probe Google through the live tunnel now (409 when not connected) |
| `/api/google/clear` | POST | forget all cached Google verdicts |

## Adding a GUI feature (checklist)

1. Implement logic in `src/lib.js`; reuse it from the CLI too (parity rule).
2. Add the route in `src/gui.js` (validate input; guard against running twice).
3. Add UI in `src/gui/index.html` (a card/section + fetch call + rendering).
4. If it changes connection flow, update both the `renderConn` status pill and log text.
5. Smoke-test: `OVPNC_PORT=7878 OVPNC_NO_BROWSER=1 bun src/gui.js`, curl every route
   you touched, `node --check` all files, then commit (`gui: ...`).

## Conventions

- API errors: JSON `{error}` with 400/404/409/500 status codes; the UI shows them via
  `alert()` or inline messages.
- Connect requests are validated against `parseRemotes(text)` — never trust raw
  client-supplied config content.
- The log ring buffer holds at most 4000 lines; `since` indexes into it, so a server
  restart resets the client counter (UI already handles this).
- **Google badge**: the auto check is scheduled 2.5 s after `CONNECTED_MARKER` in
  `gui.js` and must never block connect/disconnect; results land in
  `state.google` and reach the UI through `/api/logs` (stamp comparison) — the UI
  keeps its own `googleChecks` map for badges of *other* servers.
- **Badge scope**: the badge reports Google's IP gate only (`G_SCOPE` in
  `index.html`, `detail` in `lib.js`). Do not let UI copy imply that `pass` means
  Gemini/Flow/Antigravity will work — those gate on the account country from the
  Google Terms of Service page, which a tunnel cannot change.