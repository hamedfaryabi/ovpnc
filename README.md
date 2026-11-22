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
  rewriting, app config load/save, traffic-filter rules, Google probes + cache.
- `src/index.js` — CLI commands: `setup`, `list`, `ping`, `connect`, `filter`, `google`.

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
  fastest-first after pinging). Each name carries a **Google badge** filled by an
  automatic check a few seconds after connecting (see above); the sheet's
  **Forget** button drops all remembered verdicts.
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
