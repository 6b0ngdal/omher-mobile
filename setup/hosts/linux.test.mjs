import assert from "node:assert/strict";
import test from "node:test";
import { linuxPreflight, observeLinuxPair } from "./linux.mjs";

const host = {
  mode: "fixture", target: "linux-server-x64", uid: 1000, port: 18080,
  system: { platform: "linux", distribution: "ubuntu", version: "24.04", supported: true, arch: "x64", uid: 1000 },
  owner: "current", account: "standard", policy: "allowed", local: true, desktop: "none",
  existing: "reuse", sharedChange: false, native: "available", installed: null,
  manager: { name: "systemd", state: "running", status: 0 },
};

test("only the correct local standard account can be observed; replacement requires consent", () => {
  const installed = { webUid: 1000, appUid: 1000 };
  for (const [changes, reason] of [
    [{ mode: "live" }, "live-unverified"],
    [{ target: "windows-11-x64" }, "target"],
    [{ target: "ubuntu-24.04-arm64", system: { ...host.system, arch: "arm64" } }, "separate-arm64-build-and-device-required"],
    [{ account: "root" }, "standard-user-required"],
    [{ owner: "other" }, "other-account"],
    [{ uid: 0 }, "service-owner"],
    [{ port: 65536 }, "port"],
    [{ installed: undefined }, "previous-owner"],
    [{ installed: { ...installed, appUid: 1001 }, restartConsent: true }, "previous-owner"],
    [{ installed }, "restart-consent"],
    [{ manager: null }, "service-manager"],
    [{ manager: { ...host.manager, status: 1 } }, "service-manager"],
  ]) {
    assert.deepEqual(linuxPreflight({ ...host, ...changes }), { supported: false, observed: false, reason });
  }
  assert.deepEqual(linuxPreflight({ ...host, installed, restartConsent: true }),
    { supported: false, observed: true, reason: "live-unverified" });
});

test("a single snapshot, reused PID, changed boot, restart or foreign socket cannot pass", () => {
  const unit = { uid: 1000, enabled: true, active: true, state: "running", result: "success", restarts: 0 };
  const first = { boot: "a", at: 100, web: { ...unit, pid: 40 }, app: { ...unit, pid: 41 } };
  const last = { ...first, at: 110, listener: { address: "127.0.0.1", port: host.port, pid: 40 } };
  assert.equal(observeLinuxPair(host, [last]).observed, false);
  for (const patch of [
    { boot: "b" }, { at: 99 }, { app: null }, { web: { ...first.web, enabled: false } },
    { app: { ...first.app, restarts: 1 } }, { app: { ...first.app, uid: 0 } },
    { web: { ...first.web, pid: 42 } }, { listener: { ...last.listener, pid: 41 } },
    { listener: { ...last.listener, address: "0.0.0.0" } }, { listener: { ...last.listener, port: 18081 } },
  ]) {
    assert.equal(observeLinuxPair(host, [first, { ...last, ...patch }]).observed, false);
  }
  assert.equal(observeLinuxPair(host, [first, last].map(row => ({ ...row, app: row.web }))).reason, "shared-process");
  assert.deepEqual(observeLinuxPair(host, [first, last]), { supported: false, observed: true, reason: "live-unverified" });
});
