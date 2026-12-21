<div align="center">

![Bongdal Pocket — winged fox, Linux x86_64 host, browser client, MIT code](docs/images/start/mobile.svg)

# Your Hermes bots and terminals, on your phone.

**Powered by [Oh My Hermes](https://github.com/rlaope/oh-my-hermes)**

An independent mobile adaptation of [OMHER Desktop](https://omher.app/desktop/).
Check a test run or pick up a chat you started at your desk.

[Quickstart](docs/start/README.md) · [Setup](#setup) · [Security](#security) · [Docs](#docs)

</div>

**Linux preview · 1.0.0** — [Download the signed server bundle](https://github.com/6b0ngdal/omher-mobile/releases/tag/bongdal-pocket-v1.0.0) · [Verify and install](docs/omher-linux.md) · [Try the interactive demo](https://6b0ngdal.github.io/omher-mobile/start/)

**Manual setup only.** You need a Linux x86_64 host with Hermes, Oh My Hermes and a protected Cloudflare Access route. A signed-in phone can control the host account’s terminal. The automated starter is disabled.

## On your phone

Hermes runs on your Linux host. Open your private HTTPS address in your iPhone or Android browser and sign in through Cloudflare Access. Add a home screen shortcut if you like. You don’t need an app store download.

Say you left a test suite running. Open the menu on your phone and select the terminal to see the results. If a test failed, switch to the project chat and ask:

> Compare the failing test with the last commit and show me the smallest fix before editing anything.

Open the project terminal again to run `git diff` or inspect files directly on the host without keeping a second checkout on your phone.

### Continue an everyday plan

Planning a trip to Jeju? If the forecast changes, open the original chat on your phone and ask Hermes to move your morning walk to the afternoon.

![Jeju itinerary: move the walk from 9 AM to 2 PM.](docs/images/start/jeju-en.svg)

[Phone quickstart](docs/start/README.md) · [Interactive example](https://6b0ngdal.github.io/omher-mobile/start/)

### Reconnecting safely

If your phone drops offline or the tab closes after you tap send, wake the host if needed, reopen the same address, and read the latest chat message or terminal output before sending the instruction again. Closing the browser does not cancel work that already reached the host.

## Setup

**Already have a private address?** Open it in your phone browser, sign in through Cloudflare Access, and pick your bot, chat, or terminal from the menu.

### On the Linux host

The server bundle targets **Linux x86_64**. There are no native Windows or macOS server packages yet. On the Linux host, run these read-only checks as the user who runs your bots:

```sh
uname -sm
node --version
python3 --version
command -v systemctl dbus-run-session xvfb-run Xvfb xauth runuser flock ps ss sudo openssl sha256sum tar
```

You need `Linux x86_64`, Node.js 22 or newer, Python 3, and a path for each utility, plus the desktop runtime libraries and Cloudflare Access route listed in [host requirements](docs/host-support.md). When those pass, follow the [Linux installation runbook](docs/omher-linux.md) using a signed release bundle and verified `SHA256SUMS.txt`. Stop if you cannot verify the bundle.

### Build from source

On a clean Ubuntu 24.04 x86_64 build host, install Node.js 24, pnpm 12.18.0, stable Rust with Cargo, and the Linux development libraries. From a trusted checkout of the release tag, run the following in the repository root.

```sh
sudo apt-get install build-essential pkg-config libssl-dev libwebkit2gtk-4.1-dev libayatana-appindicator3-dev librsvg2-dev libxdo-dev patchelf
pnpm install --frozen-lockfile
cargo fetch --locked --manifest-path src-tauri/Cargo.toml
sh scripts/build-release-bundle.sh
node scripts/first-run/package.mjs release-dist
```

The build produces a local archive and checksums in `release-dist/`. The rehearsal uses simulated hosts. Only the publisher can sign a reviewed candidate with the pinned key. Use a fresh output directory for each build. [Release verification](docs/omher-linux.md) covers the published files.

### With a coding agent

If you use a coding agent on the host, ask for a read-only readiness check first:

> Read INSTALL-AGENT.md and docs/host-support.md. Check whether this machine can run Bongdal Pocket. List missing dependencies and explain the next step. Do not install anything, change settings, or print credentials.

`node setup/entry.mjs` currently exits with `official-unverified` by design. See the [agent setup guide](INSTALL-AGENT.md) for safe handoff rules.

## Security

A signed-in phone controls the Linux account's terminal without an extra shell sandbox.

- Put the service behind a restricted Cloudflare Access policy before routing traffic, and confirm that signed-out visitors cannot open the app.
- Run the service as a regular Linux user. Keep the web server, relay, and bridge bound to `127.0.0.1`.
- Sign in only on your own device, skip home screen shortcuts on shared phones, and keep keys, tokens, and passwords out of chat. If a phone is lost, have the administrator revoke Access right away.

Read the full [security policy](SECURITY.md) and [system boundaries](docs/OMHER-BOUNDARY.md).

## Docs

| I want to… | Read |
| --- | --- |
| Use Bongdal Pocket from a phone browser | [Phone quickstart](docs/start/README.md) · [Interactive example](https://6b0ngdal.github.io/omher-mobile/start/) |
| Check Linux host, account, and Access prerequisites | [Host requirements](docs/host-support.md) · [Agent setup guide](INSTALL-AGENT.md) |
| Install, update, or recover the Linux services | [Linux installation and recovery](docs/omher-linux.md) |
| Review access controls or report a vulnerability | [Security policy](SECURITY.md) · [System boundaries](docs/OMHER-BOUNDARY.md) |
| Work on the narrow phone layout or bridge integration | [Phone design](DESIGN.md) · [API](docs/omher/api.md) · [Agent identification](docs/omher/harness-identification.md) |
| See release notes | [Changelog](CHANGELOG.md) |

## Credits and license

Thank you to the [Oh My Hermes contributors](https://github.com/rlaope/oh-my-hermes) who built [OMHER Desktop](https://github.com/rlaope/oh-my-hermes/tree/main/apps/omher). We adapted its code and interface for mobile browsers. This independent fork is not an official release of Oh My Hermes or Nous Research.

Code is available under the [MIT license](LICENSE). Names, logos, the Kami mascot, bundled fonts, and third-party packages carry their own terms in [third-party notices](THIRD_PARTY_NOTICES.md).
