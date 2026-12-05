#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import prompts from "prompts";

import {
  loadAppConfig,
  saveAppConfig,
  expandPath,
  loadProfiles,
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
  GOOGLE_CACHE_TTL_MS,
  getLastChoice,
  saveLastChoice,
  loadRootPassword,
  saveRootPassword,
  forgetRootPassword,
  verifyRootPassword,
  sudoRequiresPassword,
  ROOT_VAULT_FILE,
  describeActiveVpns,
  listActiveVpns,
  activeNmConnections,
} from "./lib.js";
import { fileURLToPath } from "node:url";

const HELPER_PATH = fileURLToPath(new URL("./route-helper.js", import.meta.url));

function fail(msg) {
  console.error(`\x1b[31m✖ ${msg}\x1b[0m`);
  process.exit(1);
}

function fmtMs(r) {
  return r.ok ? `${r.ms} ms` : `timeout/${r.error}`;
}

async function requireAppConfig() {
  const cfg = loadAppConfig();
  if (!cfg || !cfg.profilesDir || !cfg.username || !cfg.password) {
    fail("Not set up yet. Run `ovpnc setup` first.");
  }
  return cfg;
}

/** Collect every {file, name, host, port} entry from all .ovpn files in the profiles dir. */
async function collectEntries(cfg) {
  if (!fs.existsSync(cfg.profilesDir)) {
    fail(`Profiles folder not found: ${cfg.profilesDir}\n  Fix it with: ovpnc setup`);
  }
  const { profiles, skipped } = loadProfiles(cfg.profilesDir);
  if (skipped.length > 0) {
    for (const s of skipped) {
      console.log(`\x1b[33m⚠ Skipping ${path.basename(s.file)}: ${s.reason}\x1b[0m`);
    }
  }
  if (profiles.length === 0) {
    fail(`No usable .ovpn files found in ${cfg.profilesDir}\n  Drop your .ovpn files in that folder (or fix the folder with \`ovpnc setup\`).`);
  }
  const entries = [];
  for (const p of profiles) {
    for (const r of p.remotes) {
      entries.push({ file: p.file, name: p.name, host: r.host, port: r.port });
    }
  }
  return entries;
}

async function cmdSetup() {
  const existing = loadAppConfig() || {};
  const answers = await prompts([
    {
      type: "text",
      name: "profilesDir",
      message: "Folder containing your .ovpn files",
      initial: existing.profilesDir || "~/ovpn",
      hint: "scanned recursively; you can use ~",
    },
    {
      type: "text",
      name: "username",
      message: "VPN username",
      initial: existing.username || "",
    },
    {
      type: "password",
      name: "password",
      message: "VPN password (will be saved so you are not asked again)",
    },
  ]);

  if (!answers.profilesDir || !answers.username || !answers.password) {
    fail("Setup cancelled.");
  }

  const profilesDir = expandPath(answers.profilesDir);
  if (!fs.existsSync(profilesDir)) {
    fs.mkdirSync(profilesDir, { recursive: true });
    console.log(`\x1b[33m⚠ Created folder ${profilesDir} — drop your .ovpn files there.\x1b[0m`);
  }

  saveAppConfig({ profilesDir, username: answers.username, password: answers.password });
  console.log(`\x1b[32m✔ Saved to ~/.config/ovpnc/config.json\x1b[0m`);
  console.log(`Profiles folder: ${profilesDir}`);
  console.log("Username and password are stored with 600 permissions (only you can read them).");
}

async function cmdList() {
  const cfg = await requireAppConfig();
  const entries = await collectEntries(cfg);

  console.log(`Found ${entries.length} server(s) across ${new Set(entries.map((e) => e.file)).size} file(s):\n`);
  const byFile = new Map();
  for (const e of entries) {
    if (!byFile.has(e.file)) byFile.set(e.file, []);
    byFile.get(e.file).push(e);
  }
  for (const [file, list] of byFile) {
    console.log(`  ${path.basename(file)}`);
    list.forEach((e, i) => console.log(`    ${i + 1}. ${e.host}:${e.port}`));
  }
}

