import fs from "node:fs";
import path from "node:path";
import {
  WindowsPackageError,
  assertSafeFixturePath,
  quoteWindowsCommandPath,
  validateWindowsUserPath,
} from "./verify.mjs";

export const AUTOSTART_ENTRY_NAME = "OMHERMobileUserSession";
export const AUTOSTART_HIVE = "HKCU";
export const AUTOSTART_KEY_PATH = "Software\\Microsoft\\Windows\\CurrentVersion\\Run";

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * Pure planner for Windows standard-user logon-only autostart.
 * Strictly forbids machine-wide (HKLM / All Users / boot-time) registration.
 */
export function planWindowsAutostart({
  user,
  executablePath,
  args = ["--user-logon"],
  hive = AUTOSTART_HIVE,
  trigger = "user-logon",
  scope = "current-user",
} = {}) {
  if (!isNonEmptyString(user)) throw new WindowsPackageError("missing-user");
  if (hive !== AUTOSTART_HIVE) throw new WindowsPackageError("system-autostart-forbidden");
  if (trigger !== "user-logon") throw new WindowsPackageError("boot-autostart-forbidden");
  if (scope !== "current-user") throw new WindowsPackageError("other-user-autostart-forbidden");

  const safeExe = validateWindowsUserPath(executablePath, user);
  const command = quoteWindowsCommandPath(safeExe, args);
  return Object.freeze({
    hive: AUTOSTART_HIVE,
    keyPath: AUTOSTART_KEY_PATH,
    entryName: AUTOSTART_ENTRY_NAME,
    scope: "current-user",
    trigger: "user-logon",
    user,
    executablePath: safeExe,
    args: Object.freeze([...args]),
    command,
  });
}

function registryFilePath(fixtureRoot, user) {
  const trimmed = typeof user === "string" ? user.trim() : "";
  if (!trimmed || trimmed === "." || trimmed === ".." || /[/\\]|\.\./.test(trimmed)) {
    throw new WindowsPackageError("invalid-user");
  }
  return assertSafeFixturePath(
    fixtureRoot,
    path.join(fixtureRoot, "registry", "hkcu", trimmed, "run.json"),
  );
}

function readRegistryMap(filePath) {
  if (!fs.existsSync(filePath)) return {};
  const raw = fs.readFileSync(filePath, "utf8");
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new WindowsPackageError("corrupt-autostart-store");
  }
  return parsed;
}

function atomicWriteJson(filePath, value) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", { mode: 0o600, flag: "wx" });
  try {
    fs.renameSync(tmp, filePath);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/**
 * Isolated disposable fixture store modeling per-user HKCU Run entries.
 * Each OS user has a separate file so modifying current user can never touch
 * another user's autostart entries.
 */
export function createFixtureAutostartStore(fixtureRoot, { denyWrite = false } = {}) {
  const safeRoot = assertSafeFixturePath(fixtureRoot, fixtureRoot);
  let writeDenied = denyWrite === true;

  return Object.freeze({
    setWriteDenied(flag) {
      writeDenied = flag === true;
    },
    hasUserStore(user) {
      const file = registryFilePath(safeRoot, user);
      return fs.existsSync(file);
    },
    readUser(user) {
      const file = registryFilePath(safeRoot, user);
      return Object.freeze({ ...readRegistryMap(file) });
    },
    seedOtherUser(otherUser, entries) {
      const file = registryFilePath(safeRoot, otherUser);
      atomicWriteJson(file, entries);
    },
    register(plan) {
      const verified = planWindowsAutostart({
        user: plan?.user,
        executablePath: plan?.executablePath,
        args: plan?.args,
        hive: plan?.hive,
        trigger: plan?.trigger,
        scope: plan?.scope,
      });
      if (writeDenied) throw new WindowsPackageError("permission-denied", "autostart-register");
      const file = registryFilePath(safeRoot, verified.user);
      const current = readRegistryMap(file);
      const previous = current[verified.entryName] ?? null;
      const next = {
        ...current,
        [verified.entryName]: {
          hive: verified.hive,
          keyPath: verified.keyPath,
          trigger: verified.trigger,
          command: verified.command,
        },
      };
      atomicWriteJson(file, next);
      return Object.freeze({ registered: true, previous, entry: next[verified.entryName] });
    },
    unregister(user) {
      if (writeDenied) throw new WindowsPackageError("permission-denied", "autostart-unregister");
      const file = registryFilePath(safeRoot, user);
      const current = readRegistryMap(file);
      const previous = current[AUTOSTART_ENTRY_NAME] ?? null;
      if (!(AUTOSTART_ENTRY_NAME in current)) {
        return Object.freeze({ removed: false, previous: null });
      }
      const next = { ...current };
      delete next[AUTOSTART_ENTRY_NAME];
      atomicWriteJson(file, next);
      return Object.freeze({ removed: true, previous });
    },
    restore(user, previousEntry, { existedBefore = true } = {}) {
      const file = registryFilePath(safeRoot, user);
      const current = readRegistryMap(file);
      const next = { ...current };
      if (previousEntry === null || previousEntry === undefined) {
        delete next[AUTOSTART_ENTRY_NAME];
        if (!existedBefore && Object.keys(next).length === 0) {
          fs.rmSync(file, { force: true });
          const userRegDir = path.dirname(file);
          if (fs.existsSync(userRegDir) && fs.readdirSync(userRegDir).length === 0) {
            fs.rmSync(userRegDir, { recursive: true, force: true });
          }
          return Object.freeze({ restored: true, removedEmptyStore: true });
        }
      } else {
        next[AUTOSTART_ENTRY_NAME] = previousEntry;
      }
      atomicWriteJson(file, next);
      return Object.freeze({ restored: true });
    },
  });
}
