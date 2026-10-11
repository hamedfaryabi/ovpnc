#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import prompts from "prompts";

import {
  loadAppConfig,
  saveAppConfig,
  expandPath,
  loadProfiles,
  buildConfigForServer,
  pingAll,
  secureTempDir,
} from "./lib.js";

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

async function cmdConnect(args) {
  const cfg = await requireAppConfig();
  const noPing = args.includes("--no-ping");
  const serverArgIdx = args.indexOf("--server");
  const forcedHost = serverArgIdx !== -1 ? args[serverArgIdx + 1] : null;

  const all = await collectEntries(cfg);

  let entries = all;
  if (forcedHost) {
    entries = all.filter((e) => e.host === forcedHost);
    if (entries.length === 0) fail(`--server ${forcedHost} not found in any .ovpn file in ${cfg.profilesDir}.`);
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

    const choice = await prompts({
      type: "select",
      name: "server",
      message: "Choose a server to connect to",
      choices: ordered.map((e) => {
        const key = `${e.host}:${e.port}`;
        const lat = latencyByHost.get(key);
        const latStr = lat ? `  (${fmtMs(lat)})` : "";
        return { title: `${key}${latStr}  — ${e.name}`, value: e };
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

  console.log(`\nConnecting to ${chosen.host}:${chosen.port} using ${chosen.name} ...`);
  console.log("(You'll likely be asked for your sudo password next — that's separate from the VPN password.)\n");

  const child = spawn("sudo", ["openvpn", "--config", configPath, "--auth-user-pass", authPath], {
    stdio: "inherit",
  });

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
    default:
      console.log(`ovpnc — local .ovpn files, fastest server, zero prompts

Put your .ovpn files in a folder once, then:

Usage:
  ovpnc setup             Configure the profiles folder + VPN username/password (one-time)
  ovpnc list              Scan the folder and list all servers from every .ovpn file
  ovpnc ping              Test TCP latency to every server found
  ovpnc connect           Ping all servers, pick one from the sorted list, and connect
  ovpnc connect --server <host>   Skip selection, connect to a specific host
  ovpnc connect --no-ping         Skip the latency test before selecting
`);
  }
}

main().catch((err) => fail(err.message || String(err)));
