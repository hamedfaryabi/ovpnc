#!/usr/bin/env node
/**
 * ovpnc GUI — a tiny localhost web server that exposes every CLI ability
 * (setup, list, ping, connect, logs, disconnect) as a browser UI.
 *
 * Root privileges (needed for the tun interface) are obtained in this order:
 *   1. a login password the user entered once — kept in this process and, if
 *      they ticked "remember", in the encrypted vault (`src/lib.js`)
 *   2. passwordless sudo, when `sudo -n -v` already succeeds
 *   3. `pkexec`, so a normal desktop password dialog appears
 * Set OVPNC_USE_SUDO=1 to force plain sudo (terminal-only fallback).
 */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  loadAppConfig,
  saveAppConfig,
  expandPath,
  loadProfiles,
  parseRemotes,
  buildConfigForServer,
  pingAll,
  secureTempDir,
  FILTER_MODES,
  normalizeRule,
  getFilterSettings,
  saveFilterSettings,
  checkGoogle,
  loadGoogleChecks,
  saveGoogleChecks,
  recordGoogleCheck,
  googleKey,
  getLastChoice,
  saveLastChoice,
  loadRootPassword,
  saveRootPassword,
  forgetRootPassword,
  verifyRootPassword,
  sudoRequiresPassword,
  describeActiveVpns,
} from "./lib.js";

const HELPER_PATH = fileURLToPath(new URL("./route-helper.js", import.meta.url));

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.OVPNC_PORT || 7877);
const LOG_LIMIT = 4000;
const CONNECTED_MARKER = "Initialization Sequence Completed";

const OPENVPN_CANDIDATES = [
  "/usr/sbin/openvpn",
  "/usr/bin/openvpn",
  "/usr/local/sbin/openvpn",
];

/** Static PWA assets: path -> [file relative to src/, content type]. */
const STATIC_ROUTES = {
  "/manifest.webmanifest": ["gui/manifest.webmanifest", "application/manifest+json"],
  "/sw.js": ["gui/sw.js", "text/javascript; charset=utf-8"],
  "/icon-192.png": ["../assets/icon-192.png", "image/png"],
  "/icon-512.png": ["../assets/icon-512.png", "image/png"],
  "/icon-maskable-512.png": ["../assets/icon-maskable-512.png", "image/png"],
};

function findOpenvpn() {
  for (const p of OPENVPN_CANDIDATES) {
    try {
      if (fs.statSync(p).isFile()) return p;
    } catch {
      /* keep looking */
    }
  }
  return null;
}

/* ------------------------------------------------------------------ *
 * Root elevation
 * ------------------------------------------------------------------ */

/** Password for this GUI session; null means "unknown". */
let sessionRootPassword = null;
let sessionRootLoaded = false;

/** Cached password: this session first, then the on-disk vault. */
function cachedRootPassword() {
  if (!sessionRootLoaded) {
    sessionRootLoaded = true;
    sessionRootPassword = loadRootPassword();
  }
  return sessionRootPassword;
}

/** Keep a verified password in memory and, when asked, in the vault. */
function rememberRootPassword(password, persist) {
  sessionRootPassword = password;
  sessionRootLoaded = true;
  if (persist) {
    try {
      saveRootPassword(password);
    } catch {
      /* the vault is a convenience — never block connecting on it */
    }
  }
}

/** Drop the password from memory and from disk. */
function forgetCachedRootPassword() {
  sessionRootPassword = null;
  sessionRootLoaded = true;
  forgetRootPassword();
}

/**
 * Spawn a root command in one of three modes:
 *   "password" — `sudo -S`; the login password is written to stdin
 *   "sudo"     — `sudo -n`; sudo already accepts us without a password
 *   "pkexec"   — the desktop polkit dialog (nothing stored on disk)
 * With OVPNC_USE_SUDO=1 the pkexec fallback becomes plain sudo instead.
 */
