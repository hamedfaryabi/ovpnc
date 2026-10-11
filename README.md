# ovpnc

A tiny CLI (Bun/Node) that:

1. Reads all your local `.ovpn` files from a folder (scanned recursively).
2. On connect, tests TCP-connect latency to every `remote` server found in
   every file, sorted fastest-first.
3. Lets you pick which server to use from an interactive list.
4. Rewrites that one file's config to use only that server, then launches the
   real `openvpn` binary with your saved username/password — no prompts.

## Requirements (Fedora)

```bash
sudo dnf install openvpn
```

Bun (recommended):
```bash
curl -fsSL https://bun.sh/install | bash
```
or just use Node 18+ — everything here also runs fine with plain `node`.

> Note: this tool drives the standalone `openvpn` binary directly via `sudo`,
> not NetworkManager. If you currently have this VPN imported into
> NetworkManager, you don't need to remove it — just don't run both at once.

## Install

```bash
cd ovpnc
bun install        # or: npm install
chmod +x src/index.js
```

Run commands with `bun src/index.js <command>` (or `node src/index.js <command>`).
Optionally symlink it somewhere on your PATH:

```bash
sudo ln -s "$PWD/src/index.js" /usr/local/bin/ovpnc
```

## One-time setup

```bash
ovpnc setup
```

Asks for:
- **Profiles folder** — where you keep your `.ovpn` files (default `~/ovpn`).
  It is scanned recursively, and created if it doesn't exist yet. Just drop
  new `.ovpn` files in there any time; nothing else to do.
- **VPN username**
- **VPN password** — saved too, so you never enter it again.

This is saved to `~/.config/ovpnc/config.json` (permissions `600`, so only
you can read it).

## Usage

```bash
ovpnc list              # scan folder, print every server from every file
ovpnc ping              # test TCP latency to every server found
ovpnc connect           # ping all, pick from sorted list, connect
ovpnc connect --server opnl.cdntak.com   # skip picking, use this host directly
ovpnc connect --no-ping   # skip the latency test, just show the plain list
```

`connect` will:
1. Scan the profiles folder and parse the `remote` lines of every `.ovpn`.
2. Ping (TCP-connect) all servers concurrently and sort by latency.
3. Show an arrow-key menu like `host:port  (23 ms)  — serverA.ovpn`.
4. Write a temporary config (single server only, relative file references
   like `ca`/`cert`/`key`/`tls-auth` rewritten to absolute paths) + temporary
   auth file into `/dev/shm` (RAM-backed) with `600` permissions.
5. Run `sudo openvpn --config <tmp> --auth-user-pass <tmp>`, showing live
   OpenVPN logs in your terminal.
6. On exit (including Ctrl-C), delete the temporary files.

You'll be asked for your **sudo password** separately — that's normal, since
creating a `tun` interface requires root.

## How the "ping" works

Real ICMP ping needs raw sockets (root) and is often blocked by firewalls
anyway. Instead, `ovpnc` opens a TCP connection to each server's actual
OpenVPN port (e.g. `opde.cdntak.com:110`) and times how long the handshake
takes. This is arguably more useful than ICMP since it tests the exact
port/protocol you're about to actually use.

## Files

- `src/lib.js` — folder scanning, remote parsing, latency testing, config
  rewriting, app config load/save.
- `src/index.js` — CLI commands: `setup`, `list`, `ping`, `connect`.

## GUI

Everything the CLI can do is also available in a simple web GUI:

```bash
bun src/gui.js        # or: node src/gui.js
```

This starts a tiny server on `http://127.0.0.1:7877` (localhost only) and opens
your browser with a mobile-style UI:

- **Big Connect button** — connects to the fastest pinged server; while running
  it becomes Cancel/Disconnect. Connection state is shown in the header pill.
- **Servers** — opens a bottom-sheet modal with every config's servers: tap to
  connect, with **Rescan** and **Ping all** buttons in the sheet (sorted
  fastest-first after pinging).
- **Settings** — bottom-sheet modal with two tabs: **Setup** (profiles folder,
  username, password) and **Logs** (live OpenVPN output, auto-follow, clear).

Instead of terminal `sudo`, the GUI asks for root through `pkexec`, so a normal
desktop password dialog appears when connecting (and again when disconnecting).
Set `OVPNC_USE_SUDO=1` to fall back to plain sudo, `OVPNC_PORT` to change the port.

### Installable PWA

The GUI is a PWA: it ships a web app manifest, a service worker (app-shell
caching with offline fallback; the `/api/*` endpoints are never cached), and
icons (including a maskable one). Open the GUI URL in Chrome/Chromium (or any
Chromium-based browser — `http://127.0.0.1:7877` is a secure context) and use
**Install app** to get ovpnc as a standalone windowed app with its own icon.
Firefox also supports install via the address-bar button. After installing,
the app keeps working even if the GUI tab is closed (the server keeps running).

## Install as a desktop app

```bash
bash scripts/install-desktop.sh
```

Copies the logo into `~/.local/share/icons/hicolor/` and writes
`~/.local/share/applications/ovpnc.desktop`, so **ovpnc** appears in your
application launcher (KDE/GNOME) with its own shield logo. Re-run it if you
move the project folder.

## Agent-ready

`AGENTS.md` holds the project rules for AI agents, and `.claude/skills/`
contains reusable task recipes (`ovpnc-development`, `ovpnc-gui`,
`ovpnc-desktop`). Keep CLI and GUI in feature parity: logic lives in
`src/lib.js` only.