async function cmdPing() {
  const cfg = await requireAppConfig();
  const entries = await collectEntries(cfg);

  // Ping each unique host:port once even if it appears in multiple files.
  const uniq = new Map(entries.map((e) => [`${e.host}:${e.port}`, { host: e.host, port: e.port }]));

  console.log(`Testing ${uniq.size} server(s)...`);
  const results = await pingAll([...uniq.values()]);
  results.forEach((r) => {
    const status = r.ok ? "\x1b[32mOK\x1b[0m" : "\x1b[31mFAIL\x1b[0m";
    console.log(`  ${status}  ${r.host}:${r.port}  ${fmtMs(r)}`);
  });
}

/**
 * Normalized traffic-filter state for a connect: `{ mode, rules, active }`.
 * `active` is only true when a mode is set AND there is at least one rule,
 * mirroring the GUI so both frontends behave identically.
 */
function filterForConnect(cfg) {
  const filter = getFilterSettings(cfg);
  return { ...filter, active: filter.mode !== "off" && filter.rules.length > 0 };
}

/**
 * Start the root route helper (split tunneling) next to openvpn. It is a
 * second privileged process, so it gets the same password/prompt treatment:
 * the saved root password is piped to `sudo -S`, otherwise sudo asks.
 */
function startRouteHelper(filter, tmpDir) {
  const rulesPath = path.join(tmpDir, "rules.json");
  fs.writeFileSync(rulesPath, JSON.stringify({ mode: filter.mode, rules: filter.rules }), { mode: 0o600 });

  const helperArgs = [process.execPath, HELPER_PATH, "run", "--mode", filter.mode, "--rules", rulesPath];
  const rootPassword = loadRootPassword();
  const child = rootPassword
    ? spawn("sudo", ["-S", "-p", "", ...helperArgs], { stdio: ["pipe", "inherit", "inherit"] })
    : spawn("sudo", helperArgs, { stdio: "inherit" });

  if (rootPassword && child.stdin) {
    child.stdin.on("error", () => {
      /* sudo exited before reading — its output says why */
    });
    child.stdin.end(`${rootPassword}\n`);
  }
  child.on("error", (err) => {
    console.error(`\x1b[33m⚠ route helper failed: ${err.message} (connection continues without filtering)\x1b[0m`);
  });
  return child;
}

