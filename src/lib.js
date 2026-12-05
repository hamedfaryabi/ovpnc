import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import net from "node:net";
import https from "node:https";
import crypto from "node:crypto";
import { spawn, execFileSync } from "node:child_process";

/**
 * Config lives in ~/.config/ovpnc. OVPNC_CONFIG_DIR overrides it (tests,
 * portable installs) — the CLI and GUI both honour it through this constant.
 */
export const CONFIG_DIR = process.env.OVPNC_CONFIG_DIR || path.join(os.homedir(), ".config", "ovpnc");
export const APP_CONFIG_FILE = path.join(CONFIG_DIR, "config.json");
export const GOOGLE_CACHE_FILE = path.join(CONFIG_DIR, "google-checks.json");

/** Load saved app config ({ profilesDir, username, password }), or null if not set up yet. */
export function loadAppConfig() {
  try {
    const raw = fs.readFileSync(APP_CONFIG_FILE, "utf8");
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/** Save app config with restrictive permissions (readable/writable by you only). */
export function saveAppConfig(cfg) {
  fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(APP_CONFIG_FILE, JSON.stringify(cfg, null, 2), { mode: 0o600 });
}

/** Expand a leading `~` (or bare `~`) in a path to the user's home directory. */
export function expandPath(p) {
  const trimmed = String(p || "").trim();
  if (trimmed === "~") return os.homedir();
  if (trimmed.startsWith("~/")) return path.join(os.homedir(), trimmed.slice(2));
  return trimmed;
}

/** Recursively find every `.ovpn` file under `dir`, sorted by path. */
export function listOvpnFiles(dir) {
  const out = [];
  const walk = (d) => {
    let entries;
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return; // unreadable subdir — skip silently
    }
    for (const ent of entries) {
      const full = path.join(d, ent.name);
      if (ent.isDirectory()) {
        walk(full);
      } else if (ent.isFile() && /\.ovpn$/i.test(ent.name)) {
        out.push(full);
      }
    }
  };
  walk(dir);
  return out.sort();
}

/**
 * Load every .ovpn file in `dir` and parse its `remote` lines.
 * Files with no `remote` lines are returned in `skipped` (with a reason).
 */
export function loadProfiles(dir) {
  const profiles = [];
  const skipped = [];
  for (const file of listOvpnFiles(dir)) {
    let text;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch (err) {
      skipped.push({ file, reason: `unreadable: ${err.message}` });
      continue;
    }
    const remotes = parseRemotes(text);
    if (remotes.length === 0) {
      skipped.push({ file, reason: "no `remote` lines found" });
      continue;
    }
    profiles.push({ file, name: path.basename(file), text, remotes });
  }
  return { profiles, skipped };
}

/** Parse all `remote <host> <port>` lines out of an .ovpn config. */
export function parseRemotes(configText) {
  const remotes = [];
  const re = /^\s*remote\s+(\S+)\s+(\d+)\s*$/gm;
  let m;
  while ((m = re.exec(configText)) !== null) {
    remotes.push({ host: m[1], port: Number(m[2]) });
  }
  return remotes;
}

/**
 * Rewrite the config so it only contains ONE remote line (the chosen server),
 * dropping `remote-random` and all other `remote` lines. Everything else
 * (certs, keys, tls-auth, options) is left untouched.
 *
 * If `baseDir` is given (the directory of the original .ovpn file), relative
 * file references (ca, cert, key, tls-auth, ...) are rewritten to absolute
 * paths so the temp config still works when written elsewhere (e.g. /dev/shm).
 */
export function buildConfigForServer(configText, host, port, baseDir = null) {
  const FILE_OPTS = /^(ca|cert|key|tls-auth|tls-crypt|crl-verify|dh|pkcs12)\s+(\S+)$/;
  const lines = configText.split(/\r?\n/);
  const out = [];
  let inserted = false;

  for (const line of lines) {
    const trimmed = line.trim();

    if (/^remote-random\b/.test(trimmed)) {
      continue; // drop, we only ever keep one remote now
    }

    if (/^remote\s+\S+\s+\d+\s*$/.test(trimmed)) {
      if (!inserted) {
        out.push(`remote ${host} ${port}`);
        inserted = true;
      }
      continue; // skip all remote lines, replaced by the single one above
    }

    // Resolve relative file references so the rewritten config works from /dev/shm.
    if (baseDir) {
      const m = trimmed.match(FILE_OPTS);
      if (m && !path.isAbsolute(m[2])) {
        const abs = path.resolve(baseDir, m[2]);
        if (fs.existsSync(abs)) {
          out.push(`${m[1]} ${abs}`);
          continue;
        }
      }
    }

    out.push(line);
  }

  return out.join("\n");
}

/**
 * Measure TCP connect latency to a host:port. Doesn't need root (unlike ICMP ping)
 * and directly tests the same transport OpenVPN will use if proto is tcp.
 */
export function tcpPing(host, port, timeoutMs = 3000) {
  return new Promise((resolve) => {
    const start = Date.now();
    let settled = false;

    const socket = net.connect({ host, port });

    const finish = (result) => {
      if (settled) return;
      settled = true;
      socket.removeAllListeners();
      socket.destroy();
      resolve(result);
    };

    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish({ host, port, ok: true, ms: Date.now() - start }));
    socket.once("timeout", () => finish({ host, port, ok: false, ms: null, error: "timeout" }));
    socket.once("error", (err) => finish({ host, port, ok: false, ms: null, error: err.code || err.message }));
  });
}

