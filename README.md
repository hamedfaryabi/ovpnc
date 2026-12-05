<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logo-dark.svg">
    <img src="assets/logo.svg" width="72" height="72" alt="ovpnc">
  </picture>
</p>

<h1 align="center">ovpnc</h1>

<p align="center">
  <b>Your <code>.ovpn</code> folder, one tap from the fastest tunnel.</b><br>
  A tiny Bun/Node CLI and a local web app over the same library.
</p>

<p align="center">
  <a href="LICENSE"><img alt="MIT licence" src="https://img.shields.io/badge/license-MIT-2ee6c5"></a>
  <img alt="Node 18+" src="https://img.shields.io/badge/node-%E2%89%A518-3c873a?logo=nodedotjs&logoColor=white">
  <img alt="Bun 1.0+" src="https://img.shields.io/badge/bun-%E2%89%A51.0-000000?logo=bun&logoColor=white">
  <img alt="Linux" src="https://img.shields.io/badge/platform-linux-8b7bff?logo=linux&logoColor=white">
  <img alt="PRs welcome" src="https://img.shields.io/badge/PRs-welcome-7dffcf">
</p>

<p align="center">
  <img src="assets/screenshot.png" width="330"
       alt="ovpnc GUI: a power orb, the last-used server and live stats on a dark glass card">
</p>

## What it does

1. Reads every `.ovpn` file in a folder (scanned recursively).
2. TCP-pings each `remote` it finds and sorts the servers fastest-first.
3. Lets you pick one — or reconnects to the server you used last.
4. Rewrites that profile to a single remote in `/dev/shm` and runs the real
   `openvpn` binary with your saved credentials.

No NetworkManager, no daemon, no telemetry. The GUI is served from
**127.0.0.1** only.

### Highlights

- **One library, two frontends.** All logic lives in `src/lib.js`; the CLI and
  the GUI are thin and always in feature parity.
- **Honest latency.** A real TCP connect to the port OpenVPN will use — not ICMP.
- **Remembers your last server** across restarts, so “connect” is one tap.
- **Root password once.** Optionally store it (mode `0600`, encrypted for this
  machine) and connect/disconnect stop prompting — or keep the polkit dialog.
