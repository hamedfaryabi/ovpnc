#!/usr/bin/env node
/**
 * ovpnc GUI — a tiny localhost web server that exposes every CLI ability
 * (setup, list, ping, connect, logs, disconnect) as a browser UI.
 *
 * Root privileges (needed for the tun interface) are requested through
 * `pkexec` so a normal desktop password dialog appears instead of a
 * terminal sudo prompt. Set OVPNC_USE_SUDO=1 to fall back to plain sudo.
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
  logs: [],
};

function log(text) {
  state.logs.push({ t: Date.now(), text });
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
  };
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

function startOpenvpn(cfg, entry) {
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

  const launcher = process.env.OVPNC_USE_SUDO === "1" ? "sudo" : "pkexec";
  const args = [openvpnPath, "--config", configPath, "--auth-user-pass", authPath];

  // Traffic filter: in whitelist mode the default route must stay physical,
  // so ignore any pushed redirect-gateway; only rule traffic hits the tunnel.
  const filter = getFilterSettings(cfg);
  const filterActive = filter.mode !== "off" && filter.rules.length > 0;
  if (filterActive && filter.mode === "whitelist") {
    args.push("--pull-filter", "ignore", "redirect-gateway");
  }

  log(`Launching openvpn for ${entry.host}:${entry.port} (${entry.name}) via ${launcher} ...`);
  if (filterActive) log(`Traffic filter: ${filter.mode} (${filter.rules.length} rule(s)) — a second root dialog may appear.`);

  const child = spawn(launcher, args, { stdio: ["ignore", "pipe", "pipe"] });
  state.proc = child;
  state.pid = child.pid;

  if (filterActive) {
    const rulesPath = path.join(state.tmpDir, "rules.json");
    fs.writeFileSync(rulesPath, JSON.stringify({ mode: filter.mode, rules: filter.rules }), { mode: 0o600 });
    const helperChild = spawn(launcher, [process.execPath, HELPER_PATH, "run", "--mode", filter.mode, "--rules", rulesPath], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    state.helper = helperChild;
    for (const stream of [helperChild.stdout, helperChild.stderr]) {
      if (!stream) continue;
      const rl = readline.createInterface({ input: stream });
      rl.on("line", (line) => log(line));
    }
    helperChild.on("error", (err) => log(`✖ route helper failed: ${err.message} (connection continues without filtering)`));
  }

  const pipe = (stream) => {
    if (!stream) return;
    const rl = readline.createInterface({ input: stream });
    rl.on("line", (line) => {
      log(line);
      if (line.includes(CONNECTED_MARKER) && !state.connected) {
        state.connected = true;
        scheduleGoogleCheck(state.host, state.port);
      }
    });
  };
  pipe(child.stdout);
  pipe(child.stderr);

  child.on("error", (err) => {
    log(`✖ Failed to launch openvpn: ${err.message}`);
    cleanup();
  });

  child.on("exit", (code, signal) => {
    state.exitCode = code ?? null;
    log(`--- openvpn exited (code=${code ?? "?"}, signal=${signal ?? "-"}) ---`);
    cleanup();
  });

  return { ok: true };
}

function disconnect() {
  if (!state.running || !state.proc) return { ok: false, error: "not running" };
  const useSudo = process.env.OVPNC_USE_SUDO === "1";
  const launcher = useSudo ? "sudo" : "pkexec";
  // Kill openvpn AND the route helper in one root dialog.
  const shellCmd = `pkill -f "openvpn --config ${state.tmpDir}/client.ovpn"; pkill -f "route-helper.js"; true`;
  const args = useSudo
    ? ["/bin/sh", "-c", shellCmd]
    : ["--disable-internal-agent", "/bin/sh", "-c", shellCmd];
  log("Stopping openvpn (root privileges required — another password dialog may appear)...");
  const killer = spawn(launcher, args, { stdio: "ignore" });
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
      return send(200, {
        configured,
        config: cfg
          ? { profilesDir: cfg.profilesDir, username: cfg.username, hasPassword: Boolean(cfg.password) }
          : null,
        conn: connectionSummary(),
        filter: cfg ? getFilterSettings(cfg) : { mode: "off", rules: [] },
      });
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
      return send(200, startOpenvpn(cfg, body));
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
