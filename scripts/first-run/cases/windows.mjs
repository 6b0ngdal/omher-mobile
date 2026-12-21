import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  WINDOWS_LIVE_ENABLED,
  createWindowsAdapter,
  preflightWindows,
} from "../../../setup/hosts/windows.mjs";
import {
  createWindowsPayloadDigest,
  verifyWindowsPackage,
} from "../../../setup/package/windows/verify.mjs";
import { AUTOSTART_ENTRY_NAME } from "../../../setup/package/windows/autostart.mjs";
import {
  diffFingerprints,
  treeFingerprint,
} from "../../../setup/package/windows/lifecycle.mjs";
import { failureStages } from "../fixtures/matrix.mjs";

function buildFixturePackages() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const pin = publicKey.export({ format: "jwk" }).x;
  const publisher = "OMHER Fixture Test Publisher";
  const makePkg = (version, extra = {}) => {
    const files = extra.files ?? {
      "bin/bongdal-pocket.exe": `fixture-windows-binary-${version}`,
      "dist/index.html": `<html>bongdal-pocket ${version}</html>`,
      "remote/server.mjs": `// fixture server ${version}`,
    };
    const payloadSha256 = createWindowsPayloadDigest(files);
    const body = Buffer.from(JSON.stringify({
      product: "bongdal-pocket",
      target: "windows-x64",
      arch: "x64",
      scope: "per-user",
      version,
      publisher,
      payloadSha256,
    }), "utf8");
    return {
      product: "bongdal-pocket",
      target: "windows-x64",
      arch: "x64",
      scope: "per-user",
      version,
      files,
      payloadSha256,
      signature: {
        algorithm: "ed25519",
        publisher,
        authenticodeStatus: "verified-fixture",
        publicKey: pin,
        value: sign(null, body, privateKey).toString("base64url"),
        ...(extra.signature ?? {}),
      },
    };
  };
  return {
    trust: { pin, expectedPublisher: publisher },
    v1: makePkg("1.9.9"),
    v2: makePkg("1.10.0"),
    unsigned: makePkg("1.10.0", { signature: { authenticodeStatus: "unsigned" } }),
  };
}

