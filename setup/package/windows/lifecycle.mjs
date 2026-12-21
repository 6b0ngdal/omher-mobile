import fs from "node:fs";
import path from "node:path";
import {
  WindowsPackageError,
  assertNoGlobalFirewall,
  assertSafeFixturePath,
  sha256Hex,
  validateWindowsUserPath,
  verifyWindowsPackage,
} from "./verify.mjs";
import {
  createFixtureAutostartStore,
  planWindowsAutostart,
} from "./autostart.mjs";
import { planWindowsIsolationBoundary } from "./isolation.mjs";

const VERSION_RE = /^\d+\.\d+\.\d+$/;

function compareVersion(a, b) {
  const left = a.split(".").map(BigInt);
  const right = b.split(".").map(BigInt);
  for (let i = 0; i < 3; i++) {
    if (left[i] !== right[i]) return left[i] > right[i] ? 1 : -1;
  }
  return 0;
}

function copyTree(src, dst, rootBoundary) {
  const safeSrc = assertSafeFixturePath(rootBoundary, src);
  const safeDst = assertSafeFixturePath(rootBoundary, dst);
  fs.mkdirSync(safeDst, { recursive: true, mode: 0o700 });
  for (const name of fs.readdirSync(safeSrc).sort()) {
    const from = path.join(safeSrc, name);
    const to = path.join(safeDst, name);
    const stat = fs.lstatSync(from);
    if (stat.isSymbolicLink()) throw new WindowsPackageError("symlink-forbidden");
    if (stat.isDirectory()) {
      copyTree(from, to, rootBoundary);
    } else if (stat.isFile()) {
      fs.copyFileSync(from, to);
      fs.chmodSync(to, stat.mode & 0o777);
    } else {
      throw new WindowsPackageError("unexpected-fixture-entry");
    }
  }
}

function writePackageFiles(targetDir, files, rootBoundary) {
  const safeTarget = assertSafeFixturePath(rootBoundary, targetDir);
  fs.mkdirSync(safeTarget, { recursive: true, mode: 0o700 });
  for (const rel of Object.keys(files).sort()) {
    const dest = assertSafeFixturePath(rootBoundary, path.join(safeTarget, rel));
    fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
    const raw = files[rel];
    const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw, "utf8");
    fs.writeFileSync(dest, buf, { mode: 0o600, flag: "wx" });
  }
}

