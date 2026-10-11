#!/usr/bin/env node
/**
 * ovpnc route helper — runs as ROOT (via `sudo` from the CLI or `pkexec`
 * from the GUI) alongside openvpn and implements domain-based split
 * tunneling for the black/whitelist feature. Pure Node stdlib, no deps.
 *
 * How it works
 *   1. Takes over /etc/resolv.conf (backup kept, restored on exit) so DNS
 *      queries flow through our tiny forwarder on 127.0.0.1:53.
 *   2. The forwarder relays queries to the real upstream resolvers and, for
 *      every response whose question name matches a filter rule, pushes the
 *      resolved A/AAAA IPs into ipset sets:
 *        ovpnc_ips   hash:ip        — rules without a port
 *        ovpnc_ports hash:ip,port   — rules like `*.*:3000`
 *   3. iptables marks packets destined to those sets (fwmark 0x4f56) and a
 *      policy rule sends marked traffic to routing table 100:
 *        blacklist  → table 100 routes via the ORIGINAL physical gateway,
 *                     so rule traffic bypasses the VPN.
 *        whitelist  → openvpn is started with
 *                     `--pull-filter ignore redirect-gateway` (caller's job),
 *                     default route stays physical, and table 100 routes via
 *                     the tun device — only rule traffic goes through the VPN.
 *   4. A watchdog restores everything as soon as openvpn is gone; SIGTERM /
 *      SIGINT also trigger cleanup. `cleanup` force-restores leftovers.
 *
 * Usage (root):
 *   route-helper.js run --mode blacklist|whitelist --rules <rules.json> [--upstream <ip>]
 *   route-helper.js cleanup
 */

import fs from "node:fs";
import dgram from "node:dgram";
import { execSync } from "node:child_process";

import { compileRules } from "./lib.js";

const MARK = "0x4f56"; // 'OV'
const MASK = "0xffff";
const TABLE = "100";
const PRIO = "5000";
const SET_IPS = "ovpnc_ips";
const SET_PORTS = "ovpnc_ports";
const STATE_FILE = "/run/ovpnc-filter.json";
const RESOLV = "/etc/resolv.conf";
const BACKUP = "/run/ovpnc-resolv.conf.bak";
const UPSTREAM_TIMEOUT_MS = 5000;
const WATCH_GRACE_MS = 30000; // helper may start slightly before openvpn
const WATCH_INTERVAL_MS = 5000;
const TUN_WAIT_MS = 120000;

const log = (msg) => console.log(`[ovpnc-filter] ${msg}`);

function run(cmd) {
  try {
    execSync(cmd, { stdio: ["ignore", "pipe", "pipe"] });
    return true;
  } catch (err) {
    console.error(`[ovpnc-filter] ! ${cmd} — ${String(err.message).split("\n")[0]}`);
    return false;
  }
}

/* ---------------- resolv.conf takeover ---------------- */

function readResolvState() {
  const st = fs.lstatSync(RESOLV);
  return {
    wasSymlink: st.isSymbolicLink(),
    target: st.isSymbolicLink() ? fs.readlinkSync(RESOLV) : null,
    content: fs.readFileSync(RESOLV, "utf8"),
  };
}

function takeoverResolv() {
  const st = readResolvState();
  fs.writeFileSync(BACKUP, st.content, { mode: 0o600 });
  fs.rmSync(RESOLV, { force: true }); // removes the file or the symlink itself
  fs.writeFileSync(
    RESOLV,
    "# managed temporarily by ovpnc route-helper (restored on exit)\nnameserver 127.0.0.1\noptions timeout:2 attempts:4\n",
    { mode: 0o644 }
  );
  return st;
}

function restoreResolv(st) {
  if (!st) return;
  try {
    fs.rmSync(RESOLV, { force: true });
    if (st.wasSymlink && st.target) fs.symlinkSync(st.target, RESOLV);
    else if (fs.existsSync(BACKUP)) fs.copyFileSync(BACKUP, RESOLV);
    fs.rmSync(BACKUP, { force: true });
    log("resolv.conf restored");
  } catch (err) {
    console.error(`[ovpnc-filter] ! restoring resolv.conf: ${err.message}`);
  }
}

