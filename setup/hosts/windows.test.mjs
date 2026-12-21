import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  WINDOWS_HOST_STATUS,
  WINDOWS_LIVE_ENABLED,
  createWindowsAdapter,
  preflightWindows,
} from "./windows.mjs";
import { createWindowsPayloadDigest } from "../package/windows/verify.mjs";

function makeSignedFixturePkg() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const pin = publicKey.export({ format: "jwk" }).x;
  const files = {
    "bin/bongdal-pocket.exe": "fixture-exe-1.10.0",
    "dist/index.html": "<html>ok</html>",
  };
  const payloadSha256 = createWindowsPayloadDigest(files);
  const publisher = "OMHER Fixture Test Publisher";
  const body = Buffer.from(JSON.stringify({
    product: "bongdal-pocket",
    target: "windows-x64",
    arch: "x64",
    scope: "per-user",
    version: "1.10.0",
    publisher,
    payloadSha256,
  }), "utf8");
  return {
    trust: { pin, expectedPublisher: publisher },
    pkg: {
      product: "bongdal-pocket",
      target: "windows-x64",
      arch: "x64",
      scope: "per-user",
      version: "1.10.0",
      files,
      payloadSha256,
      signature: {
        algorithm: "ed25519",
        publisher,
        authenticodeStatus: "verified-fixture",
        publicKey: pin,
        value: sign(null, body, privateKey).toString("base64url"),
      },
    },
  };
}

const baseHost = {
  target: "windows-11-x64",
  policy: "allowed",
  local: true,
  account: "standard",
  elevated: false,
  owner: "current",
  desktop: "none",
  existing: "empty",
  sharedChange: false,
  native: "available",
};

test("live Windows host status and live adapter remain hard-disabled until Task 5 real-hardware pass", () => {
  assert.equal(WINDOWS_LIVE_ENABLED, false);
  assert.equal(WINDOWS_HOST_STATUS.supported, false);
  assert.equal(WINDOWS_HOST_STATUS.liveEnabled, false);
  assert.equal(WINDOWS_HOST_STATUS.reason, "live-unverified");

  const livePreflight = preflightWindows({ host: baseHost, user: "김 철수", mode: "live" });
  assert.equal(livePreflight.ok, false);
  assert.equal(livePreflight.supported, false);
  assert.equal(livePreflight.liveEnabled, false);
  assert.equal(livePreflight.reason, "live-unverified");

  const liveAdapter = createWindowsAdapter({ mode: "live" });
  assert.equal(liveAdapter.supported, false);
  assert.equal(liveAdapter.liveEnabled, false);
  assert.equal(liveAdapter.install().reason, "live-unverified");
  assert.equal(liveAdapter.update().reason, "live-unverified");
  assert.equal(liveAdapter.uninstall().reason, "live-unverified");
});

test("preflightWindows validates Korean/space user path, signed package, and keeps supported=false", () => {
  const { pkg, trust } = makeSignedFixturePkg();
  const res = preflightWindows({
    host: baseHost,
    user: "김 철수",
    pkg,
    trust,
    mode: "fixture",
  });
  assert.equal(res.ok, true);
  assert.equal(res.route, "native");
  assert.equal(res.supported, false);
  assert.equal(res.liveEnabled, false);
  assert.equal(res.reason, "live-unverified");
  assert.equal(res.installPath, "C:\\Users\\김 철수\\AppData\\Local\\Bongdal Pocket");
  assert.equal(res.autostart.hive, "HKCU");
  assert.equal(res.autostart.trigger, "user-logon");
  assert.equal(res.firewall.firewallScope, "loopback-only");
  assert.equal(res.package.verified, true);
});

test("preflightWindows enforces Task 5 contract blocks, elevation, Windows ARM, and global firewall", () => {
  for (const [label, input, expectedReason] of [
    ["Windows ARM", { host: { ...baseHost, target: "windows-11-arm64" }, user: "김 철수" }, "unsupported"],
    ["Elevated flag", { host: { ...baseHost, elevated: true }, user: "김 철수" }, "standard-user-required"],
    ["Admin account", { host: { ...baseHost, account: "admin" }, user: "김 철수" }, "standard-user-required"],
    ["Other account owner", { host: { ...baseHost, owner: "other" }, user: "김 철수" }, "other-account"],
    ["Policy blocked", { host: { ...baseHost, policy: "blocked" }, user: "김 철수" }, "policy"],
    ["Remote-only Desktop", { host: { ...baseHost, desktop: "remote" }, user: "김 철수" }, "remote-only"],
    ["Global firewall", { host: baseHost, user: "김 철수", networkPolicy: { allowGlobalFirewall: true } }, "global-firewall-forbidden"],
    ["HKLM autostart", { host: baseHost, user: "김 철수", autostart: { hive: "HKLM" } }, "system-autostart-forbidden"],
    ["Boot autostart", { host: baseHost, user: "김 철수", autostart: { trigger: "boot" } }, "boot-autostart-forbidden"],
  ]) {
    const res = preflightWindows({ ...input, mode: "fixture" });
    assert.equal(res.ok, false, label);
    assert.equal(res.supported, false, label);
    assert.equal(res.reason, expectedReason, label);
  }
});

test("preflightWindows requires explicit read/write isolation mounts when routed to isolated-linux", () => {
  const isoHost = {
    ...baseHost,
    native: "unavailable",
    virtualization: "available",
    consent: "granted",
    compatibility: "ready",
    reboot: "not-needed",
  };
  const missingMounts = preflightWindows({ host: isoHost, user: "김 철수", mode: "fixture" });
  assert.equal(missingMounts.ok, false);
  assert.equal(missingMounts.reason, "workspace-mount-required");

  const validIso = preflightWindows({
    host: isoHost,
    user: "김 철수",
    mode: "fixture",
    isolation: {
      guestHome: "/home/bongdal-pocket",
      readOnlyPaths: [{ windowsPath: "C:\\Users\\김 철수\\AppData\\Local\\OMHER Config", guestPath: "/workspace/config" }],
      readWritePaths: [{ windowsPath: "C:\\Users\\김 철수\\Documents\\작업 폴더", guestPath: "/workspace/work" }],
    },
  });
  assert.equal(validIso.ok, true);
  assert.equal(validIso.route, "isolated-linux");
  assert.equal(validIso.supported, false);
  assert.equal(validIso.isolation.required, true);
  assert.equal(validIso.isolation.summary.readOnlyCount, 1);
  assert.equal(validIso.isolation.summary.readWriteCount, 1);
});

test("fixture adapter executes isolated install/update/uninstall without claiming real Windows support", (t) => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "omher-win-adapter-"));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const { pkg, trust } = makeSignedFixturePkg();
  const adapter = createWindowsAdapter({ mode: "fixture", fixtureRoot: scratch, user: "김 철수" });

  assert.equal(adapter.supported, false);
  assert.equal(adapter.liveEnabled, false);
  const inst = adapter.install(pkg, trust);
  assert.equal(inst.ok, true);
  assert.equal(inst.supported, false);
  assert.equal(adapter.readInstallState().version, "1.10.0");

  const uninst = adapter.uninstall();
  assert.equal(uninst.ok, true);
  assert.equal(adapter.readInstallState(), null);
});
