import { createHash } from "node:crypto";
import { isAbsolute, posix, resolve } from "node:path";

export const MACOS_TARGETS = Object.freeze(["macos-arm64", "macos-x64"]);
export const MACOS_LOGIN_AGENT_LABEL = "ai.omher.mobile.agent";
export const MACOS_LAUNCH_SCOPE = Object.freeze({
  preLogin: "pre-login-daemon",
  postLogin: "post-login-aqua",
});

const ARCH_BY_TARGET = Object.freeze({
  "macos-arm64": "arm64",
  "macos-x64": "x64",
});

const VERSION_RE = /^\d+\.\d+\.\d+$/;
const SHA256_RE = /^[a-f0-9]{64}$/;
const TEAM_ID_RE = /^[A-Z0-9]{10}$/;
const SIGNER_RE = /^Developer ID Application: [^\r\n<>]+ \([A-Z0-9]{10}\)$/;
const FORBIDDEN_BYPASS_KEYS = Object.freeze([
  "bypassGatekeeper",
  "removeQuarantine",
  "stripXattr",
  "disableSpctl",
  "allowUnsigned",
  "ignoreNotarization",
]);
const FORBIDDEN_BYPASS_PATTERNS = [
  /\bxattr\b.*com\.apple\.quarantine/i,
  /\bspctl\b.*--master-disable/i,
  /\bspctl\b.*--add/i,
  /--no-verify-signature/i,
];
const FORBIDDEN_BROAD_FOLDERS = new Set([
  "/",
  "/Users",
  "/Applications",
  "/Library",
  "/System",
]);

