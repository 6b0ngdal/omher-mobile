import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  WINDOWS_ASSET_TARGET,
  WINDOWS_PRODUCT,
  WindowsPackageError,
  assertNoGlobalFirewall,
  assertSafeFixturePath,
  createWindowsPayloadDigest,
  quoteWindowsCommandPath,
  validateWindowsUserPath,
  verifyWindowsPackage,
} from "./verify.mjs";
import {
  AUTOSTART_ENTRY_NAME,
  createFixtureAutostartStore,
  planWindowsAutostart,
} from "./autostart.mjs";
import { planWindowsIsolationBoundary } from "./isolation.mjs";
import {
  createWindowsFixtureLifecycle,
  diffFingerprints,
  treeFingerprint,
} from "./lifecycle.mjs";

function makeSigner() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const pin = publicKey.export({ format: "jwk" }).x;
  return { pin, privateKey };
}

function makeSignedPackage(signer, overrides = {}) {
  const files = overrides.files ?? {
    "bin/bongdal-pocket.exe": "fixture-win-exe-1.10.0",
    "dist/index.html": "<html>mobile 1.10.0</html>",
    "remote/server.mjs": "// fixture server",
  };
  const product = overrides.product ?? WINDOWS_PRODUCT;
  const target = overrides.target ?? WINDOWS_ASSET_TARGET;
  const arch = overrides.arch ?? "x64";
  const scope = overrides.scope ?? "per-user";
  const version = overrides.version ?? "1.10.0";
  const publisher = overrides.publisher ?? "OMHER Fixture Test Publisher";
  const payloadSha256 = overrides.payloadSha256 ?? createWindowsPayloadDigest(files);
  const signedBody = Buffer.from(JSON.stringify({
    product, target, arch, scope, version, publisher, payloadSha256,
  }), "utf8");
  const signatureValue = sign(null, signedBody, signer.privateKey).toString("base64url");
  return {
    product,
    target,
    arch,
    scope,
    version,
    files,
    payloadSha256,
    signature: {
      algorithm: "ed25519",
      publisher,
      authenticodeStatus: "verified-fixture",
      publicKey: signer.pin,
      value: signatureValue,
      ...(overrides.signature ?? {}),
    },
  };
}

function tempScratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omher-win-pkg-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("Korean and space user paths pass while system scope, traversal, and other-user paths fail", () => {
  const good = validateWindowsUserPath("C:\\Users\\김 철수\\AppData\\Local\\Bongdal Pocket\\current\\bin\\bongdal-pocket.exe", "김 철수");
  assert.equal(good, "C:\\Users\\김 철수\\AppData\\Local\\Bongdal Pocket\\current\\bin\\bongdal-pocket.exe");
  const cmd = quoteWindowsCommandPath(good, ["--user-logon", "--dir", "내 작업"]);
  assert.equal(cmd, '"C:\\Users\\김 철수\\AppData\\Local\\Bongdal Pocket\\current\\bin\\bongdal-pocket.exe" --user-logon --dir "내 작업"');

  for (const [badPath, user, expectedCode] of [
    ["C:\\Program Files\\Bongdal Pocket\\bongdal-pocket.exe", "김 철수", "system-scope-forbidden"],
    ["C:\\ProgramData\\Bongdal Pocket\\bongdal-pocket.exe", "김 철수", "system-scope-forbidden"],
    ["\\\\server\\share\\bongdal-pocket.exe", "김 철수", "non-local-windows-path"],
    ["C:\\Users\\김 철수\\..\\다른사람\\bongdal-pocket.exe", "김 철수", "path-traversal"],
    ["C:\\Users\\다른 사람\\AppData\\Local\\Bongdal Pocket\\bongdal-pocket.exe", "김 철수", "other-user-path"],
    ["C:\\Temp\\Users\\김 철수\\AppData\\Local\\Bongdal Pocket\\bongdal-pocket.exe", "김 철수", "other-user-path"],
    ["C:\\Users\\다른 사람\\Users\\김 철수\\AppData\\Local\\Bongdal Pocket\\bongdal-pocket.exe", "김 철수", "other-user-path"],
    ["C:\\Users\\김 철수\\AppData\\Local\\CON\\bongdal-pocket.exe", "김 철수", "reserved-device-name"],
  ]) {
    assert.throws(() => validateWindowsUserPath(badPath, user), (err) => {
      assert.ok(err instanceof WindowsPackageError);
      assert.equal(err.code, expectedCode);
      return true;
    });
  }
});

