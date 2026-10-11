import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import net from "node:net";

export const CONFIG_DIR = path.join(os.homedir(), ".config", "ovpnc");
export const APP_CONFIG_FILE = path.join(CONFIG_DIR, "config.json");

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
