import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import { createFixture, differences, failureStages, sha256, snapshot } from "../fixtures/matrix.mjs";
import {
  MACOS_LIVE_CAPABILITY,
  createMacosHostAdapter,
  inspectMacosFixtureState,
  liveInstallMacos,
  liveLaunchMacos,
  preflightMacos,
  runMacosFixtureLifecycle,
} from "../../../setup/hosts/macos.mjs";
import {
  MACOS_LAUNCH_SCOPE,
  MACOS_TARGETS,
  expectedAssetName,
  targetArch,
} from "../../../setup/package/macos/index.mjs";

function signedFixturePackage(target, version = "1.10.0") {
  const bytes = Buffer.from(`qa-macos:${target}:${version}`);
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
      teamId: "OMHR123456",
      authority: "Developer ID Application: OMHER QA Fixture (OMHR123456)",
    },
    distribution: {
      notarized: true,
      stapled: true,
      gatekeeperAccepted: true,
      ticketDigest: sha256(`ticket:${target}:${version}`),
    },
  };
}

function buildScenario(ctx, { target, accountName, version = "1.10.0", baseFixtureId = "empty-standard" }) {
  const base = createFixture(ctx, baseFixtureId);
  const home = join(base.dir, "users", accountName);
  const folder = join(home, "Workspace", "731-과제");
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  fs.writeFileSync(join(folder, "canary.txt"), "keep-731\n", { mode: 0o600 });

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
    pkg: signedFixturePackage(target, version),
  };
  return { dir: base.dir, home, folder, preflight };
}

