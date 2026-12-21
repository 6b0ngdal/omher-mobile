# Run Bongdal Pocket on Linux x86_64

For administrators with a trusted server bundle. This is a manual systemd deployment, not the automated setup request or a Desktop upgrade. [Check prerequisites](host-support.md) and [review phone privileges](../SECURITY.md) with the account owner first.

## Verify the 1.0.0 preview

Use an empty directory on Ubuntu 24.04 x86_64. Download `bongdal-pocket-1.0.0-linux-x86_64.tar.gz`, `SHA256SUMS.txt` and `SHA256SUMS.txt.sig` from the [release page](https://github.com/6b0ngdal/bongdal-pocket/releases/tag/bongdal-pocket-v1.0.0). Save the [public key](https://raw.githubusercontent.com/6b0ngdal/bongdal-pocket/bongdal-pocket-v1.0.0/scripts/release-key.pem) as `release-key.pem`.

Confirm the SHA-256 fingerprint of the public key file through an independently trusted channel before proceeding. The expected fingerprint is `4d735d4bb125c8b8763ff19fc8a4321e71a6a30a8f36a5d232618f3ff10e1e0d`. Use OpenSSL 3. Stop on any error.

```sh
(
  set -eu
  echo '4d735d4bb125c8b8763ff19fc8a4321e71a6a30a8f36a5d232618f3ff10e1e0d  release-key.pem' | sha256sum -c -
  openssl pkeyutl -verify -pubin -inkey release-key.pem -rawin -in SHA256SUMS.txt -sigfile SHA256SUMS.txt.sig
  sha256sum -c SHA256SUMS.txt
)
```

The signed checksum must name exactly `bongdal-pocket-1.0.0-linux-x86_64.tar.gz`. GitHub’s automatic source archives do not include the compiled host. The extra signed `mobile.json` catalog is for tooling. The automated installer stays disabled for this preview.

## Before installation

1. Confirm the owner and maintenance window. Keep a private backup of the existing installation, both service definitions, configuration and profiles. Record the current service users and state. If there is no verified rollback copy for an upgrade, postpone it.
2. After verifying the files above, extract the archive as the regular user with `tar -xzf bongdal-pocket-1.0.0-linux-x86_64.tar.gz` and run `cd bongdal-pocket-1.0.0-linux-x86_64`.
3. Confirm an Access policy restricted to the intended user **before** exposing a route. Obtain the HTTPS origin without a path, Access team domain and application audience tag from the administrator. Check the existing DNS and tunnel mapping below. Do not change DNS or restart a shared tunnel as part of setup.

## Install under the owner's account

Use the regular account that owns Hermes. Set `ORIGIN`, `TEAM` and `AUD` privately in that shell to the confirmed values. Check the options first:

```sh
sh remote/install-service.sh --help
sudo sh remote/install-service.sh "${ORIGIN:?}" "${TEAM:?}" "${AUD:?}"
```

The installer needs elevated privileges to write system files and enable services. The services normally run as `SUDO_USER`; `--user NAME` explicitly selects the account. Do not use `--as-root` unless the owner explicitly accepts giving the phone a root shell. The default installation directory is `/opt/omher-remote`. Keep `/etc/omher/remote.env` private: it contains separate phone and host tokens.

A fresh installation checks the default profile and can build a missing `omh-tui` profile. It does not refresh an existing one. An upgrade or reinstall with retained `remote.env` skips provisioning. For a Bun install, the selected package version and `cacheTreeSha256` must match the cache directory `~/.cache/oh-my-hermes/npm/<version>-<cacheTreeSha256>/site/omh` in the same user’s home. If the check fails, verify the installation and ownership; never pick an arbitrary cache, clone a bot or overwrite a profile.

## Verify in order

```sh
systemctl show omher-remote-web.service omher-remote-app.service -p User -p ActiveState -p NRestarts
systemctl is-enabled omher-remote-web.service omher-remote-app.service
```

Check **both** units: correct user, active, enabled and no rising restart count. Then check each layer separately:

| Symptom | Next check |
| --- | --- |
| A unit exits | Inspect its journal locally, for example `journalctl -u omher-remote-app.service -n 50 --no-pager`. Check runtime libraries and account access. Do not paste raw logs into chat. |
| Wrong site or DNS error | Match the hostname's proxied CNAME to the intended tunnel ID followed by `.cfargotunnel.com`. Confirm that the first matching ingress rule covers the whole hostname and targets `http://127.0.0.1:8797` or the configured local port. |
| Cloudflare 1033 or HTTP 530 | Check connectors for that exact tunnel. A healthy neighboring tunnel proves nothing. Ask its operator to investigate. |
| Login loop or unexpected public page | An unauthenticated visitor must not reach the app. Check team, audience and policy. After sign-in, require the actual app at the exact HTTPS origin with HTTP 200, not a login redirect or an unrelated page. Stop if anonymous access works. |
| App opens but no reply | Confirm the intended bot is running, signed in and within its provider limit. Check **First hello** before retrying. |

Have the owner [check a first reply](start/README.md) on the phone and reopen the same conversation. Service health and successful login do not test the model.

## Update, recover or remove

- **Update:** verify the replacement bundle as above. With restart approval, insert `--allow-restart` before the origin in the install command. Keep the same account. Restarting web and app can interrupt chats and terminals. Repeat all checks afterward.
- **Failed activation:** the installer attempts rollback. Recheck both units and the previous version before declaring recovery. If rollback is incomplete, stop, retain the printed backup paths and compare the saved tree, units and environment with the pre-change backup. Have the administrator restore them together during an approved outage. Never delete profiles to clear an installer error.
- **Remove:** only with separate approval, run `sudo sh remote/install-service.sh --uninstall` from a trusted copy. Check that both units have stopped. The environment file and profiles remain; removal is not credential revocation. Ask the network owner to retire unused access separately.

[Back to Bongdal Pocket](../README.md)