async function cmdConnect(args) {
  const cfg = await requireAppConfig();
  const noPing = args.includes("--no-ping");
  const useLast = args.includes("--last");
  const serverArgIdx = args.indexOf("--server");
  const forcedHost = serverArgIdx !== -1 ? args[serverArgIdx + 1] : null;
  const last = getLastChoice(cfg);

  const all = await collectEntries(cfg);

  let entries = all;
  if (forcedHost) {
    entries = all.filter((e) => e.host === forcedHost);
    if (entries.length === 0) fail(`--server ${forcedHost} not found in any .ovpn file in ${cfg.profilesDir}.`);
  }

  // --last: reconnect to the remembered server without showing the menu.
  if (useLast && !forcedHost) {
    if (!last) fail("No remembered server yet — connect once first.");
    const match = entries.find((e) => e.host === last.host && e.port === last.port);
    if (!match) fail(`${last.host}:${last.port} (last used) is no longer in ${cfg.profilesDir}.`);
    entries = [match];
  }

  let chosen;

  if (entries.length === 1) {
    chosen = entries[0];
    console.log(`Only one candidate: ${chosen.host}:${chosen.port} (from ${chosen.name})`);
  } else {
    let ordered = entries;
    const latencyByHost = new Map();

    if (!noPing) {
      // Ping each unique host:port once even if it appears in multiple files.
      const uniq = new Map(entries.map((e) => [`${e.host}:${e.port}`, { host: e.host, port: e.port }]));
      console.log(`Testing latency to ${uniq.size} server(s)...`);
      const results = await pingAll([...uniq.values()]);
      results.forEach((r) => latencyByHost.set(`${r.host}:${r.port}`, r));
      // Sort entries by latency (reachable first, fastest first), keeping file info.
      ordered = [...entries].sort((a, b) => {
        const ra = latencyByHost.get(`${a.host}:${a.port}`);
        const rb = latencyByHost.get(`${b.host}:${b.port}`);
        if (ra?.ok && rb?.ok) return ra.ms - rb.ms;
        if (ra?.ok) return -1;
        if (rb?.ok) return 1;
        return 0;
      });
    }

    // Pressing Enter reconnects to where you left off: last choice first.
    if (last) {
      const i = ordered.findIndex((e) => e.host === last.host && e.port === last.port);
      if (i > 0) ordered = [ordered[i], ...ordered.slice(0, i), ...ordered.slice(i + 1)];
    }

    const choice = await prompts({
      type: "select",
      name: "server",
      message: "Choose a server to connect to",
      choices: ordered.map((e) => {
        const key = `${e.host}:${e.port}`;
        const lat = latencyByHost.get(key);
        const latStr = lat ? `  (${fmtMs(lat)})` : "";
        const mark = last && e.host === last.host && e.port === last.port ? "  · last used" : "";
        return { title: `${key}${latStr}  — ${e.name}${mark}`, value: e };
      }),
    });

    if (!choice.server) fail("No server selected.");
    chosen = choice.server;
  }

  const finalConfig = buildConfigForServer(
    fs.readFileSync(chosen.file, "utf8"),
    chosen.host,
    chosen.port,
    path.dirname(chosen.file)
  );

  const tmpDir = secureTempDir();
  const configPath = path.join(tmpDir, "client.ovpn");
  const authPath = path.join(tmpDir, "auth.txt");

  fs.writeFileSync(configPath, finalConfig, { mode: 0o600 });
  fs.writeFileSync(authPath, `${cfg.username}\n${cfg.password}\n`, { mode: 0o600 });

  const cleanup = () => {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  };

  const openvpnArgs = ["openvpn", "--config", configPath, "--auth-user-pass", authPath];
  // In whitelist mode the default route must stay physical (only rule
  // traffic is routed into the tunnel), so ignore pushed redirect-gateway.
  const filter = filterForConnect(cfg);
  if (filter.mode === "whitelist" && filter.active) {
    openvpnArgs.push("--pull-filter", "ignore", "redirect-gateway");
  }

  // A second VPN layered under this one is the usual cause of "slow".
  const vpnWarning = describeActiveVpns();
  if (vpnWarning) console.log(`\x1b[33m⚠ ${vpnWarning}\x1b[0m\n`);

  // Remember the pick so both frontends can offer it again after a restart.
  saveLastChoice(chosen);

  const rootPassword = loadRootPassword();
  console.log(`\nConnecting to ${chosen.host}:${chosen.port} using ${chosen.name} ...`);
  if (rootPassword) {
    console.log("Using the saved root password — no sudo prompt this time.\n");
  } else {
    console.log("(You'll likely be asked for your sudo password next — that's separate from the VPN password.)");
    console.log("Tip: `ovpnc root set` stores it once so you are not asked again.\n");
  }

  // With a saved password, feed it to `sudo -S` on stdin; otherwise let the
  // terminal prompt for it the traditional way.
  const child = rootPassword
    ? spawn("sudo", ["-S", "-p", "", ...openvpnArgs], { stdio: ["pipe", "inherit", "inherit"] })
    : spawn("sudo", openvpnArgs, { stdio: "inherit" });
  if (rootPassword && child.stdin) {
    child.stdin.on("error", () => {
      /* sudo exited before reading — its output says why */
    });
    child.stdin.end(`${rootPassword}\n`);
  }

  if (filter.active) startRouteHelper(filter, tmpDir);

  const forwardSignal = (sig) => () => child.kill(sig);
  process.on("SIGINT", forwardSignal("SIGINT"));
  process.on("SIGTERM", forwardSignal("SIGTERM"));

  child.on("exit", (code) => {
    cleanup();
    process.exit(code ?? 0);
  });

  child.on("error", (err) => {
    cleanup();
    fail(`Failed to launch openvpn: ${err.message}`);
  });
}

function fmtAgo(ts) {
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}

const VERDICT_TEXT = {
  pass: "\x1b[32mPASS\x1b[0m  — Google treats this exit as non-Iranian",
  geo: "\x1b[33mGEO\x1b[0m   — Google sees an Iranian exit IP",
  fail: "\x1b[31mFAIL\x1b[0m  — Google is unreachable or refuses this region",
};

/**
 * `ovpnc google` — probe Google through the *live* tunnel (run it in a second
 * terminal while `ovpnc connect` runs). Google judges by exit IP, so there is
 * no way to know this without a connection. `--server host:port` remembers
 * the verdict so the GUI can show a badge for that profile.
 */