/** Real upstream nameservers, excluding loopback stubs like 127.0.0.53. */
function findUpstreams(preferred, originalResolv) {
  const out = [];
  const add = (ns) => {
    if (ns && !ns.startsWith("127.") && !out.includes(ns)) out.push(ns);
  };
  if (preferred) add(preferred);
  for (const file of ["/run/systemd/resolve/resolv.conf"]) {
    try {
      for (const line of fs.readFileSync(file, "utf8").split("\n")) {
        const m = line.match(/^\s*nameserver\s+([0-9a-fA-F:.]+)/);
        if (m) add(m[1]);
      }
    } catch {
      /* file may not exist */
    }
  }
  for (const line of (originalResolv || "").split("\n")) {
    const m = line.match(/^\s*nameserver\s+([0-9a-fA-F:.]+)/);
    if (m) add(m[1]);
  }
  if (out.length === 0) out.push("1.1.1.1", "8.8.8.8");
  return out;
}

/* ---------------- minimal DNS packet handling ---------------- */

/** Parse the question section; returns { name } or null. */
function parseQuestion(buf) {
  if (buf.length < 12) return null;
  if (buf.readUInt16BE(4) < 1) return null;
  let off = 12;
  const labels = [];
  for (let i = 0; i < 255; i++) {
    const len = buf[off];
    if (len === 0) {
      off++;
      break;
    }
    if (len & 0xc0) return null; // questions are never compressed
    if (off + 1 + len > buf.length) return null;
    labels.push(buf.toString("latin1", off + 1, off + 1 + len));
    off += 1 + len;
  }
  if (labels.length === 0) return null;
  return { name: labels.join(".").toLowerCase() };
}

/** Skip a (possibly compressed) name; returns the offset after it. */
function skipName(buf, off) {
  for (let i = 0; i < 255; i++) {
    if (off >= buf.length) return buf.length;
    const len = buf[off];
    if (len === 0) return off + 1;
    if (len & 0xc0) return off + 2; // compression pointer
    off += 1 + len;
  }
  return buf.length;
}

/** Extract A / AAAA addresses from the answer section (CNAMEs skipped over). */
function parseAnswers(buf) {
  const ips = [];
  const qd = buf.readUInt16BE(4);
  const an = buf.readUInt16BE(6);
  let off = 12;
  for (let i = 0; i < qd && off < buf.length; i++) off = skipName(buf, off) + 4;
  for (let i = 0; i < an && off + 10 <= buf.length; i++) {
    off = skipName(buf, off);
    if (off + 10 > buf.length) break;
    const type = buf.readUInt16BE(off);
    off += 4; // type + class
    off += 4; // ttl
    const rdlen = buf.readUInt16BE(off);
    off += 2;
    if (type === 1 && rdlen === 4 && off + 4 <= buf.length) {
      ips.push(`${buf[off]}.${buf[off + 1]}.${buf[off + 2]}.${buf[off + 3]}`);
    } else if (type === 28 && rdlen === 16 && off + 16 <= buf.length) {
      const parts = [];
      for (let j = 0; j < 16; j += 2) {
        parts.push(buf[off + j].toString(16).padStart(2, "0") + buf[off + j + 1].toString(16).padStart(2, "0"));
      }
      ips.push(parts.join(":")); // fully expanded form is fine for ipset
    }
    off += rdlen;
  }
  return ips;
}

/* ---------------- DNS forwarder + ipset feeding ---------------- */

const added = new Set();
function addSet(set, value) {
  const key = `${set}|${value}`;
  if (added.has(key)) return;
  run(`ipset add ${set} ${value} -exist`);
  added.add(key);
}