/** Run tcpPing against a list of {host, port} concurrently, sorted fastest first. */
export async function pingAll(remotes, timeoutMs = 3000) {
  const results = await Promise.all(remotes.map((r) => tcpPing(r.host, r.port, timeoutMs)));
  return results.sort((a, b) => {
    if (a.ok && b.ok) return a.ms - b.ms;
    if (a.ok) return -1;
    if (b.ok) return 1;
    return 0;
  });
}

/** A writable, private (0700) directory to stash temp connection files in. */
export function secureTempDir() {
  // Prefer /dev/shm (tmpfs, RAM-backed) when available so secrets never touch disk.
  const base = fs.existsSync("/dev/shm") ? "/dev/shm" : os.tmpdir();
  const dir = fs.mkdtempSync(path.join(base, "ovpnc-"));
  fs.chmodSync(dir, 0o700);
  return dir;
}

/* ------------------------------------------------------------------ *
 * Traffic filter (blacklist / whitelist split tunneling)
 *
 * Rules are domain wildcards like `*.ir`, `*.google.com`, `*.*:3000`
 * or plain domains like `yahoo.com` (optionally `yahoo.com:443`).
 *
 * Matching semantics (documented in the README):
 *   - everything is lowercased; scheme, path and trailing dot are stripped
 *   - a rule may end with `:<port>` to restrict matching to that port
 *   - a plain domain matches the domain itself and all its subdomains
 *   - `*` matches any characters, including dots (`*.ir` matches a.b.ir)
 *   - a leading `*.` also matches the bare base (`*.google.com` matches
 *     `google.com` itself)
 * ------------------------------------------------------------------ */

export const FILTER_MODES = ["off", "blacklist", "whitelist"];

/** Escape a string for use inside a RegExp, leaving `*` for wildcard handling. */
function escapeRe(s) {
  return s.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
}

/** Translate a wildcard host pattern (may contain `*`) into a RegExp source. */
function wildToRe(host) {
  return host.split("*").map(escapeRe).join(".*");
}

/** Build the RegExp that decides whether a DNS name matches a rule's host part. */
export function hostPatternToRegex(host) {
  if (host === "*") return /^.*$/;
  if (host.startsWith("*.")) {
    const rest = host.slice(2);
    if (rest === "*") return /^(?:.*\.)?.*$/; // `*.*` — any dotted host
    if (rest.includes("*")) return new RegExp(`^(?:.*\\.)?${wildToRe(rest)}$`);
    return new RegExp(`^(?:.*\\.)?${escapeRe(rest)}$`); // base + all subdomains
  }
  if (host.includes("*")) return new RegExp(`^${wildToRe(host)}$`);
  return new RegExp(`^(?:.*\\.)?${escapeRe(host)}$`); // plain domain + subdomains
}

/**
 * Normalize a raw filter rule into `{ raw, host, port }` (port null = any
 * port) or `null` if the rule is invalid.
 */
