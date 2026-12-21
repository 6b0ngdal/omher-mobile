# OMHER Mobile changes

## [1.0.1] - 2026-12-21

- Restore the OMHER Mobile name, repository address and Linux executable. The signing key and systemd service names are unchanged.
- Open the example locally from `docs/start/index.html` in a source checkout.

## [1.0.0] - 2026-12-21

### Linux preview

- First signed Linux preview of this independent fork.
- Verify the signed Linux x86_64 bundle before installing. Automated setup remains disabled.
- Reports and release links now lead to this fork. Phones without an update feed show manual server update instructions.

### Phone use

- Open a bot, chat or terminal from the narrow drawer. The phone layout applies below 700px. A browser shortcut is optional.
- **Send a first hello** opens a new chat for a connection check. If delivery is uncertain, check the bot's chat before retrying. A new reply is confirmed on the phone only.
- English documentation has one [start page](docs/start/index.html). The app still offers English, Korean, Japanese and Chinese.

### Linux administrators

- The Linux x86_64 installer runs the web and app services under the invoking sudo user's account by default. Upgrades require restart consent. The in-app updater is disabled.
- Profile setup checks the installed Oh My Hermes executable and recognizes a matching Bun package cache without selecting another user's installation. Existing profiles are not rebuilt on upgrade.
- The Access setup planner rejects mismatched DNS or tunnel routes, disconnected connectors and login redirects without a verified app response. The planner evaluates supplied observations; it does not provision DNS.
- The phone relay uses a WebSocket subprotocol for its phone token. Local and linked phone bridge requests cannot change bot routing with `bots.routes_set`.

Review [installation and recovery](docs/omher-linux.md) and [security boundaries](SECURITY.md) before changing an existing host.
