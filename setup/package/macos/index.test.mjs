import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  MACOS_LAUNCH_SCOPE,
  MACOS_LOGIN_AGENT_LABEL,
  MACOS_TARGETS,
  detectSecurityBypass,
  expectedAssetName,
  macosUserPaths,
  renderLoginItemPlist,
  targetArch,
  validateMacosPackage,
  validateScopedFolderAccess,
  verifyLoginItemPlist,
} from "./index.mjs";

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function signedPackage(target = "macos-arm64", version = "1.10.0") {
  const bytes = Buffer.from(`fixture-macos-bundle:${target}:${version}`);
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
      teamId: "ABC1234567",
      authority: "Developer ID Application: OMHER Fixture (ABC1234567)",
    },
    distribution: {
      notarized: true,
      stapled: true,
      gatekeeperAccepted: true,
      ticketDigest: sha256(`ticket:${target}:${version}`),
    },
  };
}

test("accepts signed and notarized chip-specific packages for Apple Silicon and Intel", () => {
  for (const target of MACOS_TARGETS) {
    const pkg = signedPackage(target);
    const result = validateMacosPackage(pkg, targetArch(target));
    assert.equal(result.ok, true);
    assert.equal(result.target, target);
    assert.equal(result.arch, targetArch(target));
    assert.equal(result.assetName, `bongdal-pocket-1.10.0-${target}.zip`);
  }
});

test("rejects wrong chip, universal bundle, tampered bytes, bad signature, or unapproved distribution", () => {
  const armPkg = signedPackage("macos-arm64");
  assert.equal(validateMacosPackage(armPkg, "x64").reason, "arch-mismatch");
  assert.equal(validateMacosPackage(signedPackage("macos-x64"), "arm64").reason, "arch-mismatch");
  assert.equal(validateMacosPackage({ ...armPkg, universal: true }, "arm64").reason, "arch-mismatch");
  assert.equal(validateMacosPackage({ ...armPkg, target: "windows-11-x64" }, "x64").reason, "unsupported-target");
  assert.equal(validateMacosPackage({ ...armPkg, bytes: Buffer.from("tampered") }, "arm64").reason, "digest-mismatch");
  assert.equal(validateMacosPackage({ ...armPkg, assetName: "bongdal-pocket-1.10.0-macos-x64.zip" }, "arm64").reason, "asset-mismatch");
  assert.equal(validateMacosPackage({ ...armPkg, signature: { ...armPkg.signature, valid: false } }, "arm64").reason, "signature-invalid");
  assert.equal(validateMacosPackage({ ...armPkg, signature: { ...armPkg.signature, hardenedRuntime: false } }, "arm64").reason, "signature-invalid");
  assert.equal(validateMacosPackage({ ...armPkg, signature: { ...armPkg.signature, teamId: "WRONG00000" } }, "arm64").reason, "signature-authority-invalid");
  assert.equal(validateMacosPackage({ ...armPkg, distribution: { ...armPkg.distribution, notarized: false } }, "arm64").reason, "distribution-unapproved");
  assert.equal(validateMacosPackage({ ...armPkg, distribution: { ...armPkg.distribution, stapled: false } }, "arm64").reason, "distribution-unapproved");
  assert.equal(validateMacosPackage({ ...armPkg, distribution: { ...armPkg.distribution, gatekeeperAccepted: false } }, "arm64").reason, "distribution-unapproved");
});

test("rejects every security warning or Gatekeeper bypass attempt", () => {
  const armPkg = signedPackage("macos-arm64");
  for (const flag of ["bypassGatekeeper", "removeQuarantine", "stripXattr", "disableSpctl", "allowUnsigned", "ignoreNotarization"]) {
    assert.equal(detectSecurityBypass({ [flag]: true }), flag);
    assert.equal(validateMacosPackage({ ...armPkg, [flag]: true }, "arm64").reason, "security-bypass-forbidden");
  }
  for (const cmd of [
    "xattr -dr com.apple.quarantine /Applications/OMHER.app",
    "spctl --master-disable",
    "codesign --no-verify-signature",
  ]) {
    assert.equal(detectSecurityBypass({ commands: [cmd] }), "security-command");
    assert.equal(validateMacosPackage({ ...armPkg, commands: [cmd] }, "arm64").reason, "security-bypass-forbidden");
  }
});