const standardWindowsHost = {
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

export async function run(context) {
  if (context?.mode !== "fixture") {
    return { status: "unverified", checks: 1 };
  }
  assert.equal(WINDOWS_LIVE_ENABLED, false);
  let checks = 0;

  const { trust, v1, v2, unsigned } = buildFixturePackages();
  const user = "김 철수";
  const otherUser = "이 영희";

  // 1. Live mode must stay disabled because Task 5 has no real-OS pass.
  const livePreflight = preflightWindows({ host: standardWindowsHost, user, mode: "live" });
  assert.equal(livePreflight.ok, false);
  assert.equal(livePreflight.supported, false);
  assert.equal(livePreflight.reason, "live-unverified");
  const liveAdapter = createWindowsAdapter({ mode: "live" });
  assert.equal(liveAdapter.install().reason, "live-unverified");
  checks++;

  // 2. Native standard-user preflight with Korean + space path and signed package.
  const nativePre = preflightWindows({
    host: standardWindowsHost,
    user,
    pkg: v1,
    trust,
    mode: "fixture",
  });
  assert.equal(nativePre.ok, true);
  assert.equal(nativePre.route, "native");
  assert.equal(nativePre.supported, false);
  assert.equal(nativePre.autostart.hive, "HKCU");
  assert.equal(nativePre.autostart.trigger, "user-logon");
  assert.equal(nativePre.firewall.firewallScope, "loopback-only");
  checks++;

  // 3. Isolated-linux boundary preflight with explicit RO/RW separation.
  const isoPre = preflightWindows({
    host: {
      ...standardWindowsHost,
      native: "unavailable",
      virtualization: "available",
      consent: "granted",
      compatibility: "ready",
      reboot: "not-needed",
    },
    user,
    pkg: v1,
    trust,
    mode: "fixture",
    isolation: {
      readOnlyPaths: [{ windowsPath: `C:\\Users\\${user}\\AppData\\Local\\OMHER Config`, guestPath: "/workspace/config-ro" }],
      readWritePaths: [{ windowsPath: `C:\\Users\\${user}\\Documents\\작업 731`, guestPath: "/workspace/work-rw" }],
    },
  });
  assert.equal(isoPre.ok, true);
  assert.equal(isoPre.route, "isolated-linux");
  assert.equal(isoPre.supported, false);
  assert.equal(isoPre.isolation.copyExistingAccount, false);
  checks++;

  // 4. Negative preflight guards (elevation, ARM, spoofed user path, global firewall, HKLM, boot, unsigned).
  for (const [input, reason] of [
    [{ host: { ...standardWindowsHost, elevated: true }, user }, "standard-user-required"],
    [{ host: { ...standardWindowsHost, account: "admin" }, user }, "standard-user-required"],
    [{ host: { ...standardWindowsHost, target: "windows-11-arm64" }, user }, "unsupported"],
    [{ host: standardWindowsHost, user, installPath: `C:\\Temp\\Users\\${user}\\AppData\\Local\\Bongdal Pocket` }, "other-user-path"],
    [{ host: standardWindowsHost, user, networkPolicy: { allowGlobalFirewall: true } }, "global-firewall-forbidden"],
    [{ host: standardWindowsHost, user, autostart: { hive: "HKLM" } }, "system-autostart-forbidden"],
    [{ host: standardWindowsHost, user, autostart: { trigger: "boot" } }, "boot-autostart-forbidden"],
    [{ host: standardWindowsHost, user, pkg: unsigned, trust }, "authenticode-unverified"],
  ]) {
    const blocked = preflightWindows({ ...input, mode: "fixture" });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.supported, false);
    assert.equal(blocked.reason, reason);
    checks++;
  }

  // Verify tampered digest is refused offline before any write.
  const tampered = structuredClone(v1);
  tampered.files["bin/bongdal-pocket.exe"] = "tampered";
  assert.throws(() => verifyWindowsPackage(tampered, trust), /digest-mismatch/);
  checks++;

  // 5. Isolated disposable fixture lifecycle inside context.scratch.
  const fixtureRoot = fs.mkdtempSync(path.join(context.scratch, "win-fixture-"));
  let tick = context.now();
  const adapter = createWindowsAdapter({
    mode: "fixture",
    fixtureRoot,
    user,
    installFolderName: "Bongdal Pocket",
    now: () => (tick += 1000),
  });

  // Seed other user's autostart and current user's pre-existing work 731.
  adapter.lifecycle.autostart.seedOtherUser(otherUser, {
    OtherApp: { hive: "HKCU", command: `"C:\\Users\\${otherUser}\\App.exe"` },
  });
  const otherAutoBefore = adapter.lifecycle.autostart.readUser(otherUser);
  const workDir = path.join(adapter.lifecycle.userHome, "Documents", "work", "731");
  fs.mkdirSync(workDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(workDir, "draft.txt"), "unfinished fixture 731", { mode: 0o600 });
  const workBefore = treeFingerprint(workDir, fixtureRoot);

  // Permission denied on initial install rolls back to zero footprint (including registry) with resumePoint.
  const rootBeforeFirst = treeFingerprint(fixtureRoot, fixtureRoot);
  const permDenied = adapter.install(v1, trust, { denyPermission: true });
  assert.equal(permDenied.ok, false);
  assert.equal(permDenied.rolledBack, true);
  assert.equal(permDenied.resumePoint.stage, "prepare");
  assert.equal(permDenied.resumePoint.reason, "permission-denied");
  assert.equal(fs.existsSync(adapter.lifecycle.installDir), false);
  assert.deepEqual(diffFingerprints(rootBeforeFirst, treeFingerprint(fixtureRoot, fixtureRoot)), []);
  checks++;

  // First-run fixture install.
  const firstInstall = adapter.install(v1, trust);
  assert.equal(firstInstall.ok, true);
  assert.equal(firstInstall.supported, false);
  assert.equal(firstInstall.version, "1.9.9");
  assert.ok(adapter.lifecycle.autostart.readUser(user)[AUTOSTART_ENTRY_NAME]);
  assert.deepEqual(adapter.lifecycle.autostart.readUser(otherUser), otherAutoBefore);
  checks++;

  // Logoff -> Logon resume, Sleep -> Wake resume.
  assert.equal(adapter.simulateLogoff().running, false);
  const logon = adapter.simulateLogon();
  assert.equal(logon.ok, true);
  assert.equal(logon.running, true);
  assert.equal(logon.trigger, "user-logon");
  assert.equal(adapter.simulateSleep().running, false);
  const wake = adapter.simulateWake();
  assert.equal(wake.ok, true);
  assert.equal(wake.running, true);
  assert.equal(wake.uncertainReplayCount, 0);
  checks++;

  // Locked running file during update rolls back cleanly and reports resumePoint.
  const beforeUpgradeSnap = treeFingerprint(adapter.lifecycle.installDir, fixtureRoot);
  const beforeUpgradeAuto = adapter.lifecycle.autostart.readUser(user);
  const locked = adapter.update(v2, trust, { allowRestart: true, lockedFiles: ["bin/bongdal-pocket.exe"] });
  assert.equal(locked.ok, false);
  assert.equal(locked.rolledBack, true);
  assert.equal(locked.resumePoint.stage, "switch");
  assert.equal(locked.resumePoint.reason, "locked-file");
  assert.equal(locked.resumePoint.preservedVersion, "1.9.9");
  assert.deepEqual(diffFingerprints(beforeUpgradeSnap, treeFingerprint(adapter.lifecycle.installDir, fixtureRoot)), []);
  assert.deepEqual(adapter.lifecycle.autostart.readUser(user), beforeUpgradeAuto);
  checks++;

  // Every failure stage in matrix.mjs rolls back cleanly.
  for (const stage of failureStages) {
    const failed = adapter.update(v2, trust, { allowRestart: true, failAt: stage });
    assert.equal(failed.ok, false);
    assert.equal(failed.rolledBack, true);
    assert.equal(failed.resumePoint.preservedVersion, "1.9.9");
    assert.deepEqual(diffFingerprints(beforeUpgradeSnap, treeFingerprint(adapter.lifecycle.installDir, fixtureRoot)), []);
    assert.deepEqual(adapter.lifecycle.autostart.readUser(user), beforeUpgradeAuto);
    checks++;
  }

  // Successful upgrade in fixture mode, then clean uninstall leaving user work and other user untouched.
  const upgraded = adapter.update(v2, trust, { allowRestart: true });
  assert.equal(upgraded.ok, true);
  assert.equal(upgraded.version, "1.10.0");
  assert.equal(upgraded.supported, false);
  checks++;

  const removed = adapter.uninstall();
  assert.equal(removed.ok, true);
  assert.equal(removed.removed, true);
  assert.equal(removed.autostartRemoved, true);
  assert.equal(fs.existsSync(adapter.lifecycle.installDir), false);
  assert.equal(adapter.lifecycle.autostart.readUser(user)[AUTOSTART_ENTRY_NAME], undefined);
  assert.deepEqual(diffFingerprints(workBefore, treeFingerprint(workDir, fixtureRoot)), []);
  assert.deepEqual(adapter.lifecycle.autostart.readUser(otherUser), otherAutoBefore);
  checks++;

  return { status: "pass", checks };
}