test("global firewall rules are rejected while loopback-only passes", () => {
  assert.deepEqual(assertNoGlobalFirewall({ firewallScope: "loopback-only", allowGlobalFirewall: false }), {
    firewallScope: "loopback-only",
    allowGlobalFirewall: false,
  });
  for (const bad of [
    { allowGlobalFirewall: true },
    { firewallScope: "public" },
    { firewallScope: "any" },
    { firewallScope: "domain" },
    { firewallScope: "global" },
  ]) {
    assert.throws(() => assertNoGlobalFirewall(bad), /global-firewall-forbidden/);
  }
});

test("package verification checks Ed25519 signature, digest, publisher, target, scope, and authenticode status", () => {
  const signer = makeSigner();
  const other = makeSigner();
  const trust = { pin: signer.pin, expectedPublisher: "OMHER Fixture Test Publisher" };
  const valid = makeSignedPackage(signer);
  const res = verifyWindowsPackage(valid, trust);
  assert.equal(res.verified, true);
  assert.equal(res.mode, "fixture-offline");
  assert.equal(res.version, "1.10.0");

  const tamperedFiles = makeSignedPackage(signer);
  tamperedFiles.files["bin/bongdal-pocket.exe"] = "tampered-bytes";
  assert.throws(() => verifyWindowsPackage(tamperedFiles, trust), /digest-mismatch/);

  const badSig = makeSignedPackage(signer, { signature: { value: "A".repeat(86) } });
  assert.throws(() => verifyWindowsPackage(badSig, trust), /signature-mismatch/);

  const wrongKey = makeSignedPackage(other);
  assert.throws(() => verifyWindowsPackage(wrongKey, trust), /untrusted-key/);

  const unverifiedAuth = makeSignedPackage(signer, { signature: { authenticodeStatus: "unsigned" } });
  assert.throws(() => verifyWindowsPackage(unverifiedAuth, trust), /authenticode-unverified/);

  const armPkg = makeSignedPackage(signer, { arch: "arm64" });
  assert.throws(() => verifyWindowsPackage(armPkg, trust), /unsupported-arch/);

  const elevatedPkg = makeSignedPackage(signer, { scope: "per-machine" });
  assert.throws(() => verifyWindowsPackage(elevatedPkg, trust), /elevation-required-forbidden/);

  const desktopPkg = makeSignedPackage(signer, { product: "omher-desktop" });
  assert.throws(() => verifyWindowsPackage(desktopPkg, trust), /wrong-product/);
});

test("autostart registers only HKCU user-logon for current user and never modifies other users", (t) => {
  const root = tempScratch(t);
  const store = createFixtureAutostartStore(root);
  store.seedOtherUser("이 영희", { ExistingApp: { hive: "HKCU", command: '"C:\\Users\\이 영희\\App.exe"' } });
  const otherBefore = store.readUser("이 영희");

  const exe = "C:\\Users\\김 철수\\AppData\\Local\\Bongdal Pocket\\current\\bin\\bongdal-pocket.exe";
  const plan = planWindowsAutostart({ user: "김 철수", executablePath: exe, args: ["--user-logon", "--lang", "ko"] });
  assert.equal(plan.hive, "HKCU");
  assert.equal(plan.trigger, "user-logon");
  assert.equal(plan.scope, "current-user");

  const reg = store.register(plan);
  assert.equal(reg.registered, true);
  assert.equal(store.readUser("김 철수")[AUTOSTART_ENTRY_NAME].command, `"${exe}" --user-logon --lang ko`);
  assert.deepEqual(store.readUser("이 영희"), otherBefore);

  assert.throws(() => planWindowsAutostart({ user: "김 철수", executablePath: exe, hive: "HKLM" }), /system-autostart-forbidden/);
  assert.throws(() => planWindowsAutostart({ user: "김 철수", executablePath: exe, trigger: "boot" }), /boot-autostart-forbidden/);
  assert.throws(() => planWindowsAutostart({ user: "김 철수", executablePath: exe, scope: "all-users" }), /other-user-autostart-forbidden/);

  const removed = store.unregister("김 철수");
  assert.equal(removed.removed, true);
  assert.equal(store.readUser("김 철수")[AUTOSTART_ENTRY_NAME], undefined);
  assert.deepEqual(store.readUser("이 영희"), otherBefore);
});