test("limits folder access strictly to one requested workspace folder inside a Korean user home", () => {
  const home = "/tmp/fixture/Users/홍길동 작업";
  const folder = `${home}/Projects/첫작업`;
  const ok = validateScopedFolderAccess({
    home,
    account: "홍길동 작업",
    requestedFolder: folder,
    grantedFolders: [folder],
    fullDiskAccess: false,
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.folder, folder);

  assert.equal(validateScopedFolderAccess({
    home, account: "홍길동 작업", requestedFolder: folder, grantedFolders: [folder], fullDiskAccess: true,
  }).reason, "broad-folder-access-forbidden");
  assert.equal(validateScopedFolderAccess({
    home, account: "홍길동 작업", requestedFolder: home, grantedFolders: [home],
  }).reason, "broad-folder-access-forbidden");
  assert.equal(validateScopedFolderAccess({
    home, account: "홍길동 작업", requestedFolder: `${home}/Documents`, grantedFolders: [`${home}/Documents`],
  }).reason, "broad-folder-access-forbidden");
  assert.equal(validateScopedFolderAccess({
    home, account: "홍길동 작업", requestedFolder: `${home}/.ssh`, grantedFolders: [`${home}/.ssh`],
  }).reason, "sensitive-folder-forbidden");
  assert.equal(validateScopedFolderAccess({
    home, account: "홍길동 작업", requestedFolder: "/tmp/fixture/Users/다른사용자/work", grantedFolders: ["/tmp/fixture/Users/다른사용자/work"],
  }).reason, "folder-outside-user-home");
  assert.equal(validateScopedFolderAccess({
    home, account: "홍길동 작업", requestedFolder: folder, grantedFolders: [],
  }).reason, "folder-permission-denied");
  assert.equal(validateScopedFolderAccess({
    home, account: "홍길동 작업", requestedFolder: folder, grantedFolders: [folder, `${home}/Projects/둘째`],
  }).reason, "excess-folder-grants");
});

test("renders and verifies per-user post-login Aqua LaunchAgent plist for Korean accounts", () => {
  const home = "/tmp/fixture/Users/김 민수";
  const paths = macosUserPaths({ home, account: "김 민수" });
  const plist = renderLoginItemPlist({
    account: "김 민수",
    home,
    version: "1.10.0",
    target: "macos-arm64",
    appBinary: `${paths.versionsDir}/1.10.0/Bongdal Pocket.app/Contents/MacOS/bongdal-pocket`,
    webEntry: `${paths.versionsDir}/1.10.0/remote/server.mjs`,
    workdir: `${home}/Work/연습`,
    port: 15881,
  });
  assert.equal(plist.label, MACOS_LOGIN_AGENT_LABEL);
  assert.equal(plist.scope, MACOS_LAUNCH_SCOPE.postLogin);
  assert.equal(plist.plistPath, `${home}/Library/LaunchAgents/${MACOS_LOGIN_AGENT_LABEL}.plist`);
  assert.match(plist.xml, /<key>LimitLoadToSessionType<\/key>\n\s*<string>Aqua<\/string>/);
  assert.ok(!plist.xml.includes("/Library/LaunchDaemons/"));

  const verified = verifyLoginItemPlist(plist.xml, { plistPath: plist.plistPath, home });
  assert.equal(verified.ok, true);
  assert.equal(verifyLoginItemPlist(plist.xml, { expectedScope: MACOS_LAUNCH_SCOPE.preLogin }).reason, "pre-login-launch-forbidden");
  assert.equal(verifyLoginItemPlist(plist.xml.replace("Aqua", "LoginWindow")).reason, "pre-login-launch-forbidden");
  assert.equal(verifyLoginItemPlist(plist.xml, { plistPath: "/Library/LaunchDaemons/ai.omher.mobile.agent.plist", home }).reason, "login-item-path-outside-user");
});
