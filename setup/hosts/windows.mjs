import { hostPlan } from "./contract.mjs";
import {
  WINDOWS_ASSET_TARGET,
  WINDOWS_PRODUCT,
  WINDOWS_TARGET,
  WindowsPackageError,
  assertNoGlobalFirewall,
  validateWindowsUserPath,
  verifyWindowsPackage,
} from "../package/windows/verify.mjs";
import { planWindowsAutostart } from "../package/windows/autostart.mjs";
import { planWindowsIsolationBoundary } from "../package/windows/isolation.mjs";
import { createWindowsFixtureLifecycle } from "../package/windows/lifecycle.mjs";

export const WINDOWS_LIVE_ENABLED = false;
export const WINDOWS_HOST_STATUS = Object.freeze({
  target: WINDOWS_TARGET,
  assetTarget: WINDOWS_ASSET_TARGET,
  product: WINDOWS_PRODUCT,
  supported: false,
  liveEnabled: WINDOWS_LIVE_ENABLED,
  reason: "live-unverified",
});

function stop(reason, next, extra = {}) {
  return Object.freeze({
    ok: false,
    supported: false,
    liveEnabled: false,
    route: null,
    reason,
    next,
    ...extra,
  });
}

/**
 * Offline preflight for Windows 11 x64 standard-user installation.
 * Enforces Task 5 hostPlan contract, per-user boundaries, Korean/space paths,
 * loopback-only firewall policy, logon-only autostart plan, optional isolation
 * read/write mount boundary, and offline package signature verification.
 *
 * Never executes OS binaries, never installs on a real machine, and always
 * returns `supported: false` + `liveEnabled: false` until Task 5 passes on
 * actual Windows hardware.
 */
export function preflightWindows(input = {}) {
  const {
    host = {},
    user,
    installPath,
    executablePath,
    autostart = {},
    networkPolicy = { firewallScope: "loopback-only", allowGlobalFirewall: false },
    isolation = null,
    pkg = null,
    trust = null,
    mode = "fixture",
  } = input;

  if (mode === "live") {
    return stop("live-unverified", "complete-task-5-on-real-windows", {
      mode: "live",
    });
  }
  if (mode !== "fixture") {
    return stop("invalid-mode", "use-fixture-mode");
  }

  if (host.target !== WINDOWS_TARGET) {
    const plan = hostPlan(host);
    return stop(plan.reason === "live-unverified" ? "wrong-host-target" : plan.reason, "show-guide", {
      target: host.target ?? null,
    });
  }
  if (host.elevated === true) {
    return stop("standard-user-required", "use-standard-account");
  }

  const plan = hostPlan(host);
  if (!plan.route) {
    return stop(plan.reason, "resolve-host-block", { target: host.target });
  }

  try {
    const firewall = assertNoGlobalFirewall(networkPolicy);
    const safeInstallPath = validateWindowsUserPath(
      installPath ?? `C:\\Users\\${user ?? ""}\\AppData\\Local\\Bongdal Pocket`,
      user,
    );
    const safeExePath = validateWindowsUserPath(
      executablePath ?? `${safeInstallPath}\\current\\bin\\bongdal-pocket.exe`,
      user,
    );
    const autostartPlan = planWindowsAutostart({
      user,
      executablePath: safeExePath,
      hive: autostart.hive ?? "HKCU",
      trigger: autostart.trigger ?? "user-logon",
      scope: autostart.scope ?? "current-user",
      args: autostart.args ?? ["--user-logon"],
    });
    const isolationBoundary = planWindowsIsolationBoundary({
      route: plan.route,
      user,
      ...(isolation ?? {}),
    });
    const verifiedPackage = pkg ? verifyWindowsPackage(pkg, trust ?? {}) : null;

    return Object.freeze({
      ok: true,
      mode: "fixture",
      target: WINDOWS_TARGET,
      route: plan.route,
      supported: false,
      liveEnabled: false,
      reason: "live-unverified",
      next: "fixture-lifecycle-only",
      user,
      installPath: safeInstallPath,
      executablePath: safeExePath,
      firewall,
      autostart: autostartPlan,
      isolation: isolationBoundary,
      package: verifiedPackage,
    });
  } catch (error) {
    if (error instanceof WindowsPackageError) {
      return stop(error.code, "fix-windows-preflight", { detail: error.detail });
    }
    throw error;
  }
}

/**
 * Task 9 compatible host adapter surface for Windows.
 * Live execution is permanently disabled until Task 5 real-hardware approval.
 */
export function createWindowsAdapter(options = {}) {
  const mode = options.mode ?? "fixture";
  if (mode === "live") {
    return Object.freeze({
      target: WINDOWS_TARGET,
      mode: "live",
      supported: false,
      liveEnabled: false,
      preflight: (input) => preflightWindows({ ...input, mode: "live" }),
      install: () => stop("live-unverified", "complete-task-5-on-real-windows", { mode: "live" }),
      update: () => stop("live-unverified", "complete-task-5-on-real-windows", { mode: "live" }),
      uninstall: () => stop("live-unverified", "complete-task-5-on-real-windows", { mode: "live" }),
    });
  }
  if (mode !== "fixture") {
    throw new WindowsPackageError("invalid-mode");
  }
  const lifecycle = createWindowsFixtureLifecycle(options);
  return Object.freeze({
    target: WINDOWS_TARGET,
    mode: "fixture",
    supported: false,
    liveEnabled: false,
    preflight: (input) => preflightWindows({ ...input, mode: "fixture" }),
    lifecycle,
    install: (pkg, trust, opts) => lifecycle.install(pkg, trust, opts),
    update: (pkg, trust, opts) => lifecycle.update(pkg, trust, opts),
    simulateLogoff: () => lifecycle.simulateLogoff(),
    simulateLogon: () => lifecycle.simulateLogon(),
    simulateSleep: () => lifecycle.simulateSleep(),
    simulateWake: () => lifecycle.simulateWake(),
    uninstall: (opts) => lifecycle.uninstall(opts),
    readInstallState: () => lifecycle.readInstallState(),
    readSessionState: () => lifecycle.readSessionState(),
  });
}

export {
  WINDOWS_ASSET_TARGET,
  WINDOWS_PRODUCT,
  WINDOWS_TARGET,
  WindowsPackageError,
  verifyWindowsPackage,
  planWindowsAutostart,
  planWindowsIsolationBoundary,
  createWindowsFixtureLifecycle,
};