test("isolation boundary explicitly separates read-only and read-write paths and refuses broad mounts or account copy", () => {
  const none = planWindowsIsolationBoundary({ route: "native", user: "김 철수" });
  assert.equal(none.required, false);
  assert.equal(none.mounts.length, 0);

  const isolated = planWindowsIsolationBoundary({
    route: "isolated-linux",
    user: "김 철수",
    guestHome: "/home/bongdal-pocket",
    readOnlyPaths: [
      { windowsPath: "C:\\Users\\김 철수\\AppData\\Roaming\\OMHER Config", guestPath: "/workspace/config-ro" },
    ],
    readWritePaths: [
      { windowsPath: "C:\\Users\\김 철수\\Documents\\내 프로젝트", guestPath: "/workspace/project-rw" },
    ],
  });
  assert.equal(isolated.required, true);
  assert.equal(isolated.copyExistingAccount, false);
  assert.equal(isolated.mounts.length, 2);
  assert.equal(isolated.mounts[0].access, "read-only");
  assert.equal(isolated.mounts[1].access, "read-write");

  assert.throws(() => planWindowsIsolationBoundary({
    route: "isolated-linux",
    user: "김 철수",
    copyExistingAccount: true,
    readWritePaths: [{ windowsPath: "C:\\Users\\김 철수\\Documents\\work", guestPath: "/workspace/work" }],
  }), /account-copy-forbidden/);

  assert.throws(() => planWindowsIsolationBoundary({
    route: "isolated-linux",
    user: "김 철수",
    readWritePaths: [{ windowsPath: "C:\\Users\\김 철수", guestPath: "/workspace/home" }],
  }), /broad-mount-forbidden/);

  assert.throws(() => planWindowsIsolationBoundary({
    route: "isolated-linux",
    user: "김 철수",
    readOnlyPaths: [{ windowsPath: "C:\\Users\\김 철수\\Documents\\work", guestPath: "/workspace/ro" }],
    readWritePaths: [{ windowsPath: "C:\\Users\\김 철수\\Documents\\work\\sub", guestPath: "/workspace/rw" }],
  }), /overlapping-rw-ro-mounts/);

  assert.throws(() => planWindowsIsolationBoundary({
    route: "isolated-linux",
    user: "김 철수",
    readOnlyPaths: [{ windowsPath: "C:\\Users\\김 철수\\Documents\\ro", guestPath: "/workspace/shared" }],
    readWritePaths: [{ windowsPath: "C:\\Users\\김 철수\\Documents\\rw", guestPath: "/workspace/shared/rw" }],
  }), /overlapping-guest-mount/);

  assert.throws(() => planWindowsIsolationBoundary({
    route: "isolated-linux",
    user: "김 철수",
    guestHome: "/home/bongdal-pocket",
    readWritePaths: [{ windowsPath: "C:\\Users\\김 철수\\Documents\\rw", guestPath: "/home/bongdal-pocket/work" }],
  }), /overlapping-guest-home/);
});

test("invalid installFolderName and dot user names are rejected before touching directories", (t) => {
  const root = tempScratch(t);
  for (const badFolder of ["", "   ", ".", "..", "a/b", "a\\b"]) {
    assert.throws(
      () => createWindowsFixtureLifecycle({ fixtureRoot: root, user: "김 철수", installFolderName: badFolder }),
      /invalid-install-folder/,
    );
  }
  for (const badUser of ["", "   ", ".", ".."]) {
    assert.throws(
      () => createWindowsFixtureLifecycle({ fixtureRoot: root, user: badUser }),
      /invalid-user/,
    );
    const store = createFixtureAutostartStore(root);
    assert.throws(() => store.readUser(badUser), /invalid-user/);
  }
});

