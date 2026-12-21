import { WindowsPackageError, validateWindowsUserPath } from "./verify.mjs";

const LINUX_SAFE_PATH_RE = /^\/[A-Za-z0-9._\-\uAC00-\uD7A3 ]+(?:\/[A-Za-z0-9._\-\uAC00-\uD7A3 ]+)*$/;
const FORBIDDEN_WINDOWS_MOUNT_RE = /^(?:[A-Za-z]:\\?|[A-Za-z]:\\Users|[A-Za-z]:\\Users\\[^\\]+)$/i;

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function validateGuestPath(guestPath) {
  if (!isNonEmptyString(guestPath) || !LINUX_SAFE_PATH_RE.test(guestPath)) {
    throw new WindowsPackageError("invalid-isolation-guest-path");
  }
  if (guestPath.split("/").some((part) => part === "." || part === "..")) {
    throw new WindowsPackageError("path-traversal");
  }
  if (!guestPath.startsWith("/home/") && !guestPath.startsWith("/workspace/")) {
    throw new WindowsPackageError("isolation-guest-path-outside-user-boundary");
  }
  return guestPath;
}

function pathsOverlapWindows(a, b) {
  const left = a.toLowerCase();
  const right = b.toLowerCase();
  return left === right || left.startsWith(`${right}\\`) || right.startsWith(`${left}\\`);
}

function pathsOverlapPosix(a, b) {
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

/**
 * Build and validate explicit read-only / read-write path boundaries when
 * Task 5's contract routes Windows through `isolated-linux`.
 * Never copies accounts, never mounts drive roots or whole user profiles,
 * and strictly separates read-only inspection mounts from writable work folders.
 */
export function planWindowsIsolationBoundary({
  route,
  user,
  guestHome = "/home/bongdal-pocket",
  readOnlyPaths = [],
  readWritePaths = [],
  copyExistingAccount = false,
} = {}) {
  if (route !== "isolated-linux") {
    return Object.freeze({
      required: false,
      route: route ?? null,
      guestHome: null,
      mounts: Object.freeze([]),
      copyExistingAccount: false,
    });
  }
  if (!isNonEmptyString(user)) throw new WindowsPackageError("missing-user");
  if (copyExistingAccount !== false) {
    throw new WindowsPackageError("account-copy-forbidden");
  }
  const safeGuestHome = validateGuestPath(guestHome);
  if (!Array.isArray(readOnlyPaths) || !Array.isArray(readWritePaths)) {
    throw new WindowsPackageError("invalid-isolation-mounts");
  }
  if (readWritePaths.length === 0) {
    throw new WindowsPackageError("workspace-mount-required");
  }

  const normalizedRO = readOnlyPaths.map((entry, idx) => {
    if (typeof entry?.windowsPath === "string" && FORBIDDEN_WINDOWS_MOUNT_RE.test(entry.windowsPath.trim().replace(/\\+$/, ""))) {
      throw new WindowsPackageError("broad-mount-forbidden");
    }
    const winPath = validateWindowsUserPath(entry?.windowsPath, user);
    const guestPath = validateGuestPath(entry?.guestPath ?? `/workspace/ro-${idx}`);
    return Object.freeze({ windowsPath: winPath, guestPath, access: "read-only" });
  });

  const normalizedRW = readWritePaths.map((entry, idx) => {
    if (typeof entry?.windowsPath === "string" && FORBIDDEN_WINDOWS_MOUNT_RE.test(entry.windowsPath.trim().replace(/\\+$/, ""))) {
      throw new WindowsPackageError("broad-mount-forbidden");
    }
    const winPath = validateWindowsUserPath(entry?.windowsPath, user);
    const guestPath = validateGuestPath(entry?.guestPath ?? `/workspace/rw-${idx}`);
    return Object.freeze({ windowsPath: winPath, guestPath, access: "read-write" });
  });

  for (const ro of normalizedRO) {
    for (const rw of normalizedRW) {
      if (pathsOverlapWindows(ro.windowsPath, rw.windowsPath)) {
        throw new WindowsPackageError("overlapping-rw-ro-mounts");
      }
      if (pathsOverlapPosix(ro.guestPath, rw.guestPath)) {
        throw new WindowsPackageError("overlapping-guest-mount");
      }
    }
  }

  const mounts = [...normalizedRO, ...normalizedRW];
  for (let i = 0; i < mounts.length; i++) {
    if (pathsOverlapPosix(mounts[i].guestPath, safeGuestHome)) {
      throw new WindowsPackageError("overlapping-guest-home");
    }
    for (let j = i + 1; j < mounts.length; j++) {
      if (pathsOverlapPosix(mounts[i].guestPath, mounts[j].guestPath)) {
        throw new WindowsPackageError("overlapping-guest-mount");
      }
    }
  }

  return Object.freeze({
    required: true,
    route: "isolated-linux",
    guestHome: safeGuestHome,
    copyExistingAccount: false,
    mounts: Object.freeze(mounts),
    summary: Object.freeze({
      readOnlyCount: normalizedRO.length,
      readWriteCount: normalizedRW.length,
    }),
  });
}