function readJsonIfExists(filePath) {
  if (!fs.existsSync(filePath)) return null;
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function writeJsonAtomic(filePath, data, rootBoundary) {
  const safe = assertSafeFixturePath(rootBoundary, filePath);
  fs.mkdirSync(path.dirname(safe), { recursive: true, mode: 0o700 });
  const tmp = `${safe}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600, flag: "wx" });
  try {
    fs.renameSync(tmp, safe);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

export function treeFingerprint(dir, rootBoundary) {
  const safe = assertSafeFixturePath(rootBoundary, dir);
  const entries = new Map();
  if (!fs.existsSync(safe)) return entries;
  function walk(relBase) {
    const current = relBase ? path.join(safe, relBase) : safe;
    for (const name of fs.readdirSync(current).sort()) {
      const rel = relBase ? `${relBase}/${name}` : name;
      const full = path.join(safe, rel);
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink()) throw new WindowsPackageError("symlink-forbidden");
      if (stat.isDirectory()) {
        entries.set(rel, `dir:${stat.mode & 0o777}`);
        walk(rel);
      } else if (stat.isFile()) {
        entries.set(rel, `file:${stat.mode & 0o777}:${sha256Hex(fs.readFileSync(full))}`);
      } else {
        throw new WindowsPackageError("unexpected-fixture-entry");
      }
    }
  }
  walk("");
  return entries;
}

export function diffFingerprints(before, after) {
  return [...new Set([...before.keys(), ...after.keys()])]
    .filter((key) => before.get(key) !== after.get(key))
    .sort();
}

/**
 * Isolated disposable fixture lifecycle for Windows standard-user mobile sessions.
 * Strictly offline and local to `fixtureRoot`: never launches real Windows binaries,
 * never writes to OS registries, and never claims live OS support.
 */
export function createWindowsFixtureLifecycle({
  fixtureRoot,
  user = "김 철수",
  logicalDrive = "C:",
  installFolderName = "Bongdal Pocket",
  route = "native",
  isolation = null,
  networkPolicy = { firewallScope: "loopback-only", allowGlobalFirewall: false },
  now = () => Date.UTC(2026, 11, 18),
} = {}) {
  const safeRoot = assertSafeFixturePath(fixtureRoot, fixtureRoot);
  const trimmedUser = typeof user === "string" ? user.trim() : "";
  if (!trimmedUser || trimmedUser === "." || trimmedUser === ".." || /[/\\]|\.\./.test(trimmedUser)) {
    throw new WindowsPackageError("invalid-user");
  }
  const trimmedFolder = typeof installFolderName === "string" ? installFolderName.trim() : "";
  if (!trimmedFolder || trimmedFolder === "." || trimmedFolder === ".." || /[/\\]|\.\./.test(trimmedFolder)) {
    throw new WindowsPackageError("invalid-install-folder");
  }
  const logicalInstallDir = validateWindowsUserPath(
    `${logicalDrive}\\Users\\${trimmedUser}\\AppData\\Local\\${trimmedFolder}`,
    trimmedUser,
  );
  const logicalExePath = validateWindowsUserPath(
    `${logicalInstallDir}\\current\\bin\\bongdal-pocket.exe`,
    trimmedUser,
  );
  const firewall = assertNoGlobalFirewall(networkPolicy);
  const isolationBoundary = planWindowsIsolationBoundary({
    route,
    user: trimmedUser,
    ...(isolation ?? {}),
  });

  const userHome = assertSafeFixturePath(safeRoot, path.join(safeRoot, "users", trimmedUser));
  const installDir = assertSafeFixturePath(
    safeRoot,
    path.join(userHome, "AppData", "Local", trimmedFolder),
  );
  const currentDir = path.join(installDir, "current");
  const stagingDir = path.join(installDir, "staging");
  const backupDir = path.join(installDir, "backup");
  const stateFile = path.join(installDir, "install-state.json");
  const sessionFile = path.join(installDir, "session-state.json");
  const autostart = createFixtureAutostartStore(safeRoot);

  fs.mkdirSync(userHome, { recursive: true, mode: 0o700 });

  function readInstallState() {
    return readJsonIfExists(stateFile);
  }

  function readSessionState() {
    return readJsonIfExists(sessionFile) ?? {
      loggedIn: false,
      awake: true,
      running: false,
      appRunning: false,
      webRunning: false,
      version: null,
      sessionId: null,
      uncertainReplayCount: 0,
      history: [],
    };
  }

  function saveSessionState(next) {
    if (!fs.existsSync(installDir)) return;
    writeJsonAtomic(sessionFile, next, safeRoot);
  }

  function applyInstallOrUpdate(pkg, trust, options = {}) {
    const {
      allowRestart = false,
      failAt = null,
      lockedFiles = [],
      denyPermission = false,
      otherUserReadOnly = true,
    } = options;
    if (otherUserReadOnly !== true) {
      throw new WindowsPackageError("other-user-write-forbidden");
    }

    const verified = verifyWindowsPackage(pkg, trust);
    const existing = readInstallState();
    const isUpdate = existing !== null && existing.installed === true;

    if (isUpdate) {
      if (!VERSION_RE.test(existing.version)) {
        throw new WindowsPackageError("corrupt-install-state");
      }
      const cmp = compareVersion(verified.version, existing.version);
      if (cmp < 0) {
        return Object.freeze({
          ok: false,
          status: "blocked",
          stage: "prepare",
          reason: "downgrade-forbidden",
          resumePoint: { stage: "prepare", action: "keep-version", version: existing.version },
          rolledBack: false,
          supported: false,
        });
      }
      if (cmp === 0 && !options.reinstallSame) {
        return Object.freeze({
          ok: true,
          status: "current",
          stage: "verify",
          action: "noop",
          version: existing.version,
          supported: false,
        });
      }
      if (!allowRestart) {
        return Object.freeze({
          ok: false,
          status: "user",
          stage: "prepare",
          reason: "restart-consent-required",
          resumePoint: { stage: "prepare", action: "confirm-restart", targetVersion: verified.version },
          rolledBack: false,
          supported: false,
        });
      }
    }

    const hadInstallDir = fs.existsSync(installDir);
    const hadLocalDir = fs.existsSync(path.dirname(installDir));
    const hadAppDataDir = fs.existsSync(path.dirname(path.dirname(installDir)));
    const hadAutostartFile = autostart.hasUserStore(user);
    const prevAutostart = autostart.readUser(user).OMHERMobileUserSession ?? null;
    const prevSession = readSessionState();
    const hadCurrent = fs.existsSync(currentDir);

    const rollback = (stage, reason, nextAction) => {
      fs.rmSync(stagingDir, { recursive: true, force: true });
      if (fs.existsSync(backupDir)) {
        fs.rmSync(currentDir, { recursive: true, force: true });
        fs.renameSync(backupDir, currentDir);
      } else if (!hadCurrent && fs.existsSync(currentDir)) {
        fs.rmSync(currentDir, { recursive: true, force: true });
      }
      if (existing) {
        writeJsonAtomic(stateFile, existing, safeRoot);
      } else {
        fs.rmSync(stateFile, { force: true });
      }
      if (hadInstallDir && fs.existsSync(installDir)) {
        if (prevSession.version !== null || prevSession.history.length > 0) {
          saveSessionState(prevSession);
        } else {
          fs.rmSync(sessionFile, { force: true });
        }
      }
      autostart.setWriteDenied(false);
      autostart.restore(user, prevAutostart, { existedBefore: hadAutostartFile });
      if (!hadInstallDir && fs.existsSync(installDir) && fs.readdirSync(installDir).length === 0) {
        fs.rmSync(installDir, { recursive: true, force: true });
      }
      const localDir = path.dirname(installDir);
      if (!hadLocalDir && fs.existsSync(localDir) && fs.readdirSync(localDir).length === 0) {
        fs.rmSync(localDir, { recursive: true, force: true });
      }
      const appDataDir = path.dirname(localDir);
      if (!hadAppDataDir && fs.existsSync(appDataDir) && fs.readdirSync(appDataDir).length === 0) {
        fs.rmSync(appDataDir, { recursive: true, force: true });
      }
      return Object.freeze({
        ok: false,
        status: "recovered",
        stage,
        reason,
        rolledBack: true,
        resumePoint: Object.freeze({
          stage,
          reason,
          next: nextAction,
          targetVersion: verified.version,
          preservedVersion: existing?.version ?? null,
        }),
        supported: false,
      });
    };

    try {
      // Stage 1: prepare
      if (denyPermission || failAt === "prepare") {
        const reason = denyPermission ? "permission-denied" : "prepare-failed";
        return rollback("prepare", reason, denyPermission ? "check-permission" : "retry-prepare");
      }
      fs.mkdirSync(installDir, { recursive: true, mode: 0o700 });
      fs.rmSync(stagingDir, { recursive: true, force: true });
      fs.rmSync(backupDir, { recursive: true, force: true });

      // Stage 2: copy into staging
      if (failAt === "copy") {
        writePackageFiles(stagingDir, { "partial.tmp": "incomplete" }, safeRoot);
        return rollback("copy", "copy-failed", "retry-copy");
      }
      writePackageFiles(stagingDir, pkg.files, safeRoot);

      // Stage 3: switch (check locked running files before/during swap)
      if (hadCurrent) {
        if (Array.isArray(lockedFiles) && lockedFiles.length > 0) {
          return rollback("switch", "locked-file", "close-running-app-and-retry");
        }
        copyTree(currentDir, backupDir, safeRoot);
        if (failAt === "switch") {
          fs.rmSync(currentDir, { recursive: true, force: true });
          return rollback("switch", "switch-failed", "retry-switch");
        }
        fs.rmSync(currentDir, { recursive: true, force: true });
      } else if (failAt === "switch") {
        return rollback("switch", "switch-failed", "retry-switch");
      }
      fs.renameSync(stagingDir, currentDir);

      // Stage 4: start (autostart registration + simulated user-logon session start)
      const autostartPlan = planWindowsAutostart({
        user,
        executablePath: logicalExePath,
        hive: "HKCU",
        trigger: "user-logon",
        scope: "current-user",
      });
      if (failAt === "autostart-permission") {
        autostart.setWriteDenied(true);
      }
      try {
        autostart.register(autostartPlan);
      } catch (err) {
        const code = err instanceof WindowsPackageError ? err.code : "autostart-failed";
        return rollback("start", code, "check-permission");
      }
      if (failAt === "start") {
        return rollback("start", "start-failed", "retry-start");
      }

      // Stage 5: verify
      if (failAt === "verify") {
        return rollback("verify", "verify-failed", "recheck-readiness");
      }

      const installedRecord = {
        installed: true,
        mode: "fixture-offline",
        product: verified.product,
        target: verified.target,
        version: verified.version,
        payloadSha256: verified.payloadSha256,
        publisher: verified.publisher,
        user,
        logicalInstallDir,
        logicalExePath,
        firewall,
        isolation: isolationBoundary,
        updatedAt: now(),
      };
      writeJsonAtomic(stateFile, installedRecord, safeRoot);
      fs.rmSync(backupDir, { recursive: true, force: true });

      const nextSession = {
        loggedIn: true,
        awake: true,
        running: true,
        appRunning: true,
        webRunning: true,
        version: verified.version,
        sessionId: `win-fixture-${verified.version}-${now()}`,
        uncertainReplayCount: 0,
        history: [...prevSession.history, { event: isUpdate ? "update" : "install", at: now(), version: verified.version }],
      };
      saveSessionState(nextSession);

      return Object.freeze({
        ok: true,
        status: "verified",
        stage: "verify",
        action: isUpdate ? "updated" : "installed",
        version: verified.version,
        logicalInstallDir,
        autostart: autostartPlan,
        isolation: isolationBoundary,
        firewall,
        rolledBack: false,
        supported: false,
        liveVerified: false,
      });
    } finally {
      autostart.setWriteDenied(false);
    }
  }

  function simulateLogoff() {
    const state = readInstallState();
    if (!state?.installed) return Object.freeze({ ok: false, reason: "not-installed" });
    const prev = readSessionState();
    const next = {
      ...prev,
      loggedIn: false,
      running: false,
      appRunning: false,
      webRunning: false,
      history: [...prev.history, { event: "logoff", at: now() }],
    };
    saveSessionState(next);
    return Object.freeze({ ok: true, running: false, loggedIn: false, ranBeforeLogon: false });
  }

  function simulateLogon() {
    const state = readInstallState();
    if (!state?.installed) return Object.freeze({ ok: false, reason: "not-installed" });
    const entry = autostart.readUser(user).OMHERMobileUserSession ?? null;
    if (!entry || entry.trigger !== "user-logon" || entry.hive !== "HKCU") {
      return Object.freeze({ ok: false, reason: "autostart-missing", running: false });
    }
    const prev = readSessionState();
    const next = {
      ...prev,
      loggedIn: true,
      awake: true,
      running: true,
      appRunning: true,
      webRunning: true,
      sessionId: `win-fixture-logon-${state.version}-${now()}`,
      history: [...prev.history, { event: "logon-resume", at: now(), command: entry.command }],
    };
    saveSessionState(next);
    return Object.freeze({
      ok: true,
      running: true,
      appRunning: true,
      webRunning: true,
      loggedIn: true,
      trigger: entry.trigger,
      version: state.version,
    });
  }

  function simulateSleep() {
    const state = readInstallState();
    if (!state?.installed) return Object.freeze({ ok: false, reason: "not-installed" });
    const prev = readSessionState();
    if (!prev.loggedIn) return Object.freeze({ ok: false, reason: "not-logged-in" });
    const next = {
      ...prev,
      awake: false,
      running: false,
      appRunning: false,
      webRunning: false,
      history: [...prev.history, { event: "sleep", at: now() }],
    };
    saveSessionState(next);
    return Object.freeze({ ok: true, awake: false, running: false, uncertainReplayCount: next.uncertainReplayCount });
  }

  function simulateWake() {
    const state = readInstallState();
    if (!state?.installed) return Object.freeze({ ok: false, reason: "not-installed" });
    const prev = readSessionState();
    if (!prev.loggedIn) return Object.freeze({ ok: false, reason: "not-logged-in" });
    const next = {
      ...prev,
      awake: true,
      running: true,
      appRunning: true,
      webRunning: true,
      history: [...prev.history, { event: "wake-resume", at: now() }],
    };
    saveSessionState(next);
    return Object.freeze({
      ok: true,
      awake: true,
      running: true,
      appRunning: true,
      webRunning: true,
      sessionId: prev.sessionId,
      uncertainReplayCount: next.uncertainReplayCount,
    });
  }

  function uninstall({ removeUserData = false, denyPermission = false, lockedFiles = [] } = {}) {
    if (removeUserData === true) {
      throw new WindowsPackageError("user-data-removal-forbidden");
    }
    const existing = readInstallState();
    if (!existing?.installed) {
      return Object.freeze({ ok: true, removed: false, reason: "already-absent" });
    }
    if (denyPermission) {
      return Object.freeze({
        ok: false,
        status: "recovered",
        stage: "uninstall",
        reason: "permission-denied",
        rolledBack: true,
        resumePoint: Object.freeze({
          stage: "uninstall",
          reason: "permission-denied",
          next: "check-permission",
          preservedVersion: existing.version,
        }),
        supported: false,
      });
    }
    if (Array.isArray(lockedFiles) && lockedFiles.length > 0) {
      return Object.freeze({
        ok: false,
        status: "recovered",
        stage: "uninstall",
        reason: "locked-file",
        rolledBack: true,
        resumePoint: Object.freeze({
          stage: "uninstall",
          reason: "locked-file",
          next: "close-running-app-and-retry",
          preservedVersion: existing.version,
        }),
        supported: false,
      });
    }
    let autoRes;
    try {
      autoRes = autostart.unregister(trimmedUser);
    } catch (err) {
      const reason = err instanceof WindowsPackageError ? err.code : "autostart-unregister-failed";
      return Object.freeze({
        ok: false,
        status: "recovered",
        stage: "uninstall",
        reason,
        rolledBack: true,
        resumePoint: Object.freeze({
          stage: "uninstall",
          reason,
          next: "check-permission",
          preservedVersion: existing.version,
        }),
        supported: false,
      });
    }
    fs.rmSync(installDir, { recursive: true, force: true });
    return Object.freeze({
      ok: true,
      removed: true,
      autostartRemoved: autoRes.removed,
      preservedUserData: true,
      supported: false,
    });
  }

  return Object.freeze({
    user,
    userHome,
    installDir,
    logicalInstallDir,
    logicalExePath,
    autostart,
    firewall,
    isolationBoundary,
    readInstallState,
    readSessionState,
    install: (pkg, trust, options = {}) => applyInstallOrUpdate(pkg, trust, options),
    update: (pkg, trust, options = {}) => applyInstallOrUpdate(pkg, trust, options),
    simulateLogoff,
    simulateLogon,
    simulateSleep,
    simulateWake,
    uninstall,
  });
}