async function cmdGoogle(args) {
  if (args.includes("--list")) {
    const checks = loadGoogleChecks();
    const keys = Object.keys(checks);
    if (keys.length === 0) {
      console.log("No remembered Google checks yet — connect, then run `ovpnc google --server host:port`.");
      return;
    }
    console.log("Remembered Google checks (from ~/.config/ovpnc/google-checks.json):\n");
    for (const key of keys.sort()) {
      const c = checks[key];
      const stale = Date.now() - (c.checkedAt || 0) > GOOGLE_CACHE_TTL_MS ? " \x1b[33m(stale)\x1b[0m" : "";
      console.log(`  ${key.padEnd(30)} ${(c.verdict || "?").toUpperCase().padEnd(5)} ${c.detail || ""}  [${fmtAgo(c.checkedAt)}]${stale}`);
    }
    return;
  }

  if (args.includes("--clear")) {
    saveGoogleChecks({});
    console.log("\x1b[32m✔ Forgot all remembered Google checks\x1b[0m");
    return;
  }

  const serverIdx = args.indexOf("--server");
  const serverArg = serverIdx !== -1 ? args[serverIdx + 1] : null;

  console.log("Probing Google through the current connection (needs an active VPN)…");
  const result = await checkGoogle();
  console.log(`\n  ${VERDICT_TEXT[result.verdict] || result.verdict}`);
  console.log(`  ${result.detail}\n`);
  result.reasons.forEach((r) => console.log(`  · ${r}`));
  console.log("");

  if (serverArg) {
    const i = serverArg.lastIndexOf(":");
    const host = i > 0 ? serverArg.slice(0, i) : serverArg;
    const port = i > 0 ? Number(serverArg.slice(i + 1)) : 443;
    if (!host || !Number.isFinite(port)) fail(`Invalid --server "${serverArg}" (expected host:port)`);
    recordGoogleCheck(host, port, result);
    console.log(`\x1b[32m✔ Remembered for ${googleKey(host, port)} — the GUI will badge it\x1b[0m`);
  } else {
    console.log("Tip: add --server <host:port> to remember this result for the GUI badge.");
  }
}

/**
 * `ovpnc root` — manage the root password used for `sudo`.
 *
 * `set` verifies the password against sudo (`-k -v`) before storing it, so an
 * unusable password never ends up in the vault. It is encrypted with a key
 * bound to this machine and saved with mode 0600.
 */
async function cmdRoot(args) {
  const [sub] = args;

  if (!sub || sub === "status") {
    const saved = loadRootPassword();
    const needsPassword = await sudoRequiresPassword();
    console.log(`Saved root password: ${saved ? "yes — used automatically" : "no"}`);
    if (saved) console.log(`  vault: ${ROOT_VAULT_FILE} (0600, encrypted for this machine)`);
    console.log(`sudo can run without a password right now: ${needsPassword ? "no" : "yes"}`);
    console.log("\n  ovpnc root set      Verify and save your login password (asks once)")
    console.log("  ovpnc root forget   Delete the saved password");
    console.log("  ovpnc root status   Show this summary");
    return;
  }

  if (sub === "set") {
    const { password } = await prompts({
      type: "password",
      name: "password",
      message: "Computer login password (for sudo; saved 0600, encrypted for this machine)",
    });
    if (!password) fail("Cancelled — nothing saved.");
    console.log("Checking the password with sudo…");
    const check = await verifyRootPassword(password);
    if (!check.ok) fail(`sudo rejected that password: ${check.error}`);
    saveRootPassword(password);
    console.log("\x1b[32m✔ Root password verified and saved — connect won't ask again.\x1b[0m");
    console.log("Forget it any time with `ovpnc root forget`.");
    return;
  }

  if (sub === "forget") {
    forgetRootPassword();
    console.log("\x1b[32m✔ Forgot the saved root password.\x1b[0m");
    return;
  }

  fail(`Unknown root command "${sub}". Use: status, set, forget`);
}

/**
 * `ovpnc doctor` — one-shot, read-only report for "my VPN is slow".
 * Never runs sudo, openvpn or changes any state.
 */
