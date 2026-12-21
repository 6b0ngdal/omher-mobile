import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  MACOS_LIVE_CAPABILITY,
  createMacosHostAdapter,
  inspectMacosFixtureState,
  liveInstallMacos,
  liveLaunchMacos,
  preflightMacos,
  runMacosFixtureLifecycle,
} from "./macos.mjs";
import { MACOS_LAUNCH_SCOPE, expectedAssetName, targetArch } from "../package/macos/index.mjs";

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function makeScratch(t) {
  const dir = fs.mkdtempSync(join(tmpdir(), "omher-macos-host-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeSignedPkg(target, version = "1.10.0") {
  const bytes = Buffer.from(`fixture-pkg:${target}:${version}`);
  return {
    target,
    arch: targetArch(target),
    version,
    assetName: expectedAssetName(target, version),
    bytes,
    sha256: sha256(bytes),
    signature: {
      signed: true,
      valid: true,
      hardenedRuntime: true,
      teamId: "XYZ9876543",
      authority: "Developer ID Application: OMHER Fixture (XYZ9876543)",
    },
    distribution: {
      notarized: true,
      stapled: true,
      gatekeeperAccepted: true,
      ticketDigest: sha256(`notary:${target}:${version}`),
    },
  };
}

function makeFixtureWorld(root, { target = "macos-arm64", accountName = "홍길동", version = "1.10.0" } = {}) {
  const home = join(root, "Users", accountName);
  const otherHome = join(root, "Users", "다른계정");
  const folder = join(home, "Work", "731-연습");
  const botDir = join(home, ".hermes", "profiles", "omh-tui");
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  fs.mkdirSync(botDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(otherHome, { recursive: true, mode: 0o700 });
  fs.writeFileSync(join(folder, "draft.txt"), "keep-731-korean\n", { mode: 0o600 });
  fs.writeFileSync(join(botDir, "config.yaml"), "model: local-test\n", { mode: 0o600 });
  fs.writeFileSync(join(otherHome, "login-item.txt"), "other-user-untouched\n", { mode: 0o600 });

  const preflight = {
    target,
    hostArch: targetArch(target),
    policy: "allowed",
    local: true,
    accountType: "standard",
    accountName,
    owner: "current",
    desktop: "none",
    existing: "empty",
    sharedChange: false,
    native: "available",
    sessionScope: MACOS_LAUNCH_SCOPE.postLogin,
    loginItemPermission: "granted",
    home,
    requestedFolder: folder,
    grantedFolders: [folder],
    fullDiskAccess: false,
    writable: true,
    canExecute: true,
    pkg: makeSignedPkg(target, version),
  };
  return { home, otherHome, folder, botDir, preflight };
}

test("live capability, install, and launch stay disabled until Task 5 passes on real hardware", () => {
  assert.equal(MACOS_LIVE_CAPABILITY.supported, false);
  assert.equal(MACOS_LIVE_CAPABILITY.liveEnabled, false);
  assert.equal(MACOS_LIVE_CAPABILITY.installEnabled, false);
  assert.equal(MACOS_LIVE_CAPABILITY.launchEnabled, false);
  assert.equal(MACOS_LIVE_CAPABILITY.distributionEnabled, false);
  assert.equal(MACOS_LIVE_CAPABILITY.task5HardwareAccepted, false);

  const install = liveInstallMacos();
  const launch = liveLaunchMacos();
  assert.equal(install.supported, false);
  assert.equal(install.launches, 0);
  assert.equal(install.reason, "task-5-live-unverified");
  assert.equal(launch.supported, false);
  assert.equal(launch.launches, 0);
  assert.equal(launch.reason, "task-5-live-unverified");

  const adapter = createMacosHostAdapter();
  assert.equal(adapter.id, "macos");
  assert.deepEqual(adapter.targets, ["macos-arm64", "macos-x64"]);
  assert.equal(adapter.capability.supported, false);
});

test("preflight passes offline checks for both chips without enabling live install or launch", t => {
  const root = makeScratch(t);
  for (const [target, accountName] of [["macos-arm64", "홍길동"], ["macos-x64", "김 민수"]]) {
    const { preflight } = makeFixtureWorld(root, { target, accountName });
    const result = preflightMacos(preflight);
    assert.equal(result.preflightOk, true);
    assert.equal(result.supported, false);
    assert.equal(result.liveEnabled, false);
    assert.equal(result.installEnabled, false);
    assert.equal(result.launchEnabled, false);
    assert.equal(result.launches, 0);
    assert.equal(result.route, "native");
    assert.equal(result.reason, "task-5-live-unverified");
  }
});

for (const [label, patch, expectedReason] of [
  ["wrong chip (arm64 pkg on Intel)", { hostArch: "x64" }, "arch-mismatch"],
  ["invalid signature", { pkg: { ...makeSignedPkg("macos-arm64"), signature: { signed: true, valid: false, hardenedRuntime: true, teamId: "XYZ9876543", authority: "Developer ID Application: OMHER Fixture (XYZ9876543)" } } }, "signature-invalid"],
  ["missing notarization", { pkg: { ...makeSignedPkg("macos-arm64"), distribution: { notarized: false, stapled: true, gatekeeperAccepted: true, ticketDigest: sha256("x") } } }, "distribution-unapproved"],
  ["security bypass attempt", { removeQuarantine: true }, "security-bypass-forbidden"],
  ["pre-login daemon request", { sessionScope: MACOS_LAUNCH_SCOPE.preLogin }, "pre-login-launch-forbidden"],
  ["folder permission denied", { grantedFolders: [] }, "folder-permission-denied"],
  ["full disk access requested", { fullDiskAccess: true }, "broad-folder-access-forbidden"],
  ["login item permission denied", { loginItemPermission: "denied" }, "login-item-denied"],
  ["unwritable destination", { writable: false }, "permission-denied"],
  ["other account owner", { owner: "other" }, "other-account"],
  ["admin account", { accountType: "admin" }, "standard-user-required"],
  ["company policy block", { policy: "blocked" }, "policy"],
]) {
  test(`preflight blocks ${label} with zero launches and a clear next action`, t => {
    const root = makeScratch(t);
    const { preflight } = makeFixtureWorld(root, { target: "macos-arm64" });
    const blocked = runMacosFixtureLifecycle({
      mode: "fixture",
      fixtureRoot: root,
      preflight: { ...preflight, ...patch },
    });
    assert.equal(blocked.preflightOk, false);
    assert.equal(blocked.reason, expectedReason);
    assert.ok(typeof blocked.next === "string" && blocked.next.length > 0);
    assert.equal(blocked.launches, 0);
    assert.equal(blocked.installed, false);
  });
}

test("disposable fixture lifecycle verifies Apple Silicon and Intel Korean accounts, lock, lid sleep, relogin, stop/resume, and Mobile-only uninstall", t => {
  for (const [target, accountName] of [["macos-arm64", "홍길동"], ["macos-x64", "김 민수"]]) {
    const root = makeScratch(t);
    const { home, otherHome, folder, botDir, preflight } = makeFixtureWorld(root, { target, accountName });
    const result = runMacosFixtureLifecycle({
      mode: "fixture",
      fixtureRoot: root,
      preflight,
      uninstall: true,
    });

    assert.equal(result.supported, false);
    assert.equal(result.liveEnabled, false);
    assert.equal(result.stage, "uninstalled");
    assert.equal(result.uninstalled, true);
    assert.equal(result.preLoginRunning, false);
    assert.equal(result.launches, 3); // initial open + relogin + explicit resume
    assert.equal(result.installedState.installed, true);
    assert.equal(result.installedState.loginItemValid, true);
    assert.deepEqual(result.postUninstallDiff, []);

    const byEvent = new Map(result.events.map(e => [e.event, e]));
    assert.equal(byEvent.get("screen-lock").appRunning, true);
    assert.equal(byEvent.get("lid-close-sleep").reachable, false);
    assert.equal(byEvent.get("lid-open-wake").reachable, true);
    assert.equal(byEvent.get("logout").appRunning, false);
    assert.equal(byEvent.get("logout").preLoginRunning, false);
    assert.equal(byEvent.get("relogin").appRunning, true);
    assert.equal(byEvent.get("relogin").webRunning, true);
    assert.equal(byEvent.get("app-stop").appRunning, false);
    assert.equal(byEvent.get("app-resume").appRunning, true);

    // Existing work, bots, and other user remain completely untouched.
    assert.equal(fs.readFileSync(join(folder, "draft.txt"), "utf8"), "keep-731-korean\n");
    assert.equal(fs.readFileSync(join(botDir, "config.yaml"), "utf8"), "model: local-test\n");
    assert.equal(fs.readFileSync(join(otherHome, "login-item.txt"), "utf8"), "other-user-untouched\n");
    assert.equal(inspectMacosFixtureState({ home, accountName }).installed, false);
  }
});

test("injected failure at every stage rolls back cleanly on empty fixture and restores prior version on upgrade", t => {
  for (const stage of ["prepare", "copy", "switch", "start", "verify"]) {
    const root = makeScratch(t);
    const { preflight } = makeFixtureWorld(root, { target: "macos-arm64", accountName: "홍길동", version: "1.10.0" });
    const res = runMacosFixtureLifecycle({
      mode: "fixture",
      fixtureRoot: root,
      preflight,
      injectFailure: stage,
    });
    assert.equal(res.stage, "rolled-back");
    assert.equal(res.rolledBack, true);
    assert.deepEqual(res.rollbackDiff, []);
    assert.equal(res.reason, `stage-failed-${stage}`);
    assert.equal(res.installed, false);
  }

  // Upgrade 1.9.9 -> 1.10.0 fails at verify: previous 1.9.9 must remain intact.
  const upgradeRoot = makeScratch(t);
  const { home, preflight: v1 } = makeFixtureWorld(upgradeRoot, { target: "macos-x64", accountName: "김 민수", version: "1.9.9" });
  const first = runMacosFixtureLifecycle({ mode: "fixture", fixtureRoot: upgradeRoot, preflight: v1, uninstall: false });
  assert.equal(first.stage, "verified");
  assert.equal(inspectMacosFixtureState({ home, accountName: "김 민수" }).version, "1.9.9");

  const failedUpgrade = runMacosFixtureLifecycle({
    mode: "fixture",
    fixtureRoot: upgradeRoot,
    preflight: { ...v1, pkg: makeSignedPkg("macos-x64", "1.10.0") },
    injectFailure: "verify",
  });
  assert.equal(failedUpgrade.stage, "rolled-back");
  assert.equal(failedUpgrade.rolledBack, true);
  assert.deepEqual(failedUpgrade.rollbackDiff, []);
  const restored = inspectMacosFixtureState({ home, accountName: "김 민수" });
  assert.equal(restored.installed, true);
  assert.equal(restored.version, "1.9.9");
  assert.equal(restored.loginItemValid, true);
});

test("rejects non-fixture mode for lifecycle runner", t => {
  const root = makeScratch(t);
  const { preflight } = makeFixtureWorld(root);
  const res = runMacosFixtureLifecycle({ mode: "live", fixtureRoot: root, preflight });
  assert.equal(res.supported, false);
  assert.equal(res.reason, "fixture-mode-required");
  assert.equal(res.launches, 0);
});

test("refuses a fixture root that contains the real home", t => {
  const root = makeScratch(t);
  const { preflight } = makeFixtureWorld(root);
  const home = join(root, "real-home");
  fs.mkdirSync(home);
  const previous = process.env.HOME;
  process.env.HOME = home;
  t.after(() => { process.env.HOME = previous; });
  assert.throws(() => runMacosFixtureLifecycle({ mode: "fixture", fixtureRoot: root, preflight }),
    /real home or system root/);
});