- **Google exit-IP badge.** Per-server verdict, cached for a week (IP gate only).
- **Split tunneling.** Domain blacklist/whitelist through DNS + ipset/iptables.
- **Installable PWA** and a desktop entry, using the same UI.
- **No build step**, one dependency ([`prompts`](https://github.com/terkelg/prompts)).


## Requirements

- Linux (developed on Fedora; any distro with `openvpn` works)
- `openvpn` installed
- [Bun](https://bun.sh) **or** Node 18+ — both run everything here
- Root access for the `tun` device: `sudo`, or polkit (`pkexec`) on the desktop

```bash
sudo dnf install openvpn        # Fedora
sudo apt install openvpn        # Debian / Ubuntu
sudo pacman -S openvpn          # Arch
```

Bun (recommended, but optional):
```bash
curl -fsSL https://bun.sh/install | bash
```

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

## Traffic filter (blacklist / whitelist)

`ovpnc` can split-tunnel your traffic by domain wildcards while the VPN is up:

- **off** — no filtering, everything goes through the VPN (default).
- **blacklist** — matching sites **bypass** the VPN (e.g. keep local banking
  sites out of the tunnel).
- **whitelist** — **only** matching sites go through the VPN; everything else
  uses your normal connection.

```bash
ovpnc filter                       # show mode + rules
ovpnc filter mode blacklist        # off | blacklist | whitelist
ovpnc filter add *.ir yahoo.com    # add rule(s)
ovpnc filter rm *.ir               # remove rule(s)
ovpnc filter clear                 # remove all rules
ovpnc filter cleanup               # force-restore DNS/routing after a crash
```

Rule syntax:

| Rule | Meaning |
|---|---|
| `yahoo.com` | `yahoo.com` and every subdomain (`mail.yahoo.com`) |
| `*.ir` | every domain under `.ir` |
| `*.google.com` | `google.com` and its subdomains |
| `*.*:3000` | any host on port 3000 |
| `yahoo.com:443` | only yahoo.com traffic on port 443 |

### How it works

Domain rules can't be plain IP routes, so while connected with filtering on,
ovpnc launches a small **root helper** (`src/route-helper.js`, pure Node
stdlib) next to `openvpn`:

1. It temporarily takes over `/etc/resolv.conf` (backed up and restored
   automatically) and runs a DNS forwarder on `127.0.0.1:53`.
2. Every DNS answer whose name matches a rule is pushed into `ipset` sets
   (`ovpnc_ips`, and `ovpnc_ports` for port rules like `*.*:3000`).
3. Those sets are firewall-marked and routed by policy: in **blacklist** mode
   marked IPs exit via your original gateway; in **whitelist** mode openvpn is
   started with `--pull-filter ignore redirect-gateway` (default route stays
   physical) and marked IPs are routed through the tun device.
4. A watchdog restores DNS + routing as soon as openvpn exits — even if the
   helper is killed, `ovpnc filter cleanup` restores everything.

Requirements: `sudo dnf install ipset iptables-nft` (in addition to openvpn).

Known limitations: DNS queries are resolved through your normal (pre-VPN)
resolvers, so domains served only inside the VPN network won't resolve while
filtering is on. DNS-over-TCP and DoH bypass the watcher. On systems where
another service aggressively rewrites `/etc/resolv.conf` (e.g. systemd-resolved
regenerating it), the takeover is best-effort.

## Google badge — “can this server hide me from Google?”

Google's IP gate serves you based on your **exit IP**, so that part can only be
measured from inside a tunnel. `ovpnc` therefore checks Google automatically
~3 s after a connection comes up and remembers the verdict per `host:port`
(`~/.config/ovpnc/google-checks.json`, 0600). The GUI shows a **G badge** next
to every server name:

| Badge | Verdict | Meaning |
|---|---|---|
| green ring, colourful G | `pass` | search + Play accept this exit IP (not Iranian) — **IP gate only**, see “Two gates” below |
| amber ring, grey G | `geo` | Google answers, but the exit IP is in Iran — Google can tell |
| red ring, grey G | `fail` | Google unreachable through that server, `/sorry/` “unusual traffic” block, or a “not available in your country” page |
| grey ring, dashed | — | not tested yet, or the cached result is older than 7 days |

Probes: `google.com/generate_204` (reachability), a Google search (block page
detection), a Play Store app page (regional sanctions detection) and
`ipinfo.io` → `cloudflare.com/cdn-cgi/trace` (exit country). Hover the badge for
the full result; tap a server to connect and re-fill it.

```bash
ovpnc google                  # probe Google through the live tunnel (second terminal)
ovpnc google --server opnl.cdntak.com:110   # …and remember it for that server's badge
ovpnc google --list           # remembered verdicts
ovpnc google --clear          # forget them all
```

### Two gates — why Gemini / Flow / Antigravity can still refuse you

A green badge means Google's **IP** gate accepted that server. Signed-in Google
AI products add a **second, account-level gate** that no tunnel can touch:

1. **IP gate** — search, Play, `/sorry/` blocks. This is what the badge measures.
2. **Account gate** — the country Google has *associated with your account*, the
   one printed on the [Google Terms of Service](https://policies.google.com/terms)
   page. Antigravity’s own FAQ says: *“Your account must be associated with a
   country or territory where Antigravity is available”* and *“Check the country
   listed on the Google Terms of Service page. If this is the wrong country, you
   can submit a request to change your associated region.”*
   [Gemini](https://support.google.com/gemini/answer/13575153) and
   [Flow](https://support.google.com/flow/answer/16353544) publish country lists
   the same way; Flow’s list omits Iran, Russia, Belarus, Cuba, Syria, North
   Korea, Afghanistan, Libya, Myanmar and Sudan, among others.

So before blaming a server:

- Switching servers **cannot** change the account gate. If your account is
  associated with an unsupported country, `gemini.google.com`, `flow.google.com`
  and Antigravity answer *“not available in your country”* however clean the exit
  IP is. The badge will still be green, correctly — the IP really is fine.
- After a genuine move, the legitimate fix is Google’s
  [country-association form](https://policies.google.com/country-association-form);
  approval needs evidence of residence. Even then entitlement can stay stale —
  [antigravity-cli#1133](https://github.com/google-antigravity/antigravity-cli/issues/1133)
  documents users with an approved US/NL association, US payments profile and
  verified US/NL egress still getting `403 UNSUPPORTED_LOCATION`.
- **These hosts cannot be probed anonymously.** `gemini.google.com`,
  `flow.google.com` and `antigravity.google` all return `200` to a signed-out
  client from any location; the real verdict comes from
  `cloudaicompanion.googleapis.com` only after OAuth. That is why the badge stays
  out of that business and labels itself “IP check only”.

Honest limits: a badge is a **snapshot** of one moment (Google also reacts to
your account, cookies and traffic patterns), and it measures whatever path
your traffic takes — in whitelist filter mode Google only goes through the
tunnel if `*.google.com` is a rule.

## Usage


```bash
ovpnc list              # scan folder, print every server from every file
ovpnc ping              # test TCP latency to every server found
ovpnc connect           # ping all, pick from sorted list, connect
ovpnc connect --last    # reconnect to the server you used last (no menu)
ovpnc connect --server opnl.cdntak.com   # skip picking, use this host directly
ovpnc connect --no-ping   # skip the latency test, just show the plain list
ovpnc root set          # save your login password once — no sudo prompt
ovpnc root status       # is a root password saved? does sudo still ask?
ovpnc root forget       # delete the saved root password
ovpnc doctor            # read-only diagnosis: other VPNs, DNS, filter, routes
```

`connect` will:
1. Scan the profiles folder and parse the `remote` lines of every `.ovpn`.
2. Ping (TCP-connect) all servers concurrently and sort by latency.
3. Show an arrow-key menu like `host:port  (23 ms)  — serverA.ovpn`, with the
   server you used last moved to the top and marked `· last used`.
4. Write a temporary config (single server only, relative file references
   like `ca`/`cert`/`key`/`tls-auth` rewritten to absolute paths) + temporary
   auth file into `/dev/shm` (RAM-backed) with `600` permissions.
5. Run `sudo openvpn --config <tmp> --auth-user-pass <tmp>`, showing live
   OpenVPN logs in your terminal.
6. On exit (including Ctrl-C), delete the temporary files.

Creating a `tun` interface needs root, so `sudo` runs openvpn. Run
`ovpnc root set` once and the password is verified against `sudo` and stored
(see [Saving the root password](#saving-the-root-password)) — `connect` then
feeds it to `sudo -S` and never prompts again. Without it, sudo prompts in the
terminal exactly as before.

The server you connect to is remembered in `~/.config/ovpnc/config.json`
(`lastChoice`), so after any restart both the CLI menu and the GUI offer it
first. `ovpnc connect --last` skips the menu entirely.

## How the "ping" works

Real ICMP ping needs raw sockets (root) and is often blocked by firewalls
anyway. Instead, `ovpnc` opens a TCP connection to each server's actual
OpenVPN port (e.g. `opde.cdntak.com:110`) and times how long the handshake
takes. This is arguably more useful than ICMP since it tests the exact
port/protocol you're about to actually use.

## Troubleshooting a slow connection

`ovpnc doctor` prints a read-only snapshot — openvpn version, filter mode, DNS,
default routes and any other active VPN. It never changes anything:

```bash
ovpnc doctor
```

Three things account for almost every "the VPN feels slow" report.

### 1. Another VPN is already connected

If a default route already points at a `tun`/`ppp` device (a NetworkManager
VPN, a corporate VPN, another client), ovpnc's tunnel is built **inside** it:
double encryption, double round trips, stacked MTUs. Light pages still load,
video stalls. Both frontends now show an amber warning, and `ovpnc doctor`
names the tunnel.

```bash
nmcli connection show --active     # is another VPN up?
nmcli connection down <name>       # drop it, then reconnect ovpnc
```

### 2. The traffic filter is on

`blacklist` / `whitelist` take over `/etc/resolv.conf` and run a small DNS
forwarder on `127.0.0.1:53` — that is how domain rules get resolved. If you do
not need split tunneling, turn it off and compare:

```bash
ovpnc filter mode off
```

(If a previous run was killed mid-flight, `ovpnc filter cleanup` restores DNS
and routing.)

### 3. MTU

A tunnel cannot carry 1500-byte packets. If the profile inherits 1500, the large
ones are dropped and TCP stalls — pages half-load, video never starts. Add two
lines to the offending `.ovpn`:

```
mssfix 1400
tun-mtu 1400
```

Prefer the provider's **UDP** endpoint over TCP when you have the choice: a TCP
tunnel inside TCP doubles retransmissions and is the most common reason a
working VPN still feels slow.

## Files

- `src/lib.js` — folder scanning, remote parsing, latency testing, config
  rewriting, app config load/save, last-choice memory, traffic-filter rules,
  Google probes + cache, root-password vault, sudo helpers.
- `src/index.js` — CLI commands: `setup`, `list`, `ping`, `connect`, `root`,
  `filter`, `google`.
- `~/.config/ovpnc/config.json` — your settings plus `lastChoice` (mode 0600).
- `~/.config/ovpnc/root.json` — optional root-password vault (mode 0600,
  AES-256-GCM encrypted with a key derived from this machine).
- `~/.config/ovpnc/google-checks.json` — remembered Google verdicts.

## Saving the root password

`openvpn` must run as root to create the `tun` device. Instead of typing your
password on every connect *and* every disconnect, ovpnc can remember it:

```bash
ovpnc root set       # asks once, verifies with `sudo -k -v`, then stores it
ovpnc root status    # saved? does sudo still ask?
ovpnc root forget    # delete it
```

How it is stored, honestly:

- File `~/.config/ovpnc/root.json`, mode `0600` (only your user can read it).
- AES-256-GCM with a 32-byte key derived by scrypt from a machine-bound secret
  (`/etc/machine-id` + your username), so it is not lying around in plain text
  in backups or dotfile syncs, and copying the file to another machine does
  nothing.
- **It is not protection against someone who can already run programs as your
  user** — they can read the same machine-id and the ovpnc source. Treat it as
  “kept out of plain sight”, not as a secret store. Only enable it on a machine
  you trust; `ovpnc root forget` removes it.
- The password is never logged and never sent anywhere. It only travels over
  a pipe into `sudo -S` on this machine.

Prefer to store nothing? Simply never run `ovpnc root set` (CLI) and pick
**Use the system password dialog instead** in the GUI — that keeps the polkit
(`pkexec`) dialog as before.

## GUI

Everything the CLI can do is also available in a web GUI with a mobile-style
"midnight aurora" look: a glass app card on a drifting dark gradient, one big
power orb that breathes while connected, and glass sheets for everything else.

```bash
bun src/gui.js        # or: node src/gui.js
```

This starts a tiny server on `http://127.0.0.1:7877` (localhost only) and opens
your browser:

- **Power orb** — connect with one tap. It targets the server you used last (or
  the fastest one) and turns into **Disconnect** with a glowing ring while the
  tunnel is up; a spinner and an amber pulse while connecting.
- **Server card** — always shows the current target (`Last used server`,
  `Suggested server` or `Connected to`) with the profile name and latency.
- **Stat tiles** — live uptime and the Google verdict while connected; profile
  count, server count and “last used” age when idle.
- **Servers** — a sheet with every server: tap to connect, plus **Rescan** and
  **Ping all** (fastest first). The row you used last is highlighted and tagged
  `LAST`, and each row carries its **Google badge**.
- **Settings** — a sheet with **Setup** (profiles folder, username, password),
  **Security** (root-password state and forget), **Filter** (black/whitelist
  rules) and **Logs** (live OpenVPN output, auto-follow, clear).
- **Unlock sheet** — when root is needed and no password is saved yet, a small
  lock sheet asks for your computer password once, with a *Remember on this
  computer* switch. It writes the same vault as `ovpnc root set`, so entering it
  in the GUI also makes the CLI prompt-free (and the other way round).

Elevation order in the GUI: saved root password (`sudo -S`) → passwordless sudo
(`sudo -n`) → the polkit dialog (`pkexec`). Choose **Use the system password
dialog instead** in the unlock sheet to stay on polkit and store nothing.
Set `OVPNC_USE_SUDO=1` to force plain sudo, `OVPNC_PORT` to change the port.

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

Copies the icon into `~/.local/share/icons/hicolor/` and writes
`~/.local/share/applications/ovpnc.desktop`, so **ovpnc** appears in your
application launcher (KDE/GNOME) with its own power-symbol icon. Re-run it if
you move the project folder.

## Data & privacy

| What | Where | Mode |
|---|---|---|
| Settings, VPN credentials, last server | `~/.config/ovpnc/config.json` | `0600` |
| Optional root password vault | `~/.config/ovpnc/root.json` | `0600` |
| Remembered Google verdicts | `~/.config/ovpnc/google-checks.json` | `0600` |
| Per-connection config + auth file | `/dev/shm/ovpnc-*` (RAM), deleted on exit | `0700` |

Nothing is sent to any server except the VPN endpoints you choose, plus the
Google/ipinfo requests made by the explicit **Google check**. The GUI binds to
`127.0.0.1` only.

## Contributing

Bug reports and PRs are welcome — see [CONTRIBUTING.md](CONTRIBUTING.md) and
[AGENTS.md](AGENTS.md) for the house rules. Quick check before you push:

```bash
npm test     # syntax + CLI scan + read-only GUI API, no root needed
```

## License

[MIT](LICENSE) © Hamed Faryabi


## Agent-ready

`AGENTS.md` holds the project rules for AI agents, and `.claude/skills/`
contains reusable task recipes (`ovpnc-development`, `ovpnc-gui`,
`ovpnc-desktop`). Keep CLI and GUI in feature parity: logic lives in
`src/lib.js` only.
