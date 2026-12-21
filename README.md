# OMHER Mobile

Check a Hermes chat or terminal from your phone while work runs on your Linux x86_64 host.

![Example: a phone request moves a walk from 9 AM to 2 PM.](docs/images/start/jeju-en.svg)

[Try the illustrated example](docs/start/index.html) · [Read the steps](docs/start/README.md)

Keep the host awake and online. A connected phone can run commands as your Linux user.

**Copy setup request is on hold.** The automated starter stops at `official-unverified`. Don't install from an unverified address.

[Check your host](docs/host-support.md) · [Agent instructions](INSTALL-AGENT.md) · [Linux installation and recovery](docs/omher-linux.md)

## Get a first reply

1. Open the private HTTPS address your administrator confirmed. Sign in through Cloudflare Access in your phone browser. Never paste credentials into chat.
2. Choose **Send a first hello**, check the bot, then enter “Please reply with 731.” **Send** starts a new chat and may incur AI charges.
3. Wait for a new answer in **First hello**. A login page or a sent message alone doesn't confirm a reply. To resume existing work instead, open the original conversation or terminal from the menu.

**Disconnected?** Wake the host and reopen the same address. Check the last message or terminal output before sending again. For a login loop, a 1033 error or a missing bot, use the [operator checklist](docs/omher-linux.md).

## Reference

- [Permissions and security reports](SECURITY.md) · [System boundaries](docs/OMHER-BOUNDARY.md)
- [Phone design](DESIGN.md) · [Bridge API](docs/omher/api.md) · [Agent identification](docs/omher/harness-identification.md)
- [Changes](CHANGELOG.md) · [License](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md)

OMHER Mobile builds on [rlaope/oh-my-hermes](https://github.com/rlaope/oh-my-hermes). The MIT license for the code does not grant blanket rights to names, logos, the Kami mascot or other assets. Check their separate terms before redistribution.
