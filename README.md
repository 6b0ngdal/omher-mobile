![OMHER Mobile — Your host, in your pocket.](docs/images/start/mobile.svg)

# Take Hermes with you

**OMHER Mobile gives you a chat and a terminal on your phone.** Your Linux host runs the work. Open your phone browser to check a test run, answer your agent, or pick up the conversation you started at your desk.

[Install](#install) · [See it in action](#see-it-in-action) · [First reply](#first-reply) · [Docs](#docs)

**Manual setup only.** [Check your host](docs/host-support.md) before you start. The automated installer cannot yet verify its source.

## Install

**Already set up?** Open your private HTTPS address on your phone, sign in through Cloudflare Access, and choose a conversation or terminal from the menu. Add the page to your home screen for next time.

### For humans

Start on the machine that runs Hermes, not on your phone. These checks make no changes:

```sh
uname -sm
node --version
python3 --version
command -v systemctl dbus-run-session xvfb-run runuser flock
```

Look for Linux x86_64, Node.js 22 or newer, Python 3, and a path for each utility. Check the [remaining dependencies](docs/host-support.md), then follow the [Linux installation guide](docs/omher-linux.md) with a verified, signed bundle. If you cannot verify the bundle, stop here.

**Keep the service private.** A connected phone can run commands as your Linux user. Protect the address with access controls and keep credentials out of chat.

### For coding agents

Open the repository in your coding agent and ask for a read-only check:

> Read INSTALL-AGENT.md and docs/host-support.md. Check whether this machine can run OMHER Mobile. List missing dependencies and explain the next step. Do not install anything, change settings, or print credentials.

The [agent guide](INSTALL-AGENT.md) explains what to do if setup returns `official-unverified`.

## See it in action

You left a test suite running and stepped away. Open the terminal on your phone to see which test failed. Switch to the project chat and ask:

> Compare the failing test with the last change. Show me the smallest fix before you edit anything.

When you want a second look, open the terminal in the same project and run `git diff`. The files stay on the host. You don't need a second checkout on your phone.

### Beyond the terminal

You can also change plans in an existing chat. In this example, rain moves a morning walk to the afternoon.

![Jeju itinerary: move the walk from 9 AM to 2 PM.](docs/images/start/jeju-en.svg)

[Walk through the example](docs/start/README.md) · [Offline demo files](docs/start/index.html)

## First reply

1. Choose **Send a first hello** and check which bot will answer.
2. Enter **Please reply with 731.** Tap **Send** once. This starts a new chat and may incur AI charges.
3. Wait for a new reply in **First hello**. A sign-in page or an outgoing message alone does not confirm the connection.

**Lost the connection?** Make sure the host is awake and online. Reopen the same address and check the latest message or terminal output before retrying. Your command may already have run.

## Docs

| I want to… | Read |
| --- | --- |
| Fix a login loop, error 1033, or a missing bot | [Linux recovery](docs/omher-linux.md) |
| Understand phone access or report a security issue | [Security](SECURITY.md) · [System boundaries](docs/OMHER-BOUNDARY.md) |
| Work on the mobile interface | [Phone design](DESIGN.md) |
| Connect a tool to the bridge | [API](docs/omher/api.md) · [Agent identification](docs/omher/harness-identification.md) |
| See what changed | [Changelog](CHANGELOG.md) |

## Credits and license

OMHER Mobile builds on [Oh My Hermes](https://github.com/rlaope/oh-my-hermes). The code uses the [MIT license](LICENSE). Names, logos, the Kami mascot, and other assets have separate terms. See [third-party notices](THIRD_PARTY_NOTICES.md).
