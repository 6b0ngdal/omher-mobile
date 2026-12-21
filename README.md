<div align="center">

![OMHER Mobile — winged fox, Linux x86_64 host, browser client, MIT code](docs/images/start/mobile.svg)

# Your Hermes bots and terminals, on your phone.

**Powered by [Oh My Hermes](https://github.com/rlaope/oh-my-hermes)**

An independent mobile adaptation of [OMHER Desktop](https://omher.app/desktop/).
Check a test run or pick up a chat you started at your desk.

[Quickstart](docs/start/README.md) · [Setup](#setup) · [Security](#security) · [Docs](#docs)

</div>

**Manual setup only.** [Check your host](docs/host-support.md) before you start. The automated starter cannot yet verify its source.

## On your phone

Hermes runs on your Linux host. Open your private HTTPS address in your iPhone or Android browser and sign in through Cloudflare Access. Add a home screen shortcut if you like. You don’t need an app store download.

Say you left a test suite running. Open the menu on your phone and select the terminal to see the results. If a test failed, switch to the project chat and ask:

> Compare the failing test with the last commit and show me the smallest fix before editing anything.

Open the project terminal again to run `git diff` or inspect files directly on the host without keeping a second checkout on your phone.

### Continue an everyday plan

Planning a trip to Jeju? If the forecast changes, open the original chat on your phone and ask Hermes to move your morning walk to the afternoon.

![Jeju itinerary: move the walk from 9 AM to 2 PM.](docs/images/start/jeju-en.svg)

[Phone quickstart](docs/start/README.md) · [Interactive example](docs/start/index.html)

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
command -v systemctl dbus-run-session xvfb-run runuser flock
```

You need `Linux x86_64`, Node.js 22 or newer, Python 3, and a path for each utility, plus the desktop runtime libraries and Cloudflare Access route listed in [host requirements](docs/host-support.md). When those pass, follow the [Linux installation runbook](docs/omher-linux.md) using a signed release bundle and verified `SHA256SUMS.txt`. Stop if you cannot verify the bundle.

### With a coding agent

If you use a coding agent on the host, ask for a read-only readiness check first:

> Read INSTALL-AGENT.md and docs/host-support.md. Check whether this machine can run OMHER Mobile. List missing dependencies and explain the next step. Do not install anything, change settings, or print credentials.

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
| Use OMHER Mobile from a phone browser | [Phone quickstart](docs/start/README.md) · [Interactive example](docs/start/index.html) |
| Check Linux host, account, and Access prerequisites | [Host requirements](docs/host-support.md) · [Agent setup guide](INSTALL-AGENT.md) |
| Install, update, or recover the Linux services | [Linux installation and recovery](docs/omher-linux.md) |
| Review access controls or report a vulnerability | [Security policy](SECURITY.md) · [System boundaries](docs/OMHER-BOUNDARY.md) |
| Work on the narrow phone layout or bridge integration | [Phone design](DESIGN.md) · [API](docs/omher/api.md) · [Agent identification](docs/omher/harness-identification.md) |
| See release notes | [Changelog](CHANGELOG.md) |

## Credits and license

Thank you to the [Oh My Hermes contributors](https://github.com/rlaope/oh-my-hermes) who built [OMHER Desktop](https://github.com/rlaope/oh-my-hermes/tree/main/apps/omher). We adapted its code and interface for mobile browsers. This independent fork is not an official release of Oh My Hermes or Nous Research.

Code is available under the [MIT license](LICENSE). Names, logos, the Kami mascot, bundled fonts, and third-party packages carry their own terms in [third-party notices](THIRD_PARTY_NOTICES.md).