async function cmdDoctor() {
  const cfg = loadAppConfig();
  const say = (k, v) => console.log(`  ${k.padEnd(13)} ${v}`);
  const warn = (s) => `\x1b[33m${s}\x1b[0m`;
  const bad = (s) => `\x1b[31m${s}\x1b[0m`;

  console.log("ovpnc doctor — read-only, nothing is changed\n");

  const openvpn = ["/usr/sbin/openvpn", "/usr/bin/openvpn", "/usr/local/sbin/openvpn"].find((p) => {
    try {
      return fs.statSync(p).isFile();
    } catch {
      return false;
    }
  });
  let version = "";
  if (openvpn) {
    try {
      version = execFileSync(openvpn, ["--version"], { encoding: "utf8", timeout: 3000 })
        .split("\n")[0]
        .match(/OpenVPN (\S+)/)?.[1] || "?";
    } catch {
      version = "?";
    }
  }
  say("openvpn", openvpn ? `${openvpn} (${version})` : bad("not found — install openvpn"));
  say("runtime", process.version);

  if (!cfg) {
    say("config", bad("missing — run `ovpnc setup`"));
  } else {
    say("profiles", cfg.profilesDir);
    say("account", cfg.username);
    const filter = getFilterSettings(cfg);
    say(
      "filter",
      filter.mode === "off"
        ? "off (no DNS/routing changes)"
        : warn(`${filter.mode}, ${filter.rules.length} rule(s) — DNS is redirected to 127.0.0.1:53 while connected`)
    );
    say("root pw", loadRootPassword() ? "saved" : "not saved");
    const last = getLastChoice(cfg);
    say("last server", last ? `${last.host}:${last.port}` : "—");
    try {
      const entries = await collectEntries(cfg);
      say("servers", `${entries.length} in ${new Set(entries.map((e) => e.file)).size} profile(s)`);
    } catch (err) {
      say("servers", warn(err.message));
    }
  }

  // --- network ---------------------------------------------------------
  let routes = "";
  try {
    routes = execFileSync("ip", ["route", "show", "default"], { encoding: "utf8", timeout: 2000 });
  } catch {
    /* ip missing */
  }
  const defaultRoutes = routes.trim()
    ? routes.trim().split("\n").map((l) => l.replace(/\s+/g, " ").trim())
    : ["(none)"];
  say("default", defaultRoutes[0]);
  for (const extra of defaultRoutes.slice(1)) say("", extra);

  const vpns = listActiveVpns();
  say("other VPNs", vpns.length ? warn(describeActiveVpns(vpns)) : "none");
  const nmVpns = activeNmConnections().filter((c) => c.type === "vpn").map((c) => c.name);
  if (nmVpns.length) say("nm vpn", nmVpns.join(", "));

  let dns = "";
  try {
    dns = fs
      .readFileSync("/etc/resolv.conf", "utf8")
      .split("\n")
      .filter((l) => /^nameserver\s/.test(l))
      .map((l) => l.replace(/^nameserver\s+/, "").trim())
      .join(", ");
  } catch {
    /* ignore */
  }
  say("dns", dns || "unknown");

  console.log("\n  If the VPN feels slow but disconnecting it is fast:");
  console.log("   · another VPN is active  → disconnect it; two tunnels means double encryption");
  console.log("   · filter mode is on      → try `ovpnc filter mode off` (it redirects DNS)");
  console.log("   · the .ovpn has a large MTU → add `mssfix 1400` (or `tun-mtu 1400`) to the profile");
}

