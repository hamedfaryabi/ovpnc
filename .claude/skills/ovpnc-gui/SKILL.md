---
name: ovpnc-gui
description: How the ovpnc GUI works and how to add a feature end-to-end (shared lib → HTTP API → web UI), including the pkexec root model and log streaming.
---

# ovpnc GUI

## Architecture

- `src/gui.js` — `node:http` server on `127.0.0.1:7877` (override with `OVPNC_PORT`).
  No framework, no dependencies; JSON API + static files (PWA shell: `index.html`,
  `manifest.webmanifest`, `sw.js`, icons).
- `src/gui/index.html` — self-contained UI (vanilla JS, "midnight aurora" dark
  theme: drifting gradient blobs, one power orb, glass cards). Polls
  `/api/logs?since=N` every 1.2 s and renders connection state from the same
  payload. Registers `/sw.js` for PWA installability.
- `src/gui/sw.js` — app-shell service worker: cache-first for static assets with
  background revalidation, network-first for navigations, **network-only for
  `/api/*`**. Bump the `CACHE` version string when the UI shell changes.
- Root access, in order: a verified login password (session memory, then the
  `root.json` vault) → `sudo -S`; passwordless sudo (`sudo -n -v` succeeds) →
  `sudo -n`; otherwise `pkexec` (polkit dialog, never stores anything).
  `OVPNC_USE_SUDO=1` switches the pkexec fallback to plain sudo (terminal only).
  Disconnect uses the same elevation to `pkill` openvpn + route-helper.
- UI layout rules: the sheets live **outside** `#app` because `#app` uses
  `backdrop-filter`, which would become their containing block and clip them.
  `document.getElementById("app").dataset.state` drives all orb/ring styling
  (`idle` / `connecting` / `connected`) — never toggle individual classes there.

## API surface (keep in sync with the UI)

| Route | Method | Purpose |
|---|---|---|
| `/api/state` | GET | configured? + config summary + connection summary + `lastChoice` + `auth.hasSavedRootPassword` + `conn.warning` (another VPN is up) |
| `/api/config` | POST | save setup (empty password = keep saved one) |
| `/api/profiles` | GET | scan profiles folder → entries + skipped warnings |
| `/api/ping` | POST | TCP-ping unique servers, sorted fastest first |
| `/api/connect` | POST | `{file, host, port, name?, useSystemDialog?}` → validate remote, resolve elevation, spawn openvpn. **401** `{error, needsRootPassword, reauth}` means "show the unlock sheet and retry"; stores `lastChoice` |
| `/api/disconnect` | POST | stop the root openvpn process (same elevation as connect) |
| `/api/root` | GET | `{hasSavedRootPassword}` (vault or this session) |
| `/api/root` | POST | `{password, remember}` → verify with `sudo -k -v`, keep in memory and (if `remember`) in the vault. Never log the password |
| `/api/root/forget` | POST | wipe the session copy + `root.json` |
| `/api/logs` | GET | `?since=idx` → new log lines + connection summary (incl. `google`, `googleChecking`) |
| `/api/logs/clear` | POST | empty the ring buffer |
| `/api/google` | GET | remembered Google verdicts (`checks` keyed `host:port`) + `current`/`currentKey` |
| `/api/google/check` | POST | probe Google through the live tunnel now (409 when not connected) |
| `/api/google/clear` | POST | forget all cached Google verdicts |

## Adding a GUI feature (checklist)

1. Implement logic in `src/lib.js`; reuse it from the CLI too (parity rule).
2. Add the route in `src/gui.js` (validate input; guard against running twice).
3. Add UI in `src/gui/index.html` (a card/section + fetch call + rendering).
4. If it changes connection flow, update `renderConn` (status pill, orb label,
   hero copy) and the log text.
5. Bump `CACHE` in `src/gui/sw.js` whenever `index.html` changes, otherwise
   installed PWAs keep serving the old shell.
6. Smoke-test **without touching `~/.config/ovpnc` or running real sudo**:
   ```bash
   node --check src/lib.js && node --check src/index.js && node --check src/gui.js
   OVPNC_CONFIG_DIR=/tmp/ovpnc-test OVPNC_PORT=7878 OVPNC_NO_BROWSER=1 bun src/gui.js &
   curl -s localhost:7878/api/state | head -c 400
   ```
   To exercise `/api/connect`, `/api/root` and the 401 flow, put a fake `sudo`
   first on `PATH` (a shell script that only mimics exit codes, keyed by a mode
   file) — never real sudo, openvpn or pkexec. Check that no password string
   reaches `/api/logs` or `root.json`.

## Conventions

- API errors: JSON `{error}` with 400/404/409/500 status codes; the UI shows them
  in a toast or an inline message.
- Connect requests are validated against `parseRemotes(text)` — never trust raw
  client-supplied config content.
- The log ring buffer holds at most 4000 lines; `since` indexes into it, so a server
  restart resets the client counter (the UI resyncs when `next` goes backwards).
- **Last choice**: `startOpenvpn` calls `saveLastChoice()`, `/api/state` returns it,
  and the UI targets it before falling back to the fastest server. Keep the
  `last` chip in the server list and the card eyebrow in sync with it.
- **Double-VPN warning**: `describeActiveVpns()` (in `lib.js`) reports default
  routes that point at tun/tap/ppp devices. `startOpenvpn` and `/api/state` set
  `state.warning`; the UI shows it as an amber banner and `ovpnc doctor` prints
  it. This is the #1 cause of "the VPN is slow" reports — never let it become a
  silent condition.
- **Unlock sheet**: `/api/connect` answers 401 with `needsRootPassword`; the UI
  stores the target in `pending`, opens `#modal-unlock`, posts `/api/root`, then
  retries the same target. `reauth: true` means the stored password was rejected
  (the server already cleared it) — show that message verbatim.
- **Google badge**: the auto check is scheduled 2.5 s after `CONNECTED_MARKER` in
  `gui.js` and must never block connect/disconnect; results land in
  `state.google` and reach the UI through `/api/logs` (stamp comparison) — the UI
  keeps its own `googleChecks` map for badges of *other* servers.
- **Badge scope**: the badge reports Google's IP gate only (`G_SCOPE` in
  `index.html`, `detail` in `lib.js`). Do not let UI copy imply that `pass` means
  Gemini/Flow/Antigravity will work — those gate on the account country from the
  Google Terms of Service page, which a tunnel cannot change.