# AGENTS.md — rules for AI agents working on ovpnc

## What this project is

`ovpnc` is a tiny Bun/Node tool (ESM, no build step) that:

1. Scans a folder (default `~/ovpn`) recursively for `.ovpn` profiles.
2. Parses `remote <host> <port>` lines and TCP-pings every server.
3. Lets the user pick the fastest server (CLI: arrow-key menu, GUI: sorted table).
4. Rewrites the chosen profile to a single-remote temp config in `/dev/shm`
   and launches the real `openvpn` binary with saved credentials.

There are **two frontends over one shared library** — keep them in feature parity:

| Layer | File | Role |
|---|---|---|
| Layer | File | Role |
|---|---|---|
| Library | `src/lib.js` | config load/save, profile scan, remote parsing, config rewrite, TCP ping, temp dirs, filter rule parsing, Google exit/probe cache |
| CLI | `src/index.js` | `setup`, `list`, `ping`, `connect [--last] [--server <host>] [--no-ping]`, `root [status\|set\|forget]`, `filter`, `google [--list\|--clear\|--server host:port]` |
| GUI | `src/gui.js` | localhost HTTP API + serves `src/gui/index.html`; same abilities as CLI |
| Root helper | `src/route-helper.js` | DNS forwarder + ipset/iptables policy routing for the black/whitelist feature (run as root via sudo/pkexec) |
| Assets / desktop | `assets/`, `scripts/install-desktop.sh` | logo (SVG/PNG), `.desktop` entry install |

## Commands

```bash
bun install                          # install deps (only `prompts`)
bun src/index.js                     # CLI help
bun src/index.js list|ping|connect   # CLI actions
bun src/index.js connect --last      # reconnect to the remembered server
bun src/index.js root set|status|forget   # optional saved sudo password
bun src/index.js doctor              # read-only diagnosis (VPNs, DNS, filter)
bun src/index.js filter              # traffic filter status/management
bun src/index.js google              # Google/exit-IP verdict for the live tunnel
bun src/index.js google --list       # remembered per-server verdicts
OVPNC_PORT=7877 bun src/gui.js       # GUI (binds 127.0.0.1 only)
bash scripts/install-desktop.sh      # install desktop entry + icons
```

The `google` verdict is an **IP-gate** measurement only (search/Play/block pages
plus exit country). Account-level eligibility for Gemini, Flow, Antigravity and
AI Studio is decided by the country on the account's Google Terms of Service
page and cannot be probed or fixed by any tunnel — keep that distinction in code
comments, UI copy and docs instead of promising those products work.

Node 18+ works everywhere Bun does (`node src/gui.js`).

## Conventions (must follow)

- **ESM only** (`"type": "module"`); import built-ins as `node:fs` etc.
- **No new dependencies** unless essential and discussed; stdlib covers everything here.
- **Single source of truth**: all logic lives in `src/lib.js`. CLI and GUI must only
  orchestrate. Adding a feature = lib function → CLI command → GUI route + UI.
- **Secrets**: never log passwords or auth-file contents. Auth files are written
  to a `/dev/shm` temp dir with mode `0600` and deleted on exit.
- **Root access**: never embed a password in code and never touch sudoers or
  polkit policy. Elevation order is: verified login password from the vault
  (`sudo -S`) → passwordless sudo (`sudo -n`) → `pkexec` in the GUI / terminal
  `sudo` in the CLI. The vault (`root.json`, mode 0600, AES-256-GCM with a key
  derived from `/etc/machine-id` + username) is opt-in, must stay forgettable
  from both frontends, and must never be logged or sent anywhere. Say plainly in
  docs/UI that it is local obfuscation, not protection from code running as you.
- Errors in the CLI: red `✖` via `fail()`. GUI API: JSON `{error}` with proper status.
- Config file `~/.config/ovpnc/config.json` is user data — never commit, never print.
  It also holds `lastChoice` (the remembered server); keep it written through
  `saveLastChoice()` so CLI and GUI never diverge.

## Agent workflow rules

1. **Check `git status` first**; work on small, coherent changes.
2. **Commit after each logical unit** with a concise imperative message
   (e.g., `gui: add ping endpoint`, `desktop: fix icon path`).
3. **Never push, force-push, or amend published history** without the user asking.
4. **Never run `openvpn`, `sudo`, or `pkexec`** yourself while developing —
   test with syntax checks and the GUI/CLI dry paths only.
5. **Smoke-test before committing**: `node --check src/*.js`, start the GUI with
   `OVPNC_PORT=7878 OVPNC_NO_BROWSER=1 bun src/gui.js`, curl the API, stop it.
6. Do not touch `node_modules/`, `bun.lock` (unless adding deps), or `~/.config/ovpnc/`.

## Skills

Reusable task recipes live in `.claude/skills/`:

- `ovpnc-development` — day-to-day code changes, conventions, verification steps
- `ovpnc-gui` — how to add a GUI feature end-to-end (lib → API → UI)
- `ovpnc-desktop` — logo, desktop entry, install and release checklist