function nonEmpty(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function hasControlChars(value) {
  return /[\u0000-\u001f\u007f]/.test(value);
}

function hasTraversal(value) {
  return value.split("/").includes("..");
}

function xmlEscape(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function fail(reason, next) {
  return Object.freeze({ ok: false, reason, next });
}

export function targetArch(target) {
  return ARCH_BY_TARGET[target] ?? null;
}

export function expectedAssetName(target, version) {
  if (!ARCH_BY_TARGET[target] || !VERSION_RE.test(String(version ?? ""))) return null;
  return `bongdal-pocket-${version}-${target}.zip`;
}

export function detectSecurityBypass(input = {}) {
  for (const key of FORBIDDEN_BYPASS_KEYS) {
    if (input[key] === true) return key;
  }
  const commands = Array.isArray(input.commands) ? input.commands : [];
  for (const command of commands) {
    if (typeof command !== "string") continue;
    for (const pattern of FORBIDDEN_BYPASS_PATTERNS) {
      if (pattern.test(command)) return "security-command";
    }
  }
  return null;
}

export function validateScopedFolderAccess({ home, account, requestedFolder, grantedFolders, fullDiskAccess }) {
  if (fullDiskAccess === true) {
    return fail("broad-folder-access-forbidden", "request-single-folder-only");
  }
  if (!nonEmpty(home) || !nonEmpty(account) || !nonEmpty(requestedFolder)) {
    return fail("folder-scope-missing", "choose-single-folder");
  }
  if (hasControlChars(home) || hasControlChars(account) || hasControlChars(requestedFolder)) {
    return fail("invalid-path", "review-path");
  }
  if (hasTraversal(home) || hasTraversal(requestedFolder)) {
    return fail("invalid-path", "review-path");
  }
  const normalizedHome = resolve(home);
  const normalizedFolder = resolve(requestedFolder);
  if (!isAbsolute(home) || !isAbsolute(requestedFolder) ||
      normalizedHome !== home.replace(/\/+$/, "") ||
      normalizedFolder !== requestedFolder.replace(/\/+$/, "")) {
    return fail("invalid-path", "review-path");
  }
  if (FORBIDDEN_BROAD_FOLDERS.has(normalizedFolder) || normalizedFolder === normalizedHome) {
    return fail("broad-folder-access-forbidden", "choose-single-folder");
  }
  const homePrefix = `${normalizedHome}/`;
  if (!normalizedFolder.startsWith(homePrefix)) {
    return fail("folder-outside-user-home", "choose-folder-inside-account");
  }
  const relative = normalizedFolder.slice(homePrefix.length);
  const topSegment = relative.split("/")[0];
  if (["Library", ".ssh", ".gnupg"].includes(topSegment)) {
    return fail("sensitive-folder-forbidden", "choose-workspace-folder");
  }
  if (relative === "Desktop" || relative === "Documents" || relative === "Downloads") {
    return fail("broad-folder-access-forbidden", "choose-specific-subfolder");
  }
  const granted = Array.isArray(grantedFolders) ? grantedFolders : [];
  if (!granted.includes(normalizedFolder)) {
    return fail("folder-permission-denied", "grant-single-folder-access");
  }
  if (granted.length !== 1) {
    return fail("excess-folder-grants", "restrict-to-single-folder");
  }
  return Object.freeze({
    ok: true,
    reason: "scoped-folder-ok",
    next: null,
    folder: normalizedFolder,
    relative,
  });
}

export function validateMacosPackage(pkg, hostArch) {
  if (!pkg || typeof pkg !== "object") {
    return fail("package-missing", "verify-release");
  }
  const bypass = detectSecurityBypass(pkg);
  if (bypass) {
    return fail("security-bypass-forbidden", "use-signed-notarized-package");
  }
  const expectedArch = targetArch(pkg.target);
  if (!expectedArch) {
    return fail("unsupported-target", "show-guide");
  }
  if (hostArch !== expectedArch) {
    return fail("arch-mismatch", `select-${hostArch === "arm64" ? "macos-arm64" : hostArch === "x64" ? "macos-x64" : "matching-chip"}`);
  }
  if (!VERSION_RE.test(String(pkg.version ?? ""))) {
    return fail("invalid-version", "verify-release");
  }
  if (pkg.arch !== expectedArch || pkg.universal === true) {
    return fail("arch-mismatch", `select-${pkg.target}`);
  }
  const assetName = expectedAssetName(pkg.target, pkg.version);
  if (pkg.assetName !== assetName) {
    return fail("asset-mismatch", "verify-release");
  }
  if (!SHA256_RE.test(String(pkg.sha256 ?? ""))) {
    return fail("digest-invalid", "verify-release");
  }
  if (Buffer.isBuffer(pkg.bytes)) {
    const actual = createHash("sha256").update(pkg.bytes).digest("hex");
    if (actual !== pkg.sha256) return fail("digest-mismatch", "redownload-verified-release");
  }

  const sig = pkg.signature;
  if (!sig || sig.signed !== true || sig.valid !== true || sig.hardenedRuntime !== true) {
    return fail("signature-invalid", "verify-developer-signature");
  }
  if (!TEAM_ID_RE.test(String(sig.teamId ?? "")) || !SIGNER_RE.test(String(sig.authority ?? "")) ||
      !sig.authority.endsWith(`(${sig.teamId})`)) {
    return fail("signature-authority-invalid", "verify-developer-signature");
  }

  const distribution = pkg.distribution;
  if (!distribution || distribution.notarized !== true || distribution.stapled !== true ||
      distribution.gatekeeperAccepted !== true || !nonEmpty(distribution.ticketDigest) ||
      !SHA256_RE.test(distribution.ticketDigest)) {
    return fail("distribution-unapproved", "wait-for-notarized-release");
  }

  return Object.freeze({
    ok: true,
    reason: "package-verified",
    next: null,
    target: pkg.target,
    arch: expectedArch,
    version: pkg.version,
    assetName,
    sha256: pkg.sha256,
    teamId: sig.teamId,
  });
}

export function macosUserPaths({ home, account }) {
  if (!nonEmpty(home) || !nonEmpty(account) || !isAbsolute(home) ||
      hasControlChars(home) || hasControlChars(account) || hasTraversal(home)) {
    throw new TypeError("invalid macOS user home");
  }
  const normalizedHome = resolve(home);
  if (normalizedHome !== home.replace(/\/+$/, "")) {
    throw new TypeError("non-canonical macOS user home");
  }
  const appSupport = posix.join(normalizedHome, "Library", "Application Support", "Bongdal Pocket");
  const launchAgentsDir = posix.join(normalizedHome, "Library", "LaunchAgents");
  const launchAgentPlist = posix.join(launchAgentsDir, `${MACOS_LOGIN_AGENT_LABEL}.plist`);
  const logsDir = posix.join(normalizedHome, "Library", "Logs", "Bongdal Pocket");
  return Object.freeze({
    account,
    home: normalizedHome,
    appSupport,
    versionsDir: posix.join(appSupport, "versions"),
    stagingDir: posix.join(appSupport, "staging"),
    currentLink: posix.join(appSupport, "current.json"),
    launchAgentsDir,
    launchAgentPlist,
    logsDir,
  });
}

export function renderLoginItemPlist({ account, home, version, target, appBinary, webEntry, workdir, port }) {
  const arch = targetArch(target);
  if (!arch) throw new TypeError("unsupported macOS target");
  if (!VERSION_RE.test(String(version ?? ""))) throw new TypeError("invalid version");
  if (!nonEmpty(account) || !nonEmpty(appBinary) || !nonEmpty(webEntry) || !nonEmpty(workdir)) {
    throw new TypeError("missing launch item fields");
  }
  if (!Number.isSafeInteger(port) || port < 1024 || port > 65535) {
    throw new TypeError("invalid loopback port");
  }
  const paths = macosUserPaths({ home, account });
  const checkPaths = [appBinary, webEntry, workdir];
  for (const item of checkPaths) {
    if (!isAbsolute(item) || hasControlChars(item) || hasTraversal(item) ||
        !resolve(item).startsWith(`${paths.home}/`)) {
      throw new TypeError("launch path must stay inside user home");
    }
  }
  const xml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "  <key>Label</key>",
    `  <string>${xmlEscape(MACOS_LOGIN_AGENT_LABEL)}</string>`,
    "  <key>LimitLoadToSessionType</key>",
    "  <string>Aqua</string>",
    "  <key>RunAtLoad</key>",
    "  <true/>",
    "  <key>KeepAlive</key>",
    "  <dict>",
    "    <key>SuccessfulExit</key>",
    "    <false/>",
    "  </dict>",
    "  <key>ProgramArguments</key>",
    "  <array>",
    `    <string>${xmlEscape(appBinary)}</string>`,
    "    <string>--mobile-only</string>",
    "    <string>--web-entry</string>",
    `    <string>${xmlEscape(webEntry)}</string>`,
    "  </array>",
    "  <key>WorkingDirectory</key>",
    `  <string>${xmlEscape(workdir)}</string>`,
    "  <key>EnvironmentVariables</key>",
    "  <dict>",
    "    <key>OMHER_MOBILE_ARCH</key>",
    `    <string>${xmlEscape(arch)}</string>`,
    "    <key>OMHER_MOBILE_VERSION</key>",
    `    <string>${xmlEscape(version)}</string>`,
    "    <key>OMHER_MOBILE_BIND</key>",
    `    <string>127.0.0.1:${port}</string>`,
    "    <key>OMHER_MOBILE_SESSION_SCOPE</key>",
    `    <string>${MACOS_LAUNCH_SCOPE.postLogin}</string>`,
    "  </dict>",
    "  <key>StandardOutPath</key>",
    `  <string>${xmlEscape(posix.join(paths.logsDir, "agent.out.log"))}</string>`,
    "  <key>StandardErrorPath</key>",
    `  <string>${xmlEscape(posix.join(paths.logsDir, "agent.err.log"))}</string>`,
    "</dict>",
    "</plist>",
    "",
  ].join("\n");
  return Object.freeze({
    label: MACOS_LOGIN_AGENT_LABEL,
    scope: MACOS_LAUNCH_SCOPE.postLogin,
    plistPath: paths.launchAgentPlist,
    xml,
    sha256: createHash("sha256").update(xml, "utf8").digest("hex"),
  });
}

export function verifyLoginItemPlist(xml, { expectedScope = MACOS_LAUNCH_SCOPE.postLogin, plistPath, home } = {}) {
  if (typeof xml !== "string" || !xml.includes(`<string>${MACOS_LOGIN_AGENT_LABEL}</string>`)) {
    return fail("login-item-invalid", "regenerate-login-item");
  }
  if (expectedScope !== MACOS_LAUNCH_SCOPE.postLogin) {
    return fail("pre-login-launch-forbidden", "use-post-login-user-agent");
  }
  if (!xml.includes("<key>LimitLoadToSessionType</key>\n  <string>Aqua</string>")) {
    return fail("pre-login-launch-forbidden", "require-aqua-session");
  }
  if (xml.includes("<key>UserName</key>") || xml.includes("/Library/LaunchDaemons/")) {
    return fail("system-wide-launch-forbidden", "use-per-user-launch-agent");
  }
  if (plistPath && home) {
    const normalizedHome = resolve(home);
    const expectedPath = posix.join(normalizedHome, "Library", "LaunchAgents", `${MACOS_LOGIN_AGENT_LABEL}.plist`);
    if (resolve(plistPath) !== expectedPath) {
      return fail("login-item-path-outside-user", "use-per-user-launch-agent");
    }
  }
  if (detectSecurityBypass({ commands: [xml] })) {
    return fail("security-bypass-forbidden", "use-signed-notarized-package");
  }
  return Object.freeze({ ok: true, reason: "login-item-verified", next: null, scope: MACOS_LAUNCH_SCOPE.postLogin });
}