/** Forwarder on 127.0.0.1:53 that feeds the ipsets from matching answers. */
function startDnsForwarder(upstreams, matchers) {
  const srv = dgram.createSocket("udp4");
  let nextId = 1;
  let upIdx = 0;
  const pending = new Map(); // our txid -> { origId, rinfo, sock, timer }

  srv.on("error", (err) => {
    console.error(`[ovpnc-filter] ! DNS server error: ${err.message}`);
    process.exit(1);
  });

  srv.on("message", (msg, rinfo) => {
    const q = parseQuestion(msg);
    if (!q) return;
    const hits = matchers.filter((m) => m.re.test(q.name));
    const id = nextId++ & 0xffff;
    const out = Buffer.from(msg);
    out.writeUInt16BE(id, 0);
    const upstream = upstreams[upIdx++ % upstreams.length];

    const sock = dgram.createSocket("udp4");
    const entry = { origId: msg.readUInt16BE(0), rinfo, sock };
    entry.timer = setTimeout(() => {
      pending.delete(id);
      try {
        sock.close();
      } catch {
        /* already closed */
      }
    }, UPSTREAM_TIMEOUT_MS);
    pending.set(id, entry);

    sock.on("message", (resp) => {
      if (pending.get(id) !== entry) return;
      clearTimeout(entry.timer);
      pending.delete(id);
      try {
        if (hits.length) {
          for (const ip of parseAnswers(resp)) {
            for (const m of hits) {
              if (m.port == null) addSet(SET_IPS, ip);
              else addSet(SET_PORTS, `${ip},${m.port}`);
            }
          }
        }
        resp.writeUInt16BE(entry.origId, 0);
        srv.send(resp, rinfo.port, rinfo.address);
      } catch {
        /* never let a parse hiccup kill the forwarder */
      }
      try {
        sock.close();
      } catch {
        /* already closed */
      }
    });
    sock.on("error", () => {
      if (pending.get(id) === entry) {
        clearTimeout(entry.timer);
        pending.delete(id);
      }
      try {
        sock.close();
      } catch {
        /* already closed */
      }
    });

    sock.send(out, 53, upstream, (err) => {
      if (err) {
        clearTimeout(entry.timer);
        pending.delete(id);
        try {
          sock.close();
        } catch {
          /* already closed */
        }
      }
    });
  });

  srv.bind(53, "127.0.0.1");
  return srv;
}

/* ---------------- routing policy ---------------- */

function ensureMangleRule(set, dims) {
  const spec = `-m set --match-set ${set} ${dims} -j MARK --set-mark ${MARK}`;
  try {
    execSync(`iptables -t mangle -C OUTPUT ${spec}`, { stdio: "ignore" });
  } catch {
    run(`iptables -t mangle -A OUTPUT ${spec}`);
  }
}

function ensureIpRule() {
  try {
    execSync(`ip rule show | grep -q " ${PRIO}: "`, { stdio: "ignore", shell: "/bin/bash" });
  } catch {
    run(`ip rule add fwmark ${MARK}/${MASK} table ${TABLE} priority ${PRIO}`);
  }
}

/** Original (non-VPN) default route from the main table. */
function physicalDefault() {
  const line = execSync("ip route show default", { stdio: ["ignore", "pipe", "pipe"] }).toString().trim().split("\n")[0] || "";
  const via = line.match(/via\s+(\S+)/);
  const dev = line.match(/dev\s+(\S+)/);
  if (!dev) throw new Error(`cannot parse default route: ${line || "(none)"}`);
  return { via: via ? via[1] : null, dev: dev[1] };
}

const listIfaces = () => fs.readdirSync("/sys/class/net");

/** Wait until a new tun device appears (openvpn brings it up). */
async function waitForTun(before, timeoutMs = TUN_WAIT_MS) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const tun = listIfaces().find((n) => /^tun\d+$/.test(n) && !before.has(n));
    if (tun) return tun;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("timed out waiting for the tun device");
}

/* ---------------- cleanup ---------------- */

function deleteMangleRules() {
  for (const [set, dims] of [
    [SET_IPS, "dst"],
    [SET_PORTS, "dst,dst"],
  ]) {
    run(`iptables -t mangle -D OUTPUT -m set --match-set ${set} ${dims} -j MARK --set-mark ${MARK}`);
  }
}

function safeReadState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
  } catch {
    return null;
  }
}

function doCleanup(resolvState) {
  deleteMangleRules();
  run(`ip rule del priority ${PRIO}`);
  run(`ip route flush table ${TABLE}`);
  run(`ipset destroy ${SET_PORTS}`);
  run(`ipset destroy ${SET_IPS}`);
  restoreResolv(resolvState || (safeReadState() || {}).resolv);
  try {
    fs.rmSync(STATE_FILE, { force: true });
  } catch {
    /* best effort */
  }
}

function openvpnRunning() {
  try {
    for (const p of fs.readdirSync("/proc")) {
      if (!/^\d+$/.test(p)) continue;
      try {
        if (fs.readFileSync(`/proc/${p}/comm`, "utf8").trim() === "openvpn") return true;
      } catch {
        /* process vanished */
      }
    }
  } catch {
    /* ignore */
  }
  return false;
}

/* ---------------- main ---------------- */

function requireRoot() {
  if (process.getuid?.() !== 0) {
    console.error("[ovpnc-filter] this helper must run as root (sudo / pkexec)");
    process.exit(1);
  }
}

