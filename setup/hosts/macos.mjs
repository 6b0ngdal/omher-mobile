import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { hostPlan } from "./contract.mjs";
import {
  MACOS_LAUNCH_SCOPE,
  MACOS_LOGIN_AGENT_LABEL,
  MACOS_TARGETS,
  detectSecurityBypass,
  macosUserPaths,
  renderLoginItemPlist,
  targetArch,
  validateMacosPackage,
  validateScopedFolderAccess,
  verifyLoginItemPlist,
} from "../package/macos/index.mjs";

export const MACOS_LIVE_CAPABILITY = Object.freeze({
  supported: false,
  liveEnabled: false,
  installEnabled: false,
  launchEnabled: false,
  distributionEnabled: false,
  task5HardwareAccepted: false,
  reason: "task-5-live-unverified",
  next: "run-task-5-macos-hardware-probe",
});

const VALID_LIFECYCLE_EVENTS = Object.freeze([
  "screen-lock",
  "screen-unlock",
  "lid-close-sleep",
  "lid-open-wake",
  "logout",
  "relogin",
  "app-stop",
  "app-resume",
]);

function digest(value) {
  return createHash("sha256").update(typeof value === "string" || Buffer.isBuffer(value) ? value : JSON.stringify(value)).digest("hex");
}

function blockedResult(reason, next, extra = {}) {
  return Object.freeze({
    ...MACOS_LIVE_CAPABILITY,
    preflightOk: false,
    route: null,
    reason,
    next,
    launches: 0,
    ...extra,
  });
}

function assertFixtureDir(root) {
  if (typeof root !== "string" || !isAbsolute(root) || resolve(root) !== root) {
    throw new TypeError("fixture root must be canonical absolute path");
  }
  const real = fs.realpathSync(root);
  if (real !== root || !fs.lstatSync(root).isDirectory()) {
    throw new TypeError("fixture root must be an existing real directory");
  }
  const realHome = process.env.HOME ? resolve(process.env.HOME) : null;
  if (root === "/" || root === "/Users" || root === "/root" ||
      (realHome && (root === realHome || realHome.startsWith(`${root}/`)))) {
    throw new TypeError("refusing real home or system root for fixture");
  }
}