export async function run(ctx) {
  if (ctx?.mode !== "fixture") return { status: "unverified", checks: 1 };
  let checks = 0;

  // 1. Live installation/launch/distribution remain disabled (Task 5 hardware unverified).
  const adapter = createMacosHostAdapter();
  assert.equal(adapter.capability.supported, false);
  assert.equal(MACOS_LIVE_CAPABILITY.installEnabled, false);
  assert.equal(MACOS_LIVE_CAPABILITY.launchEnabled, false);
  assert.equal(MACOS_LIVE_CAPABILITY.distributionEnabled, false);
  assert.equal(liveInstallMacos().reason, "task-5-live-unverified");
  assert.equal(liveLaunchMacos().reason, "task-5-live-unverified");
  checks += 2;

  // 2. Both chips (Apple Silicon & Intel) with Korean accounts:
  //    open -> screen lock/unlock -> lid close sleep/wake -> logout/relogin -> stop/resume -> Mobile-only uninstall.
  const chipAccounts = [
    ["macos-arm64", "홍길동"],
    ["macos-x64", "김 민수"],
  ];
  for (const [index, [target, accountName]] of chipAccounts.entries()) {
    const scenario = buildScenario(ctx, { target, accountName, baseFixtureId: "both-standard" });
    const before = snapshot(scenario.dir);

    const check = preflightMacos(scenario.preflight);
    assert.equal(check.preflightOk, true);
    assert.equal(check.supported, false);
    assert.equal(check.launches, 0);
    assert.deepEqual(differences(before, snapshot(scenario.dir)), []);
    checks++;

    const lifecycle = runMacosFixtureLifecycle({
      mode: "fixture",
      fixtureRoot: scenario.dir,
      preflight: scenario.preflight,
      port: ctx.ports[0] || 15881 + index,
      uninstall: true,
    });
    assert.equal(lifecycle.supported, false);
    assert.equal(lifecycle.stage, "uninstalled");
    assert.equal(lifecycle.uninstalled, true);
    assert.equal(lifecycle.preLoginRunning, false);
    assert.equal(lifecycle.installedState.loginItemValid, true);
    assert.deepEqual(lifecycle.postUninstallDiff, []);
    assert.deepEqual(differences(before, snapshot(scenario.dir)), []);
    assert.equal(inspectMacosFixtureState({ home: scenario.home, accountName }).installed, false);
    checks += 2;
  }

  // 3. Wrong chip, bad signature, missing notarization, permission denial, security bypass,
  //    pre-login launch, and broad folder access: 0 launches, 0 disk changes, clear next action.
  const deniedScenario = buildScenario(ctx, { target: "macos-arm64", accountName: "박지영" });
  const deniedBefore = snapshot(deniedScenario.dir);
  const badCases = [
    [{ hostArch: "x64" }, "arch-mismatch"],
    [{ pkg: { ...signedFixturePackage("macos-arm64"), signature: { signed: true, valid: false, hardenedRuntime: true, teamId: "OMHR123456", authority: "Developer ID Application: OMHER QA Fixture (OMHR123456)" } } }, "signature-invalid"],
    [{ pkg: { ...signedFixturePackage("macos-arm64"), distribution: { notarized: false, stapled: true, gatekeeperAccepted: true, ticketDigest: sha256("t") } } }, "distribution-unapproved"],
    [{ grantedFolders: [] }, "folder-permission-denied"],
    [{ fullDiskAccess: true }, "broad-folder-access-forbidden"],
    [{ removeQuarantine: true }, "security-bypass-forbidden"],
    [{ sessionScope: MACOS_LAUNCH_SCOPE.preLogin }, "pre-login-launch-forbidden"],
    [{ loginItemPermission: "denied" }, "login-item-denied"],
    [{ writable: false }, "permission-denied"],
  ];
  for (const [patch, reason] of badCases) {
    const blocked = runMacosFixtureLifecycle({
      mode: "fixture",
      fixtureRoot: deniedScenario.dir,
      preflight: { ...deniedScenario.preflight, ...patch },
    });
    assert.equal(blocked.preflightOk, false);
    assert.equal(blocked.reason, reason);
    assert.equal(blocked.launches, 0);
    assert.ok(typeof blocked.next === "string" && blocked.next.length > 0);
    assert.deepEqual(differences(deniedBefore, snapshot(deniedScenario.dir)), []);
    checks++;
  }

  // 4. Stage failure rollback across all 5 failureStages (prepare, copy, switch, start, verify)
  //    on empty install AND preserving existing 1.9.9 during failed 1.10.0 upgrade.
  for (const target of MACOS_TARGETS) {
    for (const stage of failureStages) {
      const s = buildScenario(ctx, { target, accountName: "최유진", version: "1.10.0" });
      const before = snapshot(s.dir);
      const res = runMacosFixtureLifecycle({
        mode: "fixture",
        fixtureRoot: s.dir,
        preflight: s.preflight,
        injectFailure: stage,
      });
      assert.equal(res.stage, "rolled-back");
      assert.equal(res.rolledBack, true);
      assert.equal(res.reason, `stage-failed-${stage}`);
      assert.deepEqual(differences(before, snapshot(s.dir)), []);
      checks++;
    }
  }

  const upgrade = buildScenario(ctx, { target: "macos-x64", accountName: "이서준", version: "1.9.9" });
  const installed = runMacosFixtureLifecycle({
    mode: "fixture",
    fixtureRoot: upgrade.dir,
    preflight: upgrade.preflight,
    uninstall: false,
  });
  assert.equal(installed.stage, "verified");
  const stableBeforeUpgrade = snapshot(upgrade.dir);
  const rolledBack = runMacosFixtureLifecycle({
    mode: "fixture",
    fixtureRoot: upgrade.dir,
    preflight: { ...upgrade.preflight, pkg: signedFixturePackage("macos-x64", "1.10.0") },
    injectFailure: "verify",
  });
  assert.equal(rolledBack.stage, "rolled-back");
  assert.equal(rolledBack.rolledBack, true);
  assert.deepEqual(differences(stableBeforeUpgrade, snapshot(upgrade.dir)), []);
  assert.equal(inspectMacosFixtureState({ home: upgrade.home, accountName: "이서준" }).version, "1.9.9");
  checks += 2;

  return { status: "pass", checks };
}