function requireTools() {
  for (const tool of ["ip", "iptables", "ipset"]) {
    try {
      execSync(`command -v ${tool}`, { stdio: "ignore", shell: "/bin/bash" });
    } catch {
      console.error(`[ovpnc-filter] required tool missing: ${tool} (e.g. sudo dnf install ipset iptables-nft)`);
      process.exit(1);
    }
  }
}

function parseArgs(rest) {
  const args = {};
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === "--mode") args.mode = rest[++i];
    else if (rest[i] === "--rules") args.rules = rest[++i];
    else if (rest[i] === "--upstream") args.upstream = rest[++i];
  }
  return args;
}

async function cmdRun(rest) {
  requireRoot();
  requireTools();
  const { mode, rules: rulesFile, upstream } = parseArgs(rest);
  if (mode !== "blacklist" && mode !== "whitelist") {
    console.error("[ovpnc-filter] --mode must be blacklist or whitelist");
    process.exit(1);
  }
  let rawRules = [];
  try {
    rawRules = JSON.parse(fs.readFileSync(rulesFile, "utf8")).rules || [];
  } catch (err) {
    console.error(`[ovpnc-filter] cannot read rules file: ${err.message}`);
    process.exit(1);
  }
  const matchers = compileRules(rawRules);
  if (matchers.length === 0) {
    console.error("[ovpnc-filter] no valid rules — nothing to do");
    process.exit(1);
  }

  const ifacesBefore = new Set(listIfaces());

  // 1. Take over DNS before openvpn grabs the default route.
  const resolvState = takeoverResolv();
  const upstreams = findUpstreams(upstream, resolvState.content);

  // 2. ipsets + marking + policy rule.
  run(`ipset create ${SET_IPS} hash:ip family inet -exist`);
  run(`ipset create ${SET_PORTS} hash:ip,port family inet -exist`);
  ensureMangleRule(SET_IPS, "dst");
  ensureMangleRule(SET_PORTS, "dst,dst");
  ensureIpRule();

  // 3. Mode-specific routing for table 100.
  try {
    if (mode === "blacklist") {
      const def = physicalDefault(); // captured before the VPN hijacks routing
      run(`ip route add default ${def.via ? `via ${def.via} ` : ""}dev ${def.dev} table ${TABLE}`);
      log(`blacklist: rule traffic exits via ${def.via || "dev"} ${def.dev}`);
    } else {
      const tun = await waitForTun(ifacesBefore);
      run(`ip route add default dev ${tun} table ${TABLE}`);
      log(`whitelist: rule traffic goes through ${tun}`);
    }
  } catch (err) {
    console.error(`[ovpnc-filter] ! ${err.message}`);
    doCleanup(resolvState);
    process.exit(1);
  }

  // 4. Persist state so `route-helper.js cleanup` can recover after a crash.
  fs.writeFileSync(STATE_FILE, JSON.stringify({ pid: process.pid, mode, resolv: resolvState }, null, 2), { mode: 0o600 });

  // 5. Forward DNS and feed the sets.
  startDnsForwarder(upstreams, matchers);
  log(`active: mode=${mode} rules=${matchers.length} upstream=${upstreams.join(",")}`);

  let cleaning = false;
  const cleanupAndExit = (code) => {
    if (cleaning) return;
    cleaning = true;
    log("cleaning up (DNS + routing restored)…");
    doCleanup(resolvState);
    process.exit(code);
  };
  process.on("SIGINT", () => cleanupAndExit(0));
  process.on("SIGTERM", () => cleanupAndExit(0));

  // Watchdog: once openvpn is gone, restore and exit.
  let misses = 0;
  const graceEnd = Date.now() + WATCH_GRACE_MS;
  setInterval(() => {
    if (cleaning) return;
    if (Date.now() < graceEnd || openvpnRunning()) {
      misses = 0;
      return;
    }
    if (++misses >= 2) cleanupAndExit(0);
  }, WATCH_INTERVAL_MS);
}

function cmdCleanup() {
  requireRoot();
  doCleanup();
  log("cleanup done");
}

const [, , cmd, ...rest] = process.argv;
if (cmd === "run") cmdRun(rest).catch((err) => console.error(`[ovpnc-filter] ! ${err.message}`));
else if (cmd === "cleanup") cmdCleanup();
else {
  console.error("usage: route-helper.js run --mode blacklist|whitelist --rules <file> [--upstream <ip>]\n       route-helper.js cleanup");
  process.exit(1);
}