export function normalizeRule(raw) {
  let s = String(raw || "").trim().toLowerCase();
  if (!s) return null;
  s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//, ""); // strip scheme
  s = s.split("/")[0]; // strip path
  s = s.replace(/\.+$/, ""); // strip trailing dot
  if (!s) return null;

  let port = null;
  const pm = s.match(/^(.+):(\d{1,5})$/);
  if (pm) {
    const p = Number(pm[2]);
    if (p < 1 || p > 65535) return null;
    port = p;
    s = pm[1].replace(/\.+$/, "");
    if (!s) return null;
  }

  // label chars: letters, digits, `_`, `-`, and `*` as the wildcard
  if (!/^[a-z0-9_*-]+(\.[a-z0-9_*-]+)*$/.test(s)) return null;
  if (!s.includes("*") && s.length < 2) return null;

  return { raw: port != null ? `${s}:${port}` : s, host: s, port };
}

/** Compile raw rules into matchers `{ raw, host, port, re }` (invalid rules dropped). */
export function compileRules(rules) {
  const out = [];
  for (const r of rules || []) {
    const n = normalizeRule(r);
    if (!n) continue;
    out.push({ ...n, re: hostPatternToRegex(n.host) });
  }
  return out;
}

/** Read the filter settings out of an app config, normalized and safe. */
export function getFilterSettings(cfg) {
  const f = (cfg && cfg.filter) || {};
  const mode = FILTER_MODES.includes(f.mode) ? f.mode : "off";
  const rules = Array.isArray(f.rules) ? [...new Set(f.rules.map((r) => normalizeRule(r)?.raw).filter(Boolean))] : [];
  return { mode, rules };
}

/** Persist filter settings, preserving every other key of the app config. */
export function saveFilterSettings(filter) {
  const cfg = loadAppConfig() || {};
  cfg.filter = filter;
  saveAppConfig(cfg);
}

/* ------------------------------------------------------------------ *
 * Google eligibility check
 *
 * Google decides what you get to see from your **exit IP**, so this can
 * only be measured from inside a tunnel. `checkGoogle()` is therefore
 * called after a connection is up and the verdict is cached per
 * `host:port` so the GUI can badge every profile it has already seen.
 *
 * Verdicts:
 *   pass — Google answers normally and the exit IP is not in Iran
 *   geo  — Google answers, but the exit IP is Iranian (Google knows)
 *   fail — Google unreachable, or it serves its "unusual traffic" block
 *          or a "not available in your country" sanctions page
 * ------------------------------------------------------------------ */

export const GOOGLE_VERDICTS = ["pass", "geo", "fail"];
/** A cached badge is considered stale after a week. */
export const GOOGLE_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** Drop cached checks older than this when writing. */
const GOOGLE_CACHE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

const BROWSER_UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36";

/** Markers Google/Play use when they refuse a region or an "abusive" IP. */
const GOOGLE_BLOCK_MARKERS = [
  /\/sorry\/index/i,
  /detected unusual traffic/i,
  /unusual traffic from your computer network/i,
  /is(?:n't| not) available in your country/i,
  /has not been made available in your country/i,
];

/**
 * One HTTPS GET with a hard timeout. Redirects are NOT followed so the
 * caller can inspect `Location` (Google bounces blocked clients to /sorry/).
 * Resolves `{ ok, status, location, body, error }` and never rejects.
 */
export function httpsGet(url, { timeoutMs = 8000, maxBytes = 96 * 1024, headers = {} } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    let req = null;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      try {
        req?.destroy();
      } catch {
        /* already gone */
      }
      resolve(result);
    };

    try {
      req = https.request(
        url,
        {
          method: "GET",
          timeout: timeoutMs,
          headers: { "user-agent": BROWSER_UA, "accept-language": "en-US,en;q=0.9", ...headers },
        },
        (res) => {
          const chunks = [];
          let size = 0;
          res.on("data", (chunk) => {
            if (size >= maxBytes) return;
            chunks.push(chunk);
            size += chunk.length;
          });
          res.on("end", () =>
            finish({
              ok: true,
              status: res.statusCode,
              location: res.headers.location || null,
              body: Buffer.concat(chunks).toString("utf8").slice(0, maxBytes),
            })
          );
          res.on("error", (err) => finish({ ok: false, status: null, error: err.code || err.message }));
        }
      );
    } catch (err) {
      return finish({ ok: false, status: null, error: err.code || err.message });
    }

    req.on("timeout", () => finish({ ok: false, status: null, error: "timeout" }));
    req.on("error", (err) => finish({ ok: false, status: null, error: err.code || err.message }));
    req.end();
  });
}