test("fixture path guard rejects symlinks and escapes outside scratch", (t) => {
  const root = tempScratch(t);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "omher-win-outside-"));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  const link = path.join(root, "escape-link");
  fs.symlinkSync(outside, link);

  assert.throws(() => assertSafeFixturePath(root, path.join(link, "file.txt")), /symlink-forbidden/);
  assert.throws(() => assertSafeFixturePath(root, path.join(outside, "file.txt")), /fixture-escape/);
});

test("fixture lifecycle supports first-run, logoff/logon, sleep/wake, locked-file/permission rollback, and clean uninstall", (t) => {
  const root = tempScratch(t);
  const signer = makeSigner();
  const trust = { pin: signer.pin, expectedPublisher: "OMHER Fixture Test Publisher" };
  let clock = Date.UTC(2026, 11, 18, 0, 0, 0);
  const lifecycle = createWindowsFixtureLifecycle({
    fixtureRoot: root,
    user: "김 철수",
    installFolderName: "Bongdal Pocket",
    now: () => (clock += 1000),
  });

  // Seed other user's autostart and existing user work 731.
  lifecycle.autostart.seedOtherUser("이 영희", { Keep: { hive: "HKCU", command: '"C:\\Users\\이 영희\\Keep.exe"' } });
  const workDir = path.join(lifecycle.userHome, "Documents", "work", "731");
  fs.mkdirSync(workDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(workDir, "draft.txt"), "unfinished work 731", { mode: 0o600 });
  const workBefore = treeFingerprint(workDir, root);
  const otherAutoBefore = lifecycle.autostart.readUser("이 영희");

  const pkg1 = makeSignedPackage(signer, { version: "1.9.9" });
  const pkg2 = makeSignedPackage(signer, {
    version: "1.10.0",
    files: {
      "bin/bongdal-pocket.exe": "fixture-win-exe-1.10.0",
      "dist/index.html": "<html>mobile 1.10.0</html>",
      "remote/server.mjs": "// fixture server 1.10.0",
    },
  });

  // 1) Initial permission denial or stage failure leaves zero footprint (including registry) and reports resumePoint.
  const rootBeforeFirst = treeFingerprint(root, root);
  const deniedFirst = lifecycle.install(pkg1, trust, { denyPermission: true });
  assert.equal(deniedFirst.ok, false);
  assert.equal(deniedFirst.status, "recovered");
  assert.equal(deniedFirst.rolledBack, true);
  assert.equal(deniedFirst.resumePoint.stage, "prepare");
  assert.equal(deniedFirst.resumePoint.reason, "permission-denied");
  assert.equal(fs.existsSync(lifecycle.installDir), false);
  assert.deepEqual(diffFingerprints(rootBeforeFirst, treeFingerprint(root, root)), []);

  const firstVerifyFail = lifecycle.install(pkg1, trust, { failAt: "verify" });
  assert.equal(firstVerifyFail.ok, false);
  assert.equal(firstVerifyFail.rolledBack, true);
  assert.equal(firstVerifyFail.resumePoint.stage, "verify");
  assert.deepEqual(diffFingerprints(rootBeforeFirst, treeFingerprint(root, root)), []);

  // 2) First install succeeds in fixture mode (still supported: false).
  const installed = lifecycle.install(pkg1, trust);
  assert.equal(installed.ok, true);
  assert.equal(installed.version, "1.9.9");
  assert.equal(installed.supported, false);
  assert.equal(installed.liveVerified, false);

  // 3) Logoff stops session (never runs before logon); logon resumes via HKCU Run.
  const off = lifecycle.simulateLogoff();
  assert.equal(off.running, false);
  assert.equal(off.ranBeforeLogon, false);
  const on = lifecycle.simulateLogon();
  assert.equal(on.ok, true);
  assert.equal(on.running, true);
  assert.equal(on.trigger, "user-logon");

  // 4) Sleep pauses and wake restores without replaying uncertain writes.
  const slept = lifecycle.simulateSleep();
  assert.equal(slept.running, false);
  assert.equal(slept.uncertainReplayCount, 0);
  const woke = lifecycle.simulateWake();
  assert.equal(woke.running, true);
  assert.equal(woke.uncertainReplayCount, 0);

  // 5) Locked file during update rolls back completely and reports exact resumePoint.
  const snapBeforeUpdate = treeFingerprint(lifecycle.installDir, root);
  const autoBeforeUpdate = lifecycle.autostart.readUser("김 철수");
  const locked = lifecycle.update(pkg2, trust, {
    allowRestart: true,
    lockedFiles: ["bin/bongdal-pocket.exe"],
  });
  assert.equal(locked.ok, false);
  assert.equal(locked.rolledBack, true);
  assert.equal(locked.resumePoint.stage, "switch");
  assert.equal(locked.resumePoint.reason, "locked-file");
  assert.equal(locked.resumePoint.preservedVersion, "1.9.9");
  assert.deepEqual(diffFingerprints(snapBeforeUpdate, treeFingerprint(lifecycle.installDir, root)), []);
  assert.deepEqual(lifecycle.autostart.readUser("김 철수"), autoBeforeUpdate);

  // 6) Failure at copy, switch, autostart-permission, start, verify all roll back cleanly.
  for (const stage of ["copy", "switch", "autostart-permission", "start", "verify"]) {
    const res = lifecycle.update(pkg2, trust, { allowRestart: true, failAt: stage });
    assert.equal(res.ok, false, stage);
    assert.equal(res.rolledBack, true, stage);
    assert.equal(res.resumePoint.preservedVersion, "1.9.9", stage);
    assert.deepEqual(diffFingerprints(snapBeforeUpdate, treeFingerprint(lifecycle.installDir, root)), [], stage);
    assert.deepEqual(lifecycle.autostart.readUser("김 철수"), autoBeforeUpdate, stage);
  }

  // 7) Uninstall blocks on permission/locked files without damage, then cleanly removes Mobile + HKCU autostart only.
  assert.throws(() => lifecycle.uninstall({ removeUserData: true }), /user-data-removal-forbidden/);
  const deniedUninstall = lifecycle.uninstall({ denyPermission: true });
  assert.equal(deniedUninstall.ok, false);
  assert.equal(deniedUninstall.rolledBack, true);
  assert.equal(deniedUninstall.resumePoint.stage, "uninstall");
  assert.equal(deniedUninstall.resumePoint.reason, "permission-denied");
  assert.equal(lifecycle.readInstallState().version, "1.9.9");

  const lockedUninstall = lifecycle.uninstall({ lockedFiles: ["bin/bongdal-pocket.exe"] });
  assert.equal(lockedUninstall.ok, false);
  assert.equal(lockedUninstall.rolledBack, true);
  assert.equal(lockedUninstall.resumePoint.reason, "locked-file");
  assert.equal(lifecycle.readInstallState().version, "1.9.9");

  lifecycle.autostart.setWriteDenied(true);
  const autoDeniedUninstall = lifecycle.uninstall();
  lifecycle.autostart.setWriteDenied(false);
  assert.equal(autoDeniedUninstall.ok, false);
  assert.equal(autoDeniedUninstall.rolledBack, true);
  assert.equal(autoDeniedUninstall.resumePoint.stage, "uninstall");
  assert.equal(autoDeniedUninstall.resumePoint.reason, "permission-denied");
  assert.equal(lifecycle.readInstallState().version, "1.9.9");

  const removed = lifecycle.uninstall();
  assert.equal(removed.ok, true);
  assert.equal(removed.removed, true);
  assert.equal(removed.autostartRemoved, true);
  assert.equal(fs.existsSync(lifecycle.installDir), false);
  assert.equal(lifecycle.autostart.readUser("김 철수")[AUTOSTART_ENTRY_NAME], undefined);
  assert.deepEqual(diffFingerprints(workBefore, treeFingerprint(workDir, root)), []);
  assert.deepEqual(lifecycle.autostart.readUser("이 영희"), otherAutoBefore);
});
