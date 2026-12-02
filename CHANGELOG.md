# Changelog

All notable changes to this project. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[semantic versioning](https://semver.org/).

## [1.2.0] — 2026-12-02

### Added

- **New interface**: a "midnight aurora" dark UI built around a single power
  orb — glass cards, live uptime, animated connection states, a resizable
  bottom-sheet layout and a compact error banner that quotes openvpn's reason.
- **Root password, asked once**: the unlock sheet (GUI) and `ovpnc root set`
  (CLI) verify the password with `sudo` and cache it, optionally across restarts
  in an encrypted `root.json` (mode `0600`). Elevation order is saved password →
  passwordless sudo → `pkexec`. `ovpnc root forget` removes it.
- **Remembers the last server**: `lastChoice` is stored in the config and offered
  first in both frontends. New `ovpnc connect --last` skips the menu.
- **Minimal one-colour logo** (power glyph) plus regenerated app/PWA icons and a
  README screenshot.
- **GitHub packaging**: LICENSE (MIT), CONTRIBUTING, SECURITY, issue template,
  CI workflow and a non-destructive `npm test` smoke test.

### Fixed

- `ovpnc connect` crashed with `filterForConnect is not defined` — the
  traffic-filter helpers were referenced but never implemented, so the CLI never
  reached openvpn. Both are now defined and covered by the smoke test.
- A failed GUI connection used to disappear silently; the reason is now kept in
  `lastError` and shown in the UI (including "dialog dismissed" and "openvpn not
  found" cases).
- The UI warns when the page is newer than the running GUI server.

## [1.1.0]

### Added

- Web GUI (`src/gui.js`) with PWA install, desktop entry and icon.
- Traffic filter with domain wildcards: blacklist/whitelist split tunneling via
  the root DNS/ipset helper.
- Google exit-IP badge per server, cached for a week (IP gate only).

[1.2.0]: ../../compare/v1.1.0...v1.2.0