function writeAtomic(filePath, content, mode = 0o600) {
  fs.mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${randomUUID()}.tmp`;
  fs.writeFileSync(tmp, content, { flag: "wx", mode });
  try {
    fs.renameSync(tmp, filePath);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function removeEmptyDir(dirPath) {
  if (fs.existsSync(dirPath) && fs.readdirSync(dirPath).length === 0) {
    fs.rmdirSync(dirPath);
  }
}

function snapshotTree(dir) {
  if (!fs.existsSync(dir)) return new Map();
  const entries = new Map();
  function walk(base) {
    for (const name of fs.readdirSync(join(dir, base)).sort()) {
      const rel = base ? `${base}/${name}` : name;
      const full = join(dir, rel);
      const stat = fs.lstatSync(full);
      const mode = stat.mode & 0o7777;
      if (stat.isDirectory()) {
        entries.set(rel, `dir:${mode}`);
        walk(rel);
      } else if (stat.isFile() && stat.nlink === 1) {
        entries.set(rel, `file:${mode}:${digest(fs.readFileSync(full))}`);
      } else {
        throw new TypeError(`unexpected entry in fixture: ${rel}`);
      }
    }
  }
  walk("");
  return entries;
}

function diffTrees(before, after) {
  return [...new Set([...before.keys(), ...after.keys()])]
    .filter(rel => before.get(rel) !== after.get(rel))
    .sort();
}

/**
 * Pure read-only macOS preflight (Apple Silicon and Intel).
 * Never enables live installation, launch, or distribution while Task 5 has
 * no real macOS hardware acceptance.
 */
export function preflightMacos(input = {}) {
  const target = input.target;
  if (!MACOS_TARGETS.includes(target)) {
    return blockedResult("unsupported", "show-guide", { target: target ?? null });
  }

  const bypass = detectSecurityBypass(input);
  if (bypass) {
    return blockedResult("security-bypass-forbidden", "use-signed-notarized-package", { target, bypass });
  }

  const plan = hostPlan({
    target,
    policy: input.policy,
    local: input.local,
    account: input.accountType ?? input.account,
    owner: input.owner,
    desktop: input.desktop,
    existing: input.existing,
    sharedChange: input.sharedChange,
    native: input.native,
    virtualization: input.virtualization,
    consent: input.consent,
    compatibility: input.compatibility,
    reboot: input.reboot,
  });
  if (!plan.route) {
    return blockedResult(plan.reason, plan.reason === "other-account" ? "choose-account" : "review-host-policy", { target });
  }

  if (input.sessionScope === MACOS_LAUNCH_SCOPE.preLogin || input.startBeforeLogin === true) {
    return blockedResult("pre-login-launch-forbidden", "wait-for-user-login", { target });
  }
  if (input.sessionScope !== MACOS_LAUNCH_SCOPE.postLogin) {
    return blockedResult("session-scope-unverified", "confirm-post-login-session", { target });
  }
  if (input.loginItemPermission === "denied") {
    return blockedResult("login-item-denied", "allow-login-item-in-system-settings", { target });
  }

  const pkgCheck = validateMacosPackage(input.pkg, input.hostArch);
  if (!pkgCheck.ok) {
    return blockedResult(pkgCheck.reason, pkgCheck.next, { target });
  }

  const folderCheck = validateScopedFolderAccess({
    home: input.home,
    account: input.accountName,
    requestedFolder: input.requestedFolder,
    grantedFolders: input.grantedFolders,
    fullDiskAccess: input.fullDiskAccess,
  });
  if (!folderCheck.ok) {
    return blockedResult(folderCheck.reason, folderCheck.next, { target });
  }

  if (input.writable !== true || input.canExecute !== true) {
    return blockedResult("permission-denied", "check-folder-and-user-permissions", { target });
  }

  return Object.freeze({
    ...MACOS_LIVE_CAPABILITY,
    preflightOk: true,
    target,
    arch: targetArch(target),
    route: plan.route,
    sessionScope: MACOS_LAUNCH_SCOPE.postLogin,
    folder: folderCheck.folder,
    packageDigest: pkgCheck.sha256,
    launches: 0,
  });
}

/**
 * Real-OS entrypoints remain permanently fail-closed until Task 5 passes on
 * authorized Intel and Apple Silicon hardware.
 */
export function liveInstallMacos() {
  return blockedResult(MACOS_LIVE_CAPABILITY.reason, MACOS_LIVE_CAPABILITY.next, {
    attemptedOperation: "live-install",
  });
}

export function liveLaunchMacos() {
  return blockedResult(MACOS_LIVE_CAPABILITY.reason, MACOS_LIVE_CAPABILITY.next, {
    attemptedOperation: "live-launch",
  });
}

/**
 * Inspect isolated fixture installation state for Task 9 resumption/recovery.
 */
export function inspectMacosFixtureState({ home, accountName }) {
  const paths = macosUserPaths({ home, account: accountName });
  const currentExists = fs.existsSync(paths.currentLink);
  const plistExists = fs.existsSync(paths.launchAgentPlist);
  let current = null;
  if (currentExists) {
    try {
      current = JSON.parse(fs.readFileSync(paths.currentLink, "utf8"));
    } catch {
      current = { corrupt: true };
    }
  }
  const plistXml = plistExists ? fs.readFileSync(paths.launchAgentPlist, "utf8") : null;
  const plistCheck = plistXml
    ? verifyLoginItemPlist(plistXml, { plistPath: paths.launchAgentPlist, home: paths.home })
    : null;
  return Object.freeze({
    installed: Boolean(current && !current.corrupt),
    corrupt: Boolean(current?.corrupt),
    version: current?.version ?? null,
    target: current?.target ?? null,
    loginItemPresent: plistExists,
    loginItemValid: Boolean(plistCheck?.ok),
    loginItemLabel: plistExists ? MACOS_LOGIN_AGENT_LABEL : null,
    paths,
  });
}

function captureInstallBackup(paths) {
  const libraryDir = join(paths.home, "Library");
  const appSupportParent = dirname(paths.appSupport);
  const logsParent = dirname(paths.logsDir);
  return {
    currentRaw: fs.existsSync(paths.currentLink) ? fs.readFileSync(paths.currentLink) : null,
    plistRaw: fs.existsSync(paths.launchAgentPlist) ? fs.readFileSync(paths.launchAgentPlist) : null,
    existingVersions: fs.existsSync(paths.versionsDir)
      ? new Set(fs.readdirSync(paths.versionsDir))
      : new Set(),
    appSupportExisted: fs.existsSync(paths.appSupport),
    appSupportParentExisted: fs.existsSync(appSupportParent),
    launchAgentsExisted: fs.existsSync(paths.launchAgentsDir),
    logsParentExisted: fs.existsSync(logsParent),
    libraryExisted: fs.existsSync(libraryDir),
  };
}

function rollbackInstall(paths, backup, createdVersionDir) {
  const libraryDir = join(paths.home, "Library");
  const appSupportParent = dirname(paths.appSupport);
  const logsParent = dirname(paths.logsDir);
  if (createdVersionDir && fs.existsSync(createdVersionDir)) {
    fs.rmSync(createdVersionDir, { recursive: true, force: true });
  }
  if (fs.existsSync(paths.stagingDir)) {
    fs.rmSync(paths.stagingDir, { recursive: true, force: true });
  }
  if (backup.currentRaw !== null) {
    writeAtomic(paths.currentLink, backup.currentRaw);
  } else {
    fs.rmSync(paths.currentLink, { force: true });
  }
  if (backup.plistRaw !== null) {
    writeAtomic(paths.launchAgentPlist, backup.plistRaw);
  } else {
    fs.rmSync(paths.launchAgentPlist, { force: true });
  }
  if (!backup.appSupportExisted && fs.existsSync(paths.appSupport)) {
    fs.rmSync(paths.appSupport, { recursive: true, force: true });
  }
  if (!backup.appSupportParentExisted) removeEmptyDir(appSupportParent);
  if (!backup.launchAgentsExisted) removeEmptyDir(paths.launchAgentsDir);
  if (!backup.logsParentExisted) removeEmptyDir(logsParent);
  if (!backup.libraryExisted) removeEmptyDir(libraryDir);
}

/**
 * Isolated disposable fixture lifecycle for macOS (Apple Silicon & Intel).
 * Verifies staging, per-user login item, app+web open/stop/resume, lock,
 * clamshell lid-close sleep/wake, logout/relogin, failure rollback, and
 * Mobile-only uninstall without touching any real OS or other accounts.
 */
export function runMacosFixtureLifecycle(options = {}) {
  if (options.mode !== "fixture") {
    return blockedResult("fixture-mode-required", "run-task-5-macos-hardware-probe");
  }
  assertFixtureDir(options.fixtureRoot);

  const check = preflightMacos(options.preflight);
  const paths = (() => {
    try {
      return macosUserPaths({
        home: options.preflight?.home,
        account: options.preflight?.accountName,
      });
    } catch {
      return null;
    }
  })();

  if (!check.preflightOk || !paths) {
    return Object.freeze({
      ...check,
      mode: "fixture",
      stage: "preflight",
      installed: false,
      rolledBack: false,
      launches: 0,
      events: Object.freeze([]),
    });
  }

  const rootPrefix = `${options.fixtureRoot}/`;
  if (!paths.home.startsWith(rootPrefix)) {
    throw new TypeError("user home must stay inside fixtureRoot");
  }

  const beforeTree = snapshotTree(options.fixtureRoot);
  const backup = captureInstallBackup(paths);
  const pkg = options.preflight.pkg;
  const versionDir = join(paths.versionsDir, pkg.version);
  const appBinary = join(versionDir, "Bongdal Pocket.app", "Contents", "MacOS", "bongdal-pocket");
  const webEntry = join(versionDir, "remote", "server.mjs");
  const port = options.port ?? 15881;
  const failAt = options.injectFailure ?? null;
  let createdVersionDir = null;
  let launches = 0;

  try {
    // 1. Prepare staging inside per-user Application Support (never system-wide).
    fs.mkdirSync(paths.stagingDir, { recursive: true, mode: 0o700 });
    if (failAt === "prepare") throw new Error("injected:prepare");

    // 2. Copy verified chip-specific payload into versioned directory.
    const stagedVersion = join(paths.stagingDir, pkg.version);
    fs.mkdirSync(dirname(join(stagedVersion, "Bongdal Pocket.app/Contents/MacOS/bongdal-pocket")), { recursive: true, mode: 0o700 });
    fs.mkdirSync(join(stagedVersion, "remote"), { recursive: true, mode: 0o700 });
    writeAtomic(
      join(stagedVersion, "Bongdal Pocket.app/Contents/MacOS/bongdal-pocket"),
      `#!/bin/sh\n# fixture stub ${pkg.target} ${pkg.version}\n`,
      0o700,
    );
    writeAtomic(
      join(stagedVersion, "remote/server.mjs"),
      `// fixture web entry ${pkg.target} ${pkg.version}\n`,
      0o600,
    );
    writeAtomic(
      join(stagedVersion, "manifest.json"),
      JSON.stringify({
        product: "bongdal-pocket",
        target: pkg.target,
        arch: check.arch,
        version: pkg.version,
        sha256: pkg.sha256,
        teamId: pkg.signature.teamId,
        fixture: true,
      }, null, 2) + "\n",
      0o600,
    );
    if (failAt === "copy") throw new Error("injected:copy");

    // 3. Switch version directory + per-user LaunchAgent plist atomically.
    fs.mkdirSync(paths.versionsDir, { recursive: true, mode: 0o700 });
    if (!fs.existsSync(versionDir)) {
      fs.renameSync(stagedVersion, versionDir);
      createdVersionDir = versionDir;
    } else {
      fs.rmSync(stagedVersion, { recursive: true, force: true });
    }
    fs.rmSync(paths.stagingDir, { recursive: true, force: true });

    const plist = renderLoginItemPlist({
      account: options.preflight.accountName,
      home: paths.home,
      version: pkg.version,
      target: pkg.target,
      appBinary,
      webEntry,
      workdir: check.folder,
      port,
    });
    const plistVerification = verifyLoginItemPlist(plist.xml, {
      expectedScope: MACOS_LAUNCH_SCOPE.postLogin,
      plistPath: plist.plistPath,
      home: paths.home,
    });
    if (!plistVerification.ok) throw new Error(`plist:${plistVerification.reason}`);

    writeAtomic(plist.plistPath, plist.xml, 0o600);
    writeAtomic(paths.currentLink, JSON.stringify({
      version: pkg.version,
      target: pkg.target,
      arch: check.arch,
      account: options.preflight.accountName,
      folder: check.folder,
      plistPath: plist.plistPath,
      plistSha256: plist.sha256,
      scope: MACOS_LAUNCH_SCOPE.postLogin,
    }, null, 2) + "\n", 0o600);
    if (failAt === "switch") throw new Error("injected:switch");

    // 4. Simulate post-login launch (never pre-login) and verify app + web together.
    if (failAt === "start") throw new Error("injected:start");
    launches += 1;
    let bootId = `boot-${pkg.target}-${pkg.version}-1`;
    let appRunning = true;
    let webRunning = true;
    let preLoginRunning = false;
    let reachable = true;
    const events = [];

    const record = (event, note) => events.push(Object.freeze({
      event, appRunning, webRunning, preLoginRunning, reachable, bootId, note,
    }));

    record("initial-open", "post-login-aqua-started");
    if (failAt === "verify") throw new Error("injected:verify");

    // 5. Exercise requested lifecycle transitions (lock, lid-close sleep, relogin, stop/resume).
    const sequence = Array.isArray(options.lifecycleEvents) && options.lifecycleEvents.length
      ? options.lifecycleEvents
      : VALID_LIFECYCLE_EVENTS;
    for (const event of sequence) {
      if (!VALID_LIFECYCLE_EVENTS.includes(event)) {
        throw new TypeError(`unknown lifecycle event: ${event}`);
      }
      if (event === "screen-lock") {
        // Screen lock keeps user Aqua session alive while display is locked.
        record(event, "aqua-session-retained");
      } else if (event === "screen-unlock") {
        record(event, "same-boot-reconnected");
      } else if (event === "lid-close-sleep") {
        // Clamshell sleep pauses reachability until the Mac wakes.
        reachable = false;
        record(event, "sleep-paused-until-wake");
      } else if (event === "lid-open-wake") {
        reachable = true;
        record(event, "wake-restored-same-boot");
      } else if (event === "logout") {
        // Logout stops user Aqua agent; nothing runs pre-login.
        appRunning = false;
        webRunning = false;
        reachable = false;
        preLoginRunning = false;
        record(event, "stopped-before-login-screen");
      } else if (event === "relogin") {
        // Per-user LaunchAgent resumes after user logs back into Aqua session.
        launches += 1;
        bootId = `boot-${pkg.target}-${pkg.version}-${launches}`;
        appRunning = true;
        webRunning = true;
        reachable = true;
        preLoginRunning = false;
        record(event, "post-login-agent-resumed");
      } else if (event === "app-stop") {
        appRunning = false;
        webRunning = false;
        reachable = false;
        record(event, "explicit-stop");
      } else if (event === "app-resume") {
        launches += 1;
        bootId = `boot-${pkg.target}-${pkg.version}-${launches}`;
        appRunning = true;
        webRunning = true;
        reachable = true;
        record(event, "explicit-resume");
      }
    }

    const installedState = inspectMacosFixtureState({
      home: paths.home,
      accountName: options.preflight.accountName,
    });

    // 6. Optional Mobile-only uninstall (never deletes user bots/work/other users).
    let uninstalled = false;
    let postUninstallDiff = null;
    if (options.uninstall === true) {
      fs.rmSync(paths.launchAgentPlist, { force: true });
      fs.rmSync(paths.appSupport, { recursive: true, force: true });
      fs.rmSync(paths.logsDir, { recursive: true, force: true });
      if (!backup.appSupportParentExisted) removeEmptyDir(dirname(paths.appSupport));
      if (!backup.launchAgentsExisted) removeEmptyDir(paths.launchAgentsDir);
      if (!backup.logsParentExisted) removeEmptyDir(dirname(paths.logsDir));
      if (!backup.libraryExisted) removeEmptyDir(join(paths.home, "Library"));
      uninstalled = !fs.existsSync(paths.launchAgentPlist) && !fs.existsSync(paths.appSupport);
      postUninstallDiff = diffTrees(beforeTree, snapshotTree(options.fixtureRoot));
    }

    return Object.freeze({
      ...MACOS_LIVE_CAPABILITY,
      mode: "fixture",
      preflightOk: true,
      target: pkg.target,
      arch: check.arch,
      version: pkg.version,
      stage: uninstalled ? "uninstalled" : "verified",
      installed: !uninstalled,
      uninstalled,
      rolledBack: false,
      launches,
      preLoginRunning: false,
      installedState,
      postUninstallDiff: postUninstallDiff ? Object.freeze(postUninstallDiff) : null,
      events: Object.freeze(events),
    });
  } catch (error) {
    rollbackInstall(paths, backup, createdVersionDir);
    const afterRollback = snapshotTree(options.fixtureRoot);
    const rollbackDiff = diffTrees(beforeTree, afterRollback);
    const reason = error instanceof Error && error.message.startsWith("injected:")
      ? `stage-failed-${error.message.slice("injected:".length)}`
      : "lifecycle-failed";
    return Object.freeze({
      ...MACOS_LIVE_CAPABILITY,
      mode: "fixture",
      preflightOk: true,
      target: pkg.target,
      arch: check.arch,
      version: pkg.version,
      stage: "rolled-back",
      installed: backup.currentRaw !== null,
      uninstalled: false,
      rolledBack: rollbackDiff.length === 0,
      rollbackDiff: Object.freeze(rollbackDiff),
      launches,
      reason,
      next: "inspect-recovery",
      events: Object.freeze([]),
    });
  }
}

/**
 * Compact host adapter descriptor for Task 9 lifecycle integration.
 */
export function createMacosHostAdapter() {
  return Object.freeze({
    id: "macos",
    targets: MACOS_TARGETS,
    capability: MACOS_LIVE_CAPABILITY,
    preflight: preflightMacos,
    inspectFixtureState: inspectMacosFixtureState,
    runFixtureLifecycle: runMacosFixtureLifecycle,
    liveInstall: liveInstallMacos,
    liveLaunch: liveLaunchMacos,
  });
}
