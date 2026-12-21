# Security policy

## Before connecting a phone

Use a regular Linux account and a phone you control. Confirm the exact hostname and restrict the Access policy before routing traffic. Test signed out first: if the app opens anonymously, stop and have the administrator isolate the route. After signing in, check that the expected app and account appear, not just a login page.

If the phone is lost, contact the administrator immediately to revoke access, review active sessions and check for unexpected terminal activity. Removing a home screen icon or uninstalling the service does not revoke credentials. See [Linux recovery](docs/omher-linux.md).

## Threat model summary

A connected phone holds the Linux user account's terminal. Bongdal Pocket does not sandbox the shell or the coding CLIs that run under that user account.

Security boundaries are enforced at the server and bridge layers:

- **Edge authentication.** Every phone HTTP request and WebSocket upgrade must carry a valid Cloudflare Access JWT (`Cf-Access-Jwt-Assertion`) verified with the team's `RS256` JWKS (`OMHER_ACCESS_TEAM`) and the configured audience tag (`OMHER_ACCESS_AUD`). The phone token travels as a WebSocket subprotocol rather than in the URL, and repeated wrong phone, host, preview or action secrets lock the client out for a while (`remote/relay.mjs`).
- **Loopback isolation.** The remote web server (`remote/server.mjs`), relay, and Python bridge (`bridge/omher_bridge.py`) bind only to `127.0.0.1`. The host relay accepts only the server's own app over loopback or a client that passed Access.
- **Least-privilege service user.** `remote/install-service.sh` installs services under the invoking non-root `SUDO_USER` (or `--user <name>`). Root execution requires an explicit `--as-root` flag.
- **Phone-blocked operations.** Phone sessions cannot call `bots.routes_set` (enforced in both `remote/server.mjs` and `bridge/omher_bridge.py`) and cannot invoke server desktop actions listed in `PHONE_LOCAL` in `remote/wire.js`. That list includes app restart and exit, update checks and installs, native dialogs, opening files, links, and local terminals on the server, Hermes sign-in and credential pool changes, port forwards, and bulk session cleanup. Rust also refuses the corresponding app commands, plus `daemon_ensure` and `set_agent_cli_enabled` (`PHONE_REFUSED_COMMANDS` in `src-tauri/src/lib.rs`). Plugin commands and the server's own `bridge_url` request are outside that Rust list. The webview runs under a strict content security policy (`src-tauri/tauri.conf.json`).
- **Secret containment.** `OMHER_BRIDGE_TOKEN` passes via process environment only and is popped in `bridge/omher_bridge.py`. `/etc/omher/remote.env` is created with mode `0600` under `/etc/omher` (`0700`).
- **Bounded terminal file downloads.** `term_path_read` (`src-tauri/src/file_download.rs`) runs only in remote web mode, validates openable paths with `file_links::resolve_openable`, opens regular files with `O_NOFOLLOW` on Unix, and caps reads at 25 MiB.
- **Outbound usage requests.** The installed app service sets `OMHER_USAGE_ONLINE=1`, so the server's bridge sends each signed-in Claude or Antigravity login's own token to that provider's usage endpoint (`api.anthropic.com`, Google's `daily-cloudcode-pa.googleapis.com`). For Antigravity, the bridge retries once at `cloudcode-pa.googleapis.com` on errors other than HTTP 401, 403 or 429. The bridge caches each successful reading for five minutes per login. You can refresh manually 30 seconds after the last attempt. If a request fails, both automatic and manual checks wait 60 seconds. An HTTP 429 response with `Retry-After` can extend that wait to one hour. Tokens are read only, never refreshed, written, logged, or sent to the phone. `Environment=OMHER_USAGE_ONLINE=0` in a `systemctl edit omher-remote-app.service` drop-in turns these requests off. The desktop app never makes them (rule 89).

For the full list of enforced invariants, read [docs/OMHER-BOUNDARY.md](docs/OMHER-BOUNDARY.md), especially rules 88 and 89.

## Scope

In scope for security reports:

- Authentication, JWT verification, or origin-check bypasses in `remote/access.mjs`, `remote/server.mjs`, or `remote/relay.mjs`
- Phone privilege escalation past `PHONE_LOCAL` or `PHONE_REFUSED_OPS` (`bots.routes_set`)
- Path traversal, symlink following, or arbitrary file read via `/api/dirs` or `term_path_read`
- Installer privilege escalation, shell injection, or unsafe file permissions in `remote/install-service.sh`
- Cross-site scripting or token leakage in the remote phone web client
- Bypasses of the failed-secret lockout or of the authenticated preview proxy

Out of scope:

- Commands intentionally executed by an authenticated user inside a terminal session (a connected phone already holds that Linux user's terminal)
- Deployments run with `OMHER_ACCESS=off` exposed to an untrusted network
- Upstream Hermes Agent or third-party CLI vulnerabilities (report those to their respective maintainers)

## Reporting a vulnerability

Report privately through a channel verified with the project maintainer. If you cannot verify a private destination, keep the report local. Do not open a public issue or post logs. Include the affected build, a minimal reproduction with synthetic data, the expected restriction and the observed behavior. Omit tokens, hostnames, chat history and personal identifiers.