/** True when a response is a Google block/challenge/sanctions page. */
function isGoogleBlock(res) {
  if (!res || !res.ok) return false;
  if (res.status === 429) return true;
  const text = `${res.location || ""}\n${res.body || ""}`;
  return GOOGLE_BLOCK_MARKERS.some((re) => re.test(text));
}

/** Ask a third party what country our exit IP is in (ipinfo, then Cloudflare). */
async function probeExitGeo(timeoutMs) {
  const info = await httpsGet("https://ipinfo.io/json", { timeoutMs, maxBytes: 8192 });
  if (info.ok && info.status === 200) {
    try {
      const j = JSON.parse(info.body);
      if (j.country) {
        return { country: String(j.country).toUpperCase(), ip: j.ip || null, source: "ipinfo.io" };
      }
    } catch {
      /* fall through to Cloudflare */
    }
  }
  const cf = await httpsGet("https://www.cloudflare.com/cdn-cgi/trace", { timeoutMs, maxBytes: 8192 });
  if (cf.ok && cf.status === 200) {
    const fields = {};
    for (const line of cf.body.split("\n")) {
      const i = line.indexOf("=");
      if (i > 0) fields[line.slice(0, i).trim()] = line.slice(i + 1).trim();
    }
    if (fields.loc) return { country: fields.loc.toUpperCase(), ip: fields.ip || null, source: "cloudflare.com" };
  }
  return { country: null, ip: null, source: null, error: info.error || cf.error || "no geo answer" };
}

/**
 * Run the Google probes through the *current* connection and return a
 * verdict: `{ verdict, country, ip, detail, reasons, ms, checkedAt }`.
 * Never throws — network failures become a `fail` verdict.
 *
 * Scope: this measures Google's *IP* gate only (search, Play, block pages).
 * Signed-in AI products (Gemini, Flow, Antigravity, AI Studio) add a second,
 * account-level gate — the country on your Google Terms of Service page —
 * which no tunnel can change, so `pass` never promises those work.
 */
export async function checkGoogle({ timeoutMs = 8000 } = {}) {
  const started = Date.now();
  const [geo, gen204, search, play] = await Promise.all([
    probeExitGeo(timeoutMs),
    httpsGet("https://www.google.com/generate_204", { timeoutMs, maxBytes: 4096 }),
    httpsGet("https://www.google.com/search?q=weather&hl=en&gl=us&pws=0", {
      timeoutMs,
      maxBytes: 128 * 1024,
    }),
    httpsGet("https://play.google.com/store/apps/details?id=com.google.android.apps.youtube.music&hl=en&gl=US", {
      timeoutMs,
      maxBytes: 128 * 1024,
    }),
  ]);

  const reasons = [];
  const googleReachable = gen204.ok || search.ok || play.ok;
  const searchBlocked = isGoogleBlock(search);
  const playBlocked = isGoogleBlock(play);
  const genBlocked = isGoogleBlock(gen204);

  reasons.push(
    gen204.ok
      ? `google.com/generate_204 → ${gen204.status ?? "?"}`
      : `google.com unreachable (${gen204.error})`
  );
  if (search.ok) reasons.push(`google.com/search → ${search.status ?? "?"}${searchBlocked ? " (blocked page)" : ""}`);
  else reasons.push(`google.com/search → ${search.error}`);
  if (play.ok) reasons.push(`play.google.com → ${play.status ?? "?"}${playBlocked ? " (region refused)" : ""}`);
  else reasons.push(`play.google.com → ${play.error}`);

  let verdict;
  if (playBlocked) {
    verdict = "fail";
    reasons.unshift("Google refuses its services for this region");
  } else if (searchBlocked || genBlocked) {
    verdict = "fail";
    reasons.unshift('Google shows its "unusual traffic" block for this IP');
  } else if (!googleReachable) {
    verdict = "fail";
    reasons.unshift("Google is not reachable through this connection");
  } else if (geo.country === "IR") {
    verdict = "geo";
    reasons.unshift(`exit IP ${geo.ip || "?"} is in Iran — Google can tell`);
  } else {
    verdict = "pass";
    reasons.unshift(`Google answers normally — exit ${geo.country || "unknown"}`);
  }

  if (verdict === "pass") {
    reasons.push("scope: exit IP only — Google AI apps also check your account country");
  }

  const detail =
    verdict === "pass"
      ? `Google accepts this IP${geo.country ? ` — exit ${geo.country}` : ""}`
      : verdict === "geo"
        ? `Google sees an Iranian IP${geo.ip ? ` (${geo.ip})` : ""}`
        : reasons[0];

  return {
    verdict,
    country: geo.country,
    ip: geo.ip,
    geoSource: geo.source,
    detail,
    reasons,
    ms: Date.now() - started,
    checkedAt: Date.now(),
  };
}