function rootSpawn(argv, { mode = "pkexec", password = null, stdout = "pipe", stderr = "pipe" } = {}) {
  let cmd = "pkexec";
  let args = argv;
  let stdin = "ignore";
  if (mode === "password") {
    cmd = "sudo";
    args = ["-S", "-p", "", ...argv];
    stdin = "pipe";
  } else if (mode === "sudo") {
    cmd = "sudo";
    args = ["-n", ...argv];
  } else if (process.env.OVPNC_USE_SUDO === "1") {
    cmd = "sudo"; // terminal fallback: sudo prompts on the inherited tty
  }
  const child = spawn(cmd, args, { stdio: [stdin, stdout, stderr] });
  if (mode === "password" && child.stdin) {
    child.stdin.on("error", () => {
      /* sudo exited before reading — its stderr explains why */
    });
    child.stdin.end(`${password}\n`);
  }
  return { child, cmd };
}

/** Human label for log lines (never contains the password itself). */
const ROOT_MODE_LABEL = {
  password: "sudo + your saved login password",
  sudo: "passwordless sudo",
  pkexec: "the system password dialog (pkexec)",
};

/**
 * Decide how to elevate for this connect. Resolves `{ mode, password }`, or
 * `{ error, needsRootPassword }` when the user has to supply a password.
 */
async function resolveRootAuth(body = {}) {
  if (body.method === "pkexec" || body.useSystemDialog === true) return { mode: "pkexec" };

  const password = cachedRootPassword();
  if (password) {
    const check = await verifyRootPassword(password);
    if (check.ok) return { mode: "password", password };
    forgetCachedRootPassword();
    return {
      error: `${check.error} The saved root password was cleared — enter it again.`,
      needsRootPassword: true,
      reauth: true,
    };
  }

  if (!(await sudoRequiresPassword())) return { mode: "sudo" };

  return {
    error: "Root password needed to start the tunnel.",
    needsRootPassword: true,
  };
}

/** Mutable state of the currently managed openvpn process. */
const state = {
  proc: null,
  pid: null,
  running: false,
  connected: false,
  host: null,
  port: null,
  profile: null,
  startedAt: null,
  exitCode: null,
  tmpDir: null,
  helper: null,
  google: null, // verdict for the current connection (see checkGoogle)
  googleTimer: null,
  googleChecking: false,
  // Why the last attempt ended without a tunnel (shown in the UI), null when clean.
  lastError: null,
  // Advisory shown in the UI: another VPN already owns the default route.
  warning: null,
  cancelling: false,
  logs: [],
};

function log(text, src = "app") {
  state.logs.push({ t: Date.now(), text, src });
  if (state.logs.length > LOG_LIMIT) {
    state.logs.splice(0, state.logs.length - LOG_LIMIT);
  }
}

function connectionSummary() {
  return {
    running: state.running,
    connected: state.connected,
    pid: state.pid,
    host: state.host,
    port: state.port,
    profile: state.profile,
    startedAt: state.startedAt,
    exitCode: state.exitCode,
    google: state.google,
    googleChecking: state.googleChecking,
    lastError: state.lastError,
    warning: state.warning,
  };
}

/** Human explanation for an openvpn/sudo exit we did not expect. */
function describeExit(code, signal) {
  if (signal) return `openvpn was stopped by a signal (${signal})`;
  if (code === 126) return "Permission denied — the password dialog was dismissed or authorisation failed";
  if (code === 127) return "Command not found — is openvpn installed?";
  return `openvpn exited with code ${code}`;
}

