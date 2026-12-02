# Security policy

## Reporting a vulnerability

Please **do not open a public issue** for security problems. Use GitHub's
[private advisory](https://docs.github.com/en/code-security/security-advisories/guidance-on-reporting-and-writing-information-about-vulnerabilities/privately-reporting-a-security-vulnerability)
flow (Security → Advisories → *Report a vulnerability*), or email the maintainer
listed in `package.json` / the git history.

Expect an acknowledgement within a few days.

## Scope worth knowing

- The GUI listens on `127.0.0.1` only; it has no authentication. Any local
  process that can reach that port can drive the API — that is why it never
  binds to `0.0.0.0`.
- `~/.config/ovpnc/config.json` stores your VPN credentials, and the optional
  `~/.config/ovpnc/root.json` stores your login password encrypted with a key
  derived from this machine. Both are mode `0600`. The vault is obfuscation
  against casual reading and file copying, **not** protection from code running
  as your user — this is stated in the README and in the UI.
- `ovpnc` never logs passwords. The per-connection `auth.txt` lives in
  `/dev/shm` (RAM) with mode `0600` and is deleted on exit.
