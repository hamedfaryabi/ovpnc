# Contributing to ovpnc

Thanks for helping. ovpnc is deliberately small: a CLI and a GUI over one
library, with no build step and no framework.

## Ground rules

- **ESM only** (`"type": "module"`); Node built-ins imported as `node:fs`.
- **All logic lives in `src/lib.js`.** `src/index.js` (CLI) and `src/gui.js`
  (GUI) only orchestrate. A new feature = lib function → CLI command → GUI
  route + UI, so both frontends stay in parity.
- **No new dependencies** unless the standard library genuinely cannot do it.
- **Never log or commit credentials.** Your VPN password lives in
  `~/.config/ovpnc/config.json`; the optional root password vault in
  `~/.config/ovpnc/root.json`. Both are user data with mode `0600` and must
  never appear in git, logs, screenshots or issues.
- **Never run `openvpn`, `sudo` or `pkexec` in tests.** The smoke test uses a
  throwaway config directory and the read-only API only.

`AGENTS.md` has the full project rules, and `.claude/skills/` contains task
recipes for common changes (development, GUI features, desktop/logo).

## Get started

```bash
git clone https://github.com/<you>/ovpnc.git
cd ovpnc
bun install            # or: npm install
bun src/index.js       # CLI help
bun src/gui.js         # GUI on http://127.0.0.1:7877
```

## Before opening a pull request

```bash
npm test               # = bash scripts/smoke-test.sh
```

It runs the syntax checks, the CLI profile scan and the GUI's read-only API
against a temp config dir. Nothing touches your real setup.

If you changed the GUI shell (`src/gui/index.html`), bump `CACHE` in
`src/gui/sw.js` so installed PWAs pick up the new page.

## Commit style

Small, imperative and scoped: `gui: add ping endpoint`, `cli: fix --last`,
`docs: ...`, `desktop: ...`. One logical change per commit; no force-push to
`main`.

## Security

Please report vulnerabilities privately via GitHub's **Report a vulnerability**
(Security → Advisories) instead of a public issue.
