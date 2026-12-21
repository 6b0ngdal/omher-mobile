# Check the host before setup

[Bongdal Pocket](../README.md) runs on the computer that owns the work. The phone needs a browser and the protected HTTPS address, not a desktop installer. A home screen shortcut is optional.

## Which machine should I use?

Run these read-only checks **on the intended host**, as the regular account that owns the bots:

```sh
uname -sm
id -un
node --version
python3 --version
command -v systemctl dbus-run-session xvfb-run Xvfb xauth runuser flock ps ss sudo openssl sha256sum tar
```

- **Linux x86_64** is the server bundle target. Check that systemd is running, Node.js is at least 22 and system Python 3 is available. The headless app also needs GTK 3, WebKitGTK 4.1 and the AppIndicator runtime. Install OpenSSL 3 for signature verification. On Ubuntu, the commands `ss` and `ps` come from `iproute2` and `procps`. A command found on your PATH doesn't prove the service can use it.
- **Windows, macOS and ARM hosts:** do not run the Linux x86_64 installer. Setup simulations for other targets are not installable packages. Do not enable virtualization or move the owner's files to another computer as a workaround.
- **Phone:** use an up-to-date browser on a device you control. The desktop app, app store downloads and browser extensions are not prerequisites for this workflow.

## Check the account and network

1. Confirm that Hermes already has a working model under the intended user's default profile. Have the owner handle any provider sign-in. Test messages can cost money.
2. Check for an existing Oh My Hermes installation under the same home. The installer can use a standard Python installation or a matching Bun package cache. If selection fails, check ownership and the installed package's declared cache version and tree. Do not reinstall over a working profile.
3. Have the administrator confirm a dedicated HTTPS hostname, a restricted Cloudflare Access application and a tunnel route to the local web service. Stop if company policy forbids remote terminal access or the account belongs to someone else.

If a check fails, leave existing sessions running and report the missing prerequisite. If they pass, review the [security model](../SECURITY.md) and [administrator steps](omher-linux.md). The [automated starter](../INSTALL-AGENT.md) has its own verification gate.
