# Bongdal Pocket setup for agents

Guide id: `bongdal-pocket-install-agent/1` · [User guide](README.md)

## Check the request before changing anything

Ask whether the owner wants to reconnect, inspect a host or install software. For an existing installation, start with the [connection checks](docs/omher-linux.md). Do not reinstall to fix a dropped phone session.

**Automated installation is closed.** From a trusted copy, `node setup/entry.mjs` takes no CLI arguments and exits 1 with `official-unverified`. Tell the owner: “I couldn't verify the setup source. I stopped before installation.” Do not substitute a mirror, practice address, fixture or manual installer. A request to explain setup is not permission to install.

## Prepare a handoff for a Linux administrator

1. Confirm you are on the intended Linux x86_64 host, not a sandbox or the phone. A read-only chat can explain the [host requirements](docs/host-support.md) but cannot certify them. Report missing access rather than asking for credentials.
2. Identify the regular account that owns Hermes and OMH. Check the default profile and whether `omh-tui` exists without reading chat content or printing configuration. If the owner, executable or cache is ambiguous, stop. Do not copy profiles, replace OMH or change a shared runtime.
3. Explain that the phone can use this account's terminal. Ask separately about system service installation, creating a missing profile, paid usage and downtime. Declining any required permission ends that operation. Never infer consent to root service access from permission to use sudo.
4. Check for active work and another installer. Defer restarts while the owner needs the current sessions. An agent running in Mobile must not restart its own host service. Hand off to an operator outside Mobile.
5. For a separately authorized manual deployment, point the operator to the [Linux runbook](docs/omher-linux.md). Require a trusted signed artifact and matching checksum. Never collect keys, cookies, QR data or passwords in chat. The owner signs in on their own device.

## Report the last confirmed step

| Observation | Response |
| --- | --- |
| `guide-unread`, `read-only-tool` or `secret-refused` | Stop. Read this guide, move to the intended host or remove sensitive input as appropriate. |
| `another-runner`, `restart-deferred` or `update-later` | Leave the active installation alone. Ask the owner when it is safe to continue. |
| `interrupted` or unknown outcome | Inspect both services and the existing installation before proposing recovery. Do not repeat a write. |
| `rollback-failed` | Preserve the recovery record and backup locations. Escalate to the administrator without retrying. |
| Fixture result, files copied or services active | Name exactly what was checked. None proves phone access. |
| Login redirect, wrong DNS, no connector or HTTP 530 | Leave the connection unconfirmed. Never edit DNS or restart a shared tunnel automatically. |

Report the observed version if known, changes made, what remains unverified and the next person to act. Ask the owner to follow [Get a first reply](README.md) only after the authenticated app opens at the intended origin. Count a reply only when the owner sees a fresh answer in that phone's new chat. Do not request screenshots or transcripts.