function cleanup() {
  if (state.googleTimer) {
    clearTimeout(state.googleTimer);
    state.googleTimer = null;
  }
  if (state.tmpDir) {
    try {
      fs.rmSync(state.tmpDir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
  state.proc = null;
  state.pid = null;
  state.helper = null;
  state.running = false;
  state.connected = false;
  state.tmpDir = null;
  state.google = null;
  state.googleChecking = false;
}

/** Run the Google probes through the live tunnel and remember the verdict. */
async function runGoogleCheck() {
  if (state.googleChecking) return { ok: false, error: "A Google check is already running." };
  if (!state.connected || !state.host) {
    return { ok: false, error: "Not connected — the Google check runs through the tunnel." };
  }
  const host = state.host;
  const port = state.port;
  state.googleChecking = true;
  log(`Checking Google through ${host}:${port} …`);
  try {
    const result = await checkGoogle();
    // Ignore the result if the connection changed while probing.
    if (state.host !== host || state.port !== port) return { ok: false, error: "Connection changed during the check." };
    state.google = result;
    recordGoogleCheck(host, port, result);
    log(`Google: ${result.detail}`);
    for (const line of result.reasons) log(`  · ${line}`);
    return { ok: true, result };
  } catch (err) {
    log(`✖ Google check failed: ${err.message}`);
    return { ok: false, error: err.message };
  } finally {
    state.googleChecking = false;
  }
}

/** Give the tunnel a moment to settle, then check Google once per connection. */
function scheduleGoogleCheck(host, port) {
  if (state.googleTimer) clearTimeout(state.googleTimer);
  state.googleTimer = setTimeout(() => {
    state.googleTimer = null;
    if (state.connected && state.host === host && state.port === port) runGoogleCheck();
  }, 2500);
}

function startOpenvpn(cfg, entry, auth = { mode: "pkexec" }) {
  if (state.running) throw new Error("A connection is already active — disconnect first.");
  const openvpnPath = findOpenvpn();
  if (!openvpnPath) {
    throw new Error("openvpn binary not found. Install it: sudo dnf install openvpn");
  }

  const text = fs.readFileSync(entry.file, "utf8");
  const finalConfig = buildConfigForServer(text, entry.host, entry.port, path.dirname(entry.file));

  state.tmpDir = secureTempDir();
  const configPath = path.join(state.tmpDir, "client.ovpn");
  const authPath = path.join(state.tmpDir, "auth.txt");
  fs.writeFileSync(configPath, finalConfig, { mode: 0o600 });
  fs.writeFileSync(authPath, `${cfg.username}\n${cfg.password}\n`, { mode: 0o600 });

  state.running = true;
  state.connected = false;
  state.exitCode = null;
  state.host = entry.host;
  state.port = entry.port;
  state.profile = entry.name;
  state.startedAt = Date.now();
  state.google = null;
  state.lastError = null;
  state.cancelling = false;

  // Warn loudly when another VPN already owns the default route: this tunnel
  // would then run *inside* it (slow, stacked MTUs, broken video).
  state.warning = describeActiveVpns();
  if (state.warning) log(`⚠ ${state.warning}`);

  const args = [openvpnPath, "--config", configPath, "--auth-user-pass", authPath];

  // Traffic filter: in whitelist mode the default route must stay physical,
  // so ignore any pushed redirect-gateway; only rule traffic hits the tunnel.
  const filter = getFilterSettings(cfg);
  const filterActive = filter.mode !== "off" && filter.rules.length > 0;
  if (filterActive && filter.mode === "whitelist") {
    args.push("--pull-filter", "ignore", "redirect-gateway");
  }

  log(`Launching openvpn for ${entry.host}:${entry.port} (${entry.name}) via ${ROOT_MODE_LABEL[auth.mode] || auth.mode} ...`);
  if (filterActive) log(`Traffic filter: ${filter.mode} (${filter.rules.length} rule(s)) — the helper elevates the same way.`);

  const { child } = rootSpawn(args, { mode: auth.mode, password: auth.password });
  state.proc = child;
  state.pid = child.pid;

  // Remember the choice so a restart can offer it again (GUI + CLI).
  saveLastChoice({ host: entry.host, port: entry.port, file: entry.file, name: entry.name });

  if (filterActive) {
    const rulesPath = path.join(state.tmpDir, "rules.json");
    fs.writeFileSync(rulesPath, JSON.stringify({ mode: filter.mode, rules: filter.rules }), { mode: 0o600 });
    const { child: helperChild } = rootSpawn(
      [process.execPath, HELPER_PATH, "run", "--mode", filter.mode, "--rules", rulesPath],
      { mode: auth.mode, password: auth.password }
    );
    state.helper = helperChild;
    for (const stream of [helperChild.stdout, helperChild.stderr]) {
      if (!stream) continue;
      const rl = readline.createInterface({ input: stream });
      rl.on("line", (line) => log(line, "child"));
    }
    helperChild.on("error", (err) => log(`✖ route helper failed: ${err.message} (connection continues without filtering)`));
  }

  const pipe = (stream) => {
    if (!stream) return;
    const rl = readline.createInterface({ input: stream });
    rl.on("line", (line) => {
      log(line, "child");
      if (line.includes(CONNECTED_MARKER) && !state.connected) {
        state.connected = true;
        scheduleGoogleCheck(state.host, state.port);
      }
    });
  };
  pipe(child.stdout);
  pipe(child.stderr);

  child.on("error", (err) => {
    state.lastError = `Could not start openvpn: ${err.message}`;
    log(`✖ ${state.lastError}`);
    cleanup();
  });

  child.on("exit", (code, signal) => {
    state.exitCode = code ?? null;
    const failed = !state.connected && !state.cancelling && (code !== 0 || Boolean(signal));
    // Quote only this attempt's openvpn/sudo output: it usually carries the reason.
    const tail = failed
      ? [
          ...new Set(
            state.logs
              .filter((l) => l.src === "child" && l.t >= (state.startedAt || 0))
              .map((l) => l.text)
              .filter(Boolean)
          ),
        ]
          .slice(-3)
          .join(" · ")
      : "";
    log(`--- openvpn exited (code=${code ?? "?"}, signal=${signal ?? "-"}) ---`);
    if (failed) {
      state.lastError = `${describeExit(code, signal)}${tail ? ` — ${tail}` : ""}`;
      log(`✖ ${state.lastError}`);
    }
    cleanup();
  });

  return { ok: true, mode: auth.mode };
}

/** Stop openvpn + the route helper through whichever elevation is available. */
function disconnect() {
  if (!state.running || !state.proc) return { ok: false, error: "not running" };
  // Kill openvpn AND the route helper with a single elevation.
  const shellCmd = `pkill -f "openvpn --config ${state.tmpDir}/client.ovpn"; pkill -f "route-helper.js"; true`;

  const password = cachedRootPassword();
  const mode = password ? "password" : "pkexec";
  state.cancelling = true; // a user-initiated stop must not look like a failure
  const argv =
    mode === "pkexec" && process.env.OVPNC_USE_SUDO !== "1"
      ? ["--disable-internal-agent", "/bin/sh", "-c", shellCmd]
      : ["/bin/sh", "-c", shellCmd];

  log(`Stopping openvpn via ${ROOT_MODE_LABEL[mode]} ...`);
  const { child: killer } = rootSpawn(argv, { mode, password, stdout: "ignore", stderr: "ignore" });
  killer.on("error", (err) => log(`✖ Failed to stop openvpn: ${err.message}`));
  return { ok: true };
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw ? JSON.parse(raw) : {};
}

function requireConfig() {
  const cfg = loadAppConfig();
  if (!cfg || !cfg.profilesDir || !cfg.username || !cfg.password) {
    const err = new Error("Not set up yet. Fill in the Setup section first.");
    err.status = 400;
    throw err;
  }
  return cfg;
}

/** Collect every {file, name, host, port} from all .ovpn files (same as CLI). */
function collectEntries(cfg) {
  const dir = expandPath(cfg.profilesDir);
  if (!fs.existsSync(dir)) {
    const err = new Error(`Profiles folder not found: ${dir}`);
    err.status = 400;
    throw err;
  }
  const { profiles, skipped } = loadProfiles(dir);
  const entries = [];
  for (const p of profiles) {
    for (const r of p.remotes) {
      entries.push({ file: p.file, name: p.name, host: r.host, port: r.port });
    }
  }
  return { dir, entries, skipped, profilesCount: profiles.length };
}

const server = http.createServer(async (req, res) => {
  const send = (code, obj) => {
    res.writeHead(code, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(obj));
  };
  try {
    const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    const p = url.pathname;

    if (req.method === "GET" && (p === "/" || p === "/index.html")) {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      return res.end(fs.readFileSync(path.join(__dirname, "gui", "index.html")));
    }
    if (req.method === "GET" && (p === "/icon.svg" || p === "/favicon.svg")) {
      res.writeHead(200, { "Content-Type": "image/svg+xml" });
      return res.end(fs.readFileSync(path.join(__dirname, "..", "assets", "icon.svg")));
    }
    if (req.method === "GET" && STATIC_ROUTES[p]) {
      const [rel, type] = STATIC_ROUTES[p];
      res.writeHead(200, { "Content-Type": type });
      return res.end(fs.readFileSync(path.join(__dirname, rel)));
    }

    if (req.method === "GET" && p === "/api/state") {
      const cfg = loadAppConfig();
      const configured = Boolean(cfg && cfg.profilesDir && cfg.username && cfg.password);
      // `cachedRootPassword()` decrypts the vault once and is memoized after.
      const hasRootPasswordSaved = Boolean(cachedRootPassword());
      // Live check: is another VPN already carrying the traffic? (cheap, once per load)
      state.warning = describeActiveVpns();
      return send(200, {
        configured,
        config: cfg
          ? { profilesDir: cfg.profilesDir, username: cfg.username, hasPassword: Boolean(cfg.password) }
          : null,
        conn: connectionSummary(),
        filter: cfg ? getFilterSettings(cfg) : { mode: "off", rules: [] },
        lastChoice: getLastChoice(cfg),
        auth: { hasSavedRootPassword: hasRootPasswordSaved },
      });
    }

    /* --- root password: verified once, then reused for connect/disconnect --- */
    if (req.method === "GET" && p === "/api/root") {
      return send(200, { hasSavedRootPassword: Boolean(cachedRootPassword()) });
    }

    if (req.method === "POST" && p === "/api/root") {
      const body = await readBody(req);
      const check = await verifyRootPassword(typeof body.password === "string" ? body.password : "");
      if (!check.ok) return send(401, { error: check.error || "Root password rejected." });
      const remember = body.remember !== false;
      rememberRootPassword(body.password, remember);
      // Never log the password itself — only how long it will be kept.
      log(remember ? "Root password verified and saved for next time." : "Root password verified for this session only.");
      return send(200, { ok: true, remembered: remember });
    }

    if (req.method === "POST" && p === "/api/root/forget") {
      forgetCachedRootPassword();
      log("Forgotten the saved root password.");
      return send(200, { ok: true });
    }

    if (req.method === "GET" && p === "/api/filter") {
      const cfg = loadAppConfig();
      return send(200, cfg ? getFilterSettings(cfg) : { mode: "off", rules: [] });
    }

    if (req.method === "POST" && p === "/api/filter") {
      const body = await readBody(req);
      if (!FILTER_MODES.includes(body.mode)) {
        return send(400, { error: `mode must be one of: ${FILTER_MODES.join(", ")}` });
      }
      const seen = new Set();
      const rules = [];
      for (const raw of Array.isArray(body.rules) ? body.rules : []) {
        const norm = normalizeRule(raw);
        if (!norm) return send(400, { error: `Invalid rule: "${raw}"` });
        if (!seen.has(norm.raw)) {
          seen.add(norm.raw);
          rules.push(norm.raw);
        }
      }
      saveFilterSettings({ mode: body.mode, rules });
      log(`Filter settings saved: mode=${body.mode}, ${rules.length} rule(s).`);
      return send(200, { ok: true, filter: { mode: body.mode, rules } });
    }

    if (req.method === "POST" && p === "/api/config") {
      const body = await readBody(req);
      if (!body.profilesDir || !body.username) {
        return send(400, { error: "Profiles folder and username are required." });
      }
      const profilesDir = expandPath(body.profilesDir);
      if (!fs.existsSync(profilesDir)) {
        fs.mkdirSync(profilesDir, { recursive: true });
        log(`Created profiles folder: ${profilesDir}`);
      }
      const existing = loadAppConfig() || {};
      saveAppConfig({
        profilesDir,
        username: body.username,
        password: body.password || existing.password, // empty password field = keep old
      });
      log(`Settings saved (${profilesDir}).`);
      return send(200, { ok: true });
    }

    if (req.method === "GET" && p === "/api/profiles") {
      const cfg = requireConfig();
      const { dir, entries, skipped, profilesCount } = collectEntries(cfg);
      return send(200, { profilesDir: dir, profilesCount, entries, skipped });
    }

    if (req.method === "POST" && p === "/api/ping") {
      const cfg = requireConfig();
      const { entries } = collectEntries(cfg);
      const uniq = new Map(entries.map((e) => [`${e.host}:${e.port}`, { host: e.host, port: e.port }]));
      const results = await pingAll([...uniq.values()]);
      return send(200, { results });
    }

    if (req.method === "GET" && p === "/api/google") {
      const cfg = loadAppConfig();
      return send(200, {
        checks: loadGoogleChecks(),
        current: state.google,
        currentKey: state.host ? googleKey(state.host, state.port) : null,
        filter: cfg ? getFilterSettings(cfg) : { mode: "off", rules: [] },
      });
    }

    if (req.method === "POST" && p === "/api/google/check") {
      const result = await runGoogleCheck();
      if (!result.ok) return send(409, { error: result.error });
      return send(200, { result: result.result });
    }

    if (req.method === "POST" && p === "/api/google/clear") {
      saveGoogleChecks({});
      state.google = null; // the live verdict is a memory too — drop it
      log("Forgotten all remembered Google checks.");
      return send(200, { ok: true });
    }

    if (req.method === "POST" && p === "/api/connect") {
      const cfg = requireConfig();
      const body = await readBody(req);
      if (state.running) return send(409, { error: "A connection is already active — disconnect first." });
      // Validate the entry against the parsed profile (no arbitrary config injection).
      const text = fs.readFileSync(body.file, "utf8");
      const remotes = parseRemotes(text);
      if (!remotes.some((r) => r.host === body.host && r.port === Number(body.port))) {
        return send(400, { error: `${body.host}:${body.port} is not a remote of ${path.basename(body.file)}` });
      }

      // Elevation: saved password → passwordless sudo → pkexec dialog.
      const auth = await resolveRootAuth(body);
      if (auth.error) {
        return send(401, {
          error: auth.error,
          needsRootPassword: Boolean(auth.needsRootPassword),
          reauth: Boolean(auth.reauth),
        });
      }

      const entry = {
        file: body.file,
        name: body.name || path.basename(body.file),
        host: body.host,
        port: Number(body.port),
      };
      return send(200, startOpenvpn(cfg, entry, auth));
    }

    if (req.method === "POST" && p === "/api/disconnect") {
      return send(200, disconnect());
    }

    if (req.method === "GET" && p === "/api/logs") {
      const since = Number(url.searchParams.get("since") || 0);
      return send(200, {
        conn: connectionSummary(),
        logs: state.logs.slice(since),
        next: state.logs.length,
      });
    }

    if (req.method === "POST" && p === "/api/logs/clear") {
      state.logs = [];
      return send(200, { ok: true });
    }

    return send(404, { error: `Unknown route: ${req.method} ${p}` });
  } catch (err) {
    return send(err.status || 500, { error: err.message || String(err) });
  }
});

server.listen(PORT, "127.0.0.1", () => {
  const url = `http://127.0.0.1:${PORT}`;
  console.log(`ovpnc GUI → ${url}  (Ctrl-C to stop)`);
  if (!process.env.OVPNC_NO_BROWSER) {
    const open = spawn("xdg-open", [url], { stdio: "ignore", detached: true });
    open.on("error", () => console.log(`Open ${url} in your browser.`));
    open.unref();
  }
});

server.on("error", (err) => {
  if (err.code === "EADDRINUSE") {
    const url = `http://127.0.0.1:${PORT}`;
    console.log(`GUI is already running at ${url} — opening it instead.`);
    spawn("xdg-open", [url], { stdio: "ignore", detached: true }).unref();
    process.exit(0);
  }
  throw err;
});