async function cmdFilter(args) {
  const [sub, ...rest] = args;
  const current = getFilterSettings(loadAppConfig());

  if (!sub || sub === "status") {
    console.log(`Traffic filter mode: ${current.mode}`);
    if (current.rules.length === 0) {
      console.log("Rules: (none)");
    } else {
      console.log("Rules:");
      current.rules.forEach((r, i) => console.log(`  ${i + 1}. ${r}`));
    }
    console.log(
      `\n  off        — no filtering, everything goes through the VPN`
    );
    if (current.mode === "blacklist") {
      console.log("  blacklist  — rule traffic BYPASSES the VPN (split tunnel)");
    } else if (current.mode === "whitelist") {
      console.log("  whitelist  — ONLY rule traffic goes through the VPN (split tunnel)");
    }
    console.log("\nChange with: ovpnc filter mode off|blacklist|whitelist");
    console.log("Add/remove with: ovpnc filter add <rule>… | ovpnc filter rm <rule>…");
    return;
  }

  if (sub === "mode") {
    const mode = rest[0];
    if (!FILTER_MODES.includes(mode)) {
      fail(`Unknown mode "${mode || ""}". Use one of: ${FILTER_MODES.join(", ")}`);
    }
    saveFilterSettings({ ...current, mode });
    console.log(`\x1b[32m✔ Filter mode set to ${mode}\x1b[0m`);
    if (mode !== "off" && current.rules.length === 0) {
      console.log("\x1b[33m⚠ No rules yet — add some: ovpnc filter add *.ir yahoo.com\x1b[0m");
    }
    return;
  }

  if (sub === "add" || sub === "rm" || sub === "remove") {
    if (rest.length === 0) fail(`Give at least one rule, e.g. ovpnc filter ${sub} *.ir`);
    const set = new Set(current.rules);
    for (const raw of rest) {
      const norm = normalizeRule(raw);
      if (!norm) fail(`Invalid rule: "${raw}" (examples: *.ir, *.google.com, *.*:3000, yahoo.com:443)`);
      if (sub === "add") set.add(norm.raw);
      else set.delete(norm.raw);
    }
    const rules = [...set];
    saveFilterSettings({ mode: current.mode === "off" && rules.length ? "blacklist" : current.mode, rules });
    console.log(`\x1b[32m✔ Rules updated (${rules.length} total)\x1b[0m`);
    return;
  }

  if (sub === "clear") {
    saveFilterSettings({ ...current, rules: [] });
    console.log("\x1b[32m✔ All filter rules removed\x1b[0m");
    return;
  }

  if (sub === "cleanup") {
    console.log("Restoring DNS + routing (sudo password may be asked)…");
    const child = spawn("sudo", [process.execPath, HELPER_PATH, "cleanup"], { stdio: "inherit" });
    child.on("exit", (code) => process.exit(code ?? 0));
    return;
  }

  fail(`Unknown filter command "${sub}". Use: status, mode, add, rm, clear, cleanup`);
}

async function main() {
  const [, , cmd, ...args] = process.argv;

  switch (cmd) {
    case "setup":
      await cmdSetup();
      break;
    case "list":
      await cmdList();
      break;
    case "ping":
      await cmdPing();
      break;
    case "connect":
      await cmdConnect(args);
      break;
    case "root":
      await cmdRoot(args);
      break;
    case "doctor":
      await cmdDoctor();
      break;
    case "filter":
      await cmdFilter(args);
      break;
    case "google":
      await cmdGoogle(args);
      break;
    default:
      console.log(`ovpnc — local .ovpn files, fastest server, zero prompts

Put your .ovpn files in a folder once, then:

Usage:
  ovpnc setup             Configure the profiles folder + VPN username/password (one-time)
  ovpnc list              Scan the folder and list all servers from every .ovpn file
  ovpnc ping              Test TCP latency to every server found
  ovpnc connect           Ping all servers, pick one from the sorted list, and connect
  ovpnc connect --last    Reconnect to the server you used last (no menu)
  ovpnc connect --server <host>   Skip selection, connect to a specific host
  ovpnc connect --no-ping         Skip the latency test before selecting
  ovpnc root              Show the saved root password status
  ovpnc root set          Save your login password once (no sudo prompt on connect)
  ovpnc root forget       Delete the saved root password
  ovpnc doctor            Diagnose a slow connection (read-only: VPNs, DNS, filter)
  ovpnc filter            Show traffic filter (blacklist/whitelist) status
  ovpnc filter mode off|blacklist|whitelist
  ovpnc filter add <rule>…    e.g. *.ir  *.google.com  *.*:3000  yahoo.com
  ovpnc filter rm <rule>…     Remove rule(s)
  ovpnc filter clear          Remove all rules
  ovpnc filter cleanup        Force-restore DNS/routing after a crash
  ovpnc google                Probe Google through the live tunnel (run while connected)
  ovpnc google --server h:p   Probe Google and remember the verdict for that server
  ovpnc google --list         Show remembered Google verdicts (the GUI badges)
  ovpnc google --clear        Forget all remembered Google verdicts
`);
  }
}

main().catch((err) => fail(err.message || String(err)));