/** Cache key for a server entry. */
export function googleKey(host, port) {
  return `${host}:${port}`;
}

/** Read the remembered per-server verdicts (`{"host:port": result}`). */
export function loadGoogleChecks() {
  try {
    const parsed = JSON.parse(fs.readFileSync(GOOGLE_CACHE_FILE, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/** Write the remembered verdicts (0600, under ~/.config/ovpnc). */
export function saveGoogleChecks(map) {
  fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(GOOGLE_CACHE_FILE, JSON.stringify(map, null, 2), { mode: 0o600 });
}

/** Remember a result for one server, pruning entries older than 30 days. */
export function recordGoogleCheck(host, port, result) {
  const map = loadGoogleChecks();
  const cutoff = Date.now() - GOOGLE_CACHE_MAX_AGE_MS;
  for (const [key, value] of Object.entries(map)) {
    if (!value || typeof value.checkedAt !== "number" || value.checkedAt < cutoff) delete map[key];
  }
  map[googleKey(host, port)] = result;
  try {
    saveGoogleChecks(map);
  } catch {
    /* a read-only config dir must not break connecting */
  }
  return map;
}

/** True when a cached verdict is older than the badge TTL. */
export function isGoogleCheckStale(entry, ttlMs = GOOGLE_CACHE_TTL_MS) {
  return !entry || typeof entry.checkedAt !== "number" || Date.now() - entry.checkedAt > ttlMs;
}



/* ------------------------------------------------------------------ *
 * Remembered last choice
 *
 * The server you connected to last is stored in the app config so both
 * frontends can offer it first after a restart instead of making you
 * pick again. Stored as `lastChoice` next to profilesDir/username.
 * ------------------------------------------------------------------ */

/** Remember (or, with a falsy argument, forget) the last server used. */
export function saveLastChoice(choice) {
  const cfg = loadAppConfig() || {};
  if (!choice || !choice.host || !Number.isFinite(Number(choice.port))) {
    delete cfg.lastChoice;
  } else {
    cfg.lastChoice = {
      host: String(choice.host),
      port: Number(choice.port),
      file: choice.file ? String(choice.file) : null,
      name: choice.name ? String(choice.name) : null,
      at: Date.now(),
    };
  }
  try {
    saveAppConfig(cfg);
  } catch {
    /* a read-only config dir must not break connecting */
  }
  return cfg.lastChoice || null;
}

/** Read the remembered last choice, normalized, or null when there is none. */
export function getLastChoice(cfg = loadAppConfig()) {
  const c = cfg && cfg.lastChoice;
  if (!c || typeof c.host !== "string" || !c.host) return null;
  const port = Number(c.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return {
    host: c.host,
    port,
    file: typeof c.file === "string" && c.file ? c.file : null,
    name: typeof c.name === "string" && c.name ? c.name : null,
    at: Number(c.at) || null,
  };
}

/** True when `entry` is the remembered last choice. */
export function isLastChoice(entry, last = null) {
  const l = last === null ? getLastChoice() : last;
  return Boolean(l && entry && entry.host === l.host && Number(entry.port) === l.port);
}

/* ------------------------------------------------------------------ *
 * Network diagnostics
 * ------------------------------------------------------------------ */

/** Names of NetworkManager connections that are currently active. */
export function activeNmConnections() {
  try {
    const out = execFileSync("nmcli", ["-t", "-f", "NAME,TYPE", "connection", "show", "--active"], {
      encoding: "utf8",
      timeout: 2000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return out
      .split("\n")
      .map((line) => line.split(":"))
      .filter((pair) => pair.length >= 2)
      .map(([name, type]) => ({ name, type }));
  } catch {
    return []; // nmcli missing or the bus is unreachable
  }
}

/**
 * Default routes that point at a tunnel device (tun/tap/ppp/wg).
 *
 * One entry means a VPN is already carrying all traffic. Starting ovpnc on top
 * of that builds a tunnel inside a tunnel: double encryption, double round
 * trips and stacked MTUs — the usual reason a VPN "feels slow" or video stops
 * loading while simple pages still work. Both frontends warn about this.
 */
export function listActiveVpns() {
  let out = "";
  try {
    out = execFileSync("ip", ["route", "show", "default"], {
      encoding: "utf8",
      timeout: 2000,
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return []; // no `ip` binary or no permission — stay quiet
  }

  const vpnNames = activeNmConnections()
    .filter((c) => c.type === "vpn")
    .map((c) => c.name);

  const found = new Map();
  for (const line of out.split("\n")) {
    const dev = line.match(/\bdev\s+(\S+)/)?.[1];
    if (!dev || !/^(tun|tap|ppp|wg|vpn|utun)\d*/i.test(dev)) continue;
    if (found.has(dev)) continue;
    found.set(dev, {
      dev,
      via: line.match(/\bvia\s+(\S+)/)?.[1] || null,
      metric: Number(line.match(/\bmetric\s+(\d+)/)?.[1] || 0),
      // nmcli reports a VPN on its underlying device, so we cannot map
      // device → name; if exactly one VPN is up, that is the one.
      name: vpnNames.length === 1 ? vpnNames[0] : null,
    });
  }
  return [...found.values()];
}

/** Human sentence for a list from `listActiveVpns()`, or null when empty. */
export function describeActiveVpns(vpns = listActiveVpns()) {
  if (!vpns.length) return null;
  const label = vpns.map((v) => (v.name ? `${v.name} (${v.dev})` : v.dev)).join(", ");
  return `Another VPN is already routing your traffic: ${label}. Two tunnels at once is slow and can break video — disconnect it if this feels slow.`;
}


/* ------------------------------------------------------------------ *
 * Root password vault
 *
 * openvpn needs root to create the tun device. Instead of a polkit dialog
 * on every connect/disconnect, the user may enter their login password
 * once; it is cached for the session and (opt-in) across restarts.
 *
 * At rest it is AES-256-GCM encrypted with a key derived (scrypt) from a
 * machine-bound secret — this keeps the password out of plain sight in
 * backups/dotfile syncs. It is NOT protection against someone who can
 * already run code as this user: they can read the same machine-id and
 * this source file. The UI says so in plain words; do not oversell it.
 * ------------------------------------------------------------------ */

export const ROOT_VAULT_FILE = path.join(CONFIG_DIR, "root.json");
const VAULT_FORMAT = "ovpnc-root-v1";
const VAULT_ALGORITHM = "aes-256-gcm+scrypt";

/** Machine-bound secret: machine-id + username. Falls back to the hostname. */
function machineSecret() {
  let machineId = "";
  for (const file of ["/etc/machine-id", "/var/lib/dbus/machine-id"]) {
    try {
      machineId = fs.readFileSync(file, "utf8").trim();
      if (machineId) break;
    } catch {
      /* not available on this system — try the next one */
    }
  }
  let user = "unknown";
  try {
    user = os.userInfo().username;
  } catch {
    /* keep the fallback */
  }
  return `${VAULT_FORMAT}:${user}:${machineId || os.hostname()}`;
}

/** Derive the 32-byte AES key for a stored salt. */
function vaultKey(salt) {
  return crypto.scryptSync(machineSecret(), salt, 32, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
}

/** Encrypt and store the root password (file mode 0600). */
export function saveRootPassword(password) {
  if (typeof password !== "string" || password.length === 0) {
    throw new Error("Refusing to store an empty root password.");
  }
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", vaultKey(salt), iv);
  const data = Buffer.concat([cipher.update(password, "utf8"), cipher.final()]);
  const payload = {
    v: 1,
    algorithm: VAULT_ALGORITHM,
    salt: salt.toString("base64"),
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    data: data.toString("base64"),
    savedAt: Date.now(),
  };
  fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(ROOT_VAULT_FILE, JSON.stringify(payload, null, 2), { mode: 0o600 });
  try {
    fs.chmodSync(ROOT_VAULT_FILE, 0o600);
  } catch {
    /* best effort on odd filesystems */
  }
  return true;
}

/** Decrypt the stored root password, or null if absent/unreadable/foreign. */
export function loadRootPassword() {
  let payload;
  try {
    payload = JSON.parse(fs.readFileSync(ROOT_VAULT_FILE, "utf8"));
  } catch {
    return null;
  }
  try {
    if (!payload || payload.algorithm !== VAULT_ALGORITHM) return null;
    const decipher = crypto.createDecipheriv(
      "aes-256-gcm",
      vaultKey(Buffer.from(payload.salt, "base64")),
      Buffer.from(payload.iv, "base64")
    );
    decipher.setAuthTag(Buffer.from(payload.tag, "base64"));
    const out = Buffer.concat([
      decipher.update(Buffer.from(payload.data, "base64")),
      decipher.final(),
    ]).toString("utf8");
    return out || null;
  } catch {
    return null; // wrong machine, tampered file, or hand-edited JSON
  }
}

/** True when a decryptable root password is stored. */
export function hasRootPassword() {
  return loadRootPassword() !== null;
}

/** Delete the stored root password. Returns true when the file is gone. */
export function forgetRootPassword() {
  try {
    fs.rmSync(ROOT_VAULT_FILE, { force: true });
    return true;
  } catch {
    return false;
  }
}
/* ------------------------------------------------------------------ *
 * sudo probes / elevation helpers
 * ------------------------------------------------------------------ */

/**
 * Check whether `sudo` accepts us without asking (`sudo -n -v`): either the
 * sudoers has NOPASSWD for us or a timestamp is still valid. Resolves to
 * `true` when a password would be needed (including "sudo not installed").
 */
export function sudoRequiresPassword(timeoutMs = 5000) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (needs) => {
      if (settled) return;
      settled = true;
      resolve(needs);
    };
    let child;
    try {
      child = spawn("sudo", ["-n", "-v"], { stdio: "ignore" });
    } catch {
      return done(true);
    }
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        /* already gone */
      }
      done(true);
    }, timeoutMs);
    child.on("error", () => {
      clearTimeout(timer);
      done(true); // no sudo binary — treat as "cannot elevate silently"
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      done(code !== 0);
    });
  });
}

/**
 * Validate a login password against sudo. `-k` drops any cached timestamp
 * first, so a stale/wrong password stored on disk is always caught.
 * Resolves `{ ok, error }` and never rejects.
 */
export function verifyRootPassword(password, timeoutMs = 20000) {
  return new Promise((resolve) => {
    if (typeof password !== "string" || password.length === 0) {
      return resolve({ ok: false, error: "Enter your computer login password." });
    }
    let settled = false;
    const done = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    let child;
    try {
      child = spawn("sudo", ["-S", "-k", "-p", "", "-v"], { stdio: ["pipe", "ignore", "pipe"] });
    } catch (err) {
      return done({ ok: false, error: err.message });
    }
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      if (stderr.length < 4000) stderr += chunk.toString();
    });
    child.stdin.on("error", () => {
      /* sudo can exit before reading stdin; its stderr explains why */
    });
    child.stdin.end(`${password}\n`);

    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        /* already gone */
      }
      done({ ok: false, error: "sudo did not answer in time." });
    }, timeoutMs);

    child.on("error", (err) => {
      clearTimeout(timer);
      done({ ok: false, error: err.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) return done({ ok: true });
      const line = stderr.trim().split("\n").filter(Boolean).pop();
      done({ ok: false, error: line || `sudo exited with code ${code}.` });
    });
  });
}

