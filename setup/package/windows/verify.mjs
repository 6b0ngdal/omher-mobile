import { createHash, verify as cryptoVerify, createPublicKey } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const WINDOWS_TARGET = "windows-11-x64";
export const WINDOWS_ASSET_TARGET = "windows-x64";
export const WINDOWS_PRODUCT = "bongdal-pocket";

const VERSION_RE = /^\d+\.\d+\.\d+$/;
const SHA256_RE = /^[a-f0-9]{64}$/;
const WIN_DRIVE_RE = /^[A-Za-z]:\\/;
const WIN_RESERVED_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const SYSTEM_SCOPE_RE = /^(?:[A-Za-z]:\\(?:Windows|Program Files(?: \(x86\))?|ProgramData|Users\\Public|Users\\Default)(?:\\|$)|\\\\)/i;
const GLOBAL_FIREWALL_SCOPES = new Set(["any", "public", "private", "domain", "global", "all"]);

export class WindowsPackageError extends Error {
  constructor(code, detail = null) {
    super(code);
    this.name = "WindowsPackageError";
    this.code = code;
    this.detail = detail;
  }
}

export function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function validatePathSegments(rawPath, separator) {
  if (!isNonEmptyString(rawPath) || CONTROL_CHAR_RE.test(rawPath)) {
    throw new WindowsPackageError("invalid-path");
  }
  const trimmed = rawPath.trim();
  const segments = trimmed.split(separator).filter(Boolean);
  if (segments.length === 0) throw new WindowsPackageError("invalid-path");
  for (const seg of segments) {
    if (seg === "." || seg === "..") throw new WindowsPackageError("path-traversal");
    if (WIN_RESERVED_RE.test(seg)) throw new WindowsPackageError("reserved-device-name");
    if (/[<>:"|?*]/.test(seg.replace(/^[A-Za-z]:$/, ""))) {
      throw new WindowsPackageError("invalid-path-characters");
    }
  }
  return trimmed;
}

/**
 * Validate a logical Windows per-user path (supporting Unicode/Korean and spaces).
 * Rejects system-wide locations, UNC paths, traversal, and elevation targets.
 */
export function validateWindowsUserPath(winPath, expectedUser) {
  const cleaned = validatePathSegments(winPath, "\\");
  if (!WIN_DRIVE_RE.test(cleaned)) throw new WindowsPackageError("non-local-windows-path");
  if (SYSTEM_SCOPE_RE.test(cleaned)) throw new WindowsPackageError("system-scope-forbidden");
  if (cleaned.includes("/")) throw new WindowsPackageError("mixed-separators");
  const normalized = cleaned.replace(/\\+$/, "");
  if (isNonEmptyString(expectedUser)) {
    if (/[/\\]|\.\./.test(expectedUser) || CONTROL_CHAR_RE.test(expectedUser)) {
      throw new WindowsPackageError("invalid-user");
    }
    const lowerWithoutDrive = normalized.slice(2).toLowerCase();
    const expectedPrefix = `\\users\\${expectedUser.trim().toLowerCase()}`;
    if (lowerWithoutDrive !== expectedPrefix && !lowerWithoutDrive.startsWith(`${expectedPrefix}\\`)) {
      throw new WindowsPackageError("other-user-path");
    }
  }
  return normalized;
}

/**
 * Safely quote a Windows executable path (with Korean characters or spaces)
 * for per-user Run entries without shell interpolation metacharacters.
 */
export function quoteWindowsCommandPath(winPath, args = []) {
  const safePath = validateWindowsUserPath(winPath);
  if (/[&|<>^%!"`\r\n]/.test(safePath)) throw new WindowsPackageError("unsafe-command-path");
  const quotedArgs = args.map((arg) => {
    if (typeof arg !== "string" || CONTROL_CHAR_RE.test(arg) || /[&|<>^%!"`\r\n]/.test(arg)) {
      throw new WindowsPackageError("unsafe-command-arg");
    }
    return /\s/.test(arg) ? `"${arg}"` : arg;
  });
  return quotedArgs.length ? `"${safePath}" ${quotedArgs.join(" ")}` : `"${safePath}"`;
}

/**
 * Validate a local fixture directory path (POSIX on Linux test hosts, supporting Unicode/Korean and spaces).
 * Refuses symlinks along every existing segment inside rootDir.
 */
export function assertSafeFixturePath(rootDir, targetPath) {
  if (!isNonEmptyString(rootDir) || !isNonEmptyString(targetPath)) {
    throw new WindowsPackageError("invalid-fixture-path");
  }
  if (CONTROL_CHAR_RE.test(targetPath)) throw new WindowsPackageError("invalid-fixture-path");
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(targetPath);
  if (resolvedTarget !== resolvedRoot && !resolvedTarget.startsWith(resolvedRoot + path.sep)) {
    throw new WindowsPackageError("fixture-escape");
  }
  if (!fs.existsSync(resolvedRoot) || fs.realpathSync(resolvedRoot) !== resolvedRoot) {
    throw new WindowsPackageError("unsafe-fixture-root");
  }
  const rel = path.relative(resolvedRoot, resolvedTarget);
  if (!rel) return resolvedTarget;
  let cursor = resolvedRoot;
  for (const part of rel.split(path.sep)) {
    if (!part || part === "." || part === "..") throw new WindowsPackageError("path-traversal");
    cursor = path.join(cursor, part);
    const stat = fs.lstatSync(cursor, { throwIfNoEntry: false });
    if (!stat) break;
    if (stat.isSymbolicLink()) throw new WindowsPackageError("symlink-forbidden");
  }
  return resolvedTarget;
}

export function assertNoGlobalFirewall(networkPolicy = {}) {
  const scope = typeof networkPolicy.firewallScope === "string"
    ? networkPolicy.firewallScope.toLowerCase()
    : "loopback-only";
  if (networkPolicy.allowGlobalFirewall === true || GLOBAL_FIREWALL_SCOPES.has(scope)) {
    throw new WindowsPackageError("global-firewall-forbidden");
  }
  if (scope !== "loopback-only") {
    throw new WindowsPackageError("unsupported-firewall-scope");
  }
  return Object.freeze({ firewallScope: "loopback-only", allowGlobalFirewall: false });
}

function parseEd25519PublicKey(base64urlKey) {
  if (typeof base64urlKey !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(base64urlKey)) {
    throw new WindowsPackageError("invalid-public-key");
  }
  return createPublicKey({ format: "jwk", key: { kty: "OKP", crv: "Ed25519", x: base64urlKey } });
}

export function createWindowsPayloadDigest(files) {
  if (!files || typeof files !== "object" || Array.isArray(files)) {
    throw new WindowsPackageError("invalid-package-files");
  }
  const names = Object.keys(files).sort();
  if (names.length === 0) throw new WindowsPackageError("empty-package");
  const rows = [];
  for (const rel of names) {
    validatePathSegments(rel, "/");
    if (rel.startsWith("/") || rel.includes("\\")) throw new WindowsPackageError("invalid-package-entry");
    const raw = files[rel];
    const buf = Buffer.isBuffer(raw) ? raw : typeof raw === "string" ? Buffer.from(raw, "utf8") : null;
    if (!buf || buf.length === 0) throw new WindowsPackageError("invalid-package-entry");
    rows.push(`${sha256Hex(buf)}  ${rel}`);
  }
  return sha256Hex(Buffer.from(rows.join("\n") + "\n", "utf8"));
}

/**
 * Offline verification of a Windows mobile package descriptor, payload integrity,
 * and detached Ed25519 + Authenticode metadata requirements.
 * Never performs network access or OS execution.
 */
export function verifyWindowsPackage(pkg, trust = {}) {
  if (!pkg || typeof pkg !== "object") throw new WindowsPackageError("invalid-package");
  if (pkg.product !== WINDOWS_PRODUCT) throw new WindowsPackageError("wrong-product");
  if (pkg.target !== WINDOWS_ASSET_TARGET) throw new WindowsPackageError("wrong-target");
  if (typeof pkg.version !== "string" || !VERSION_RE.test(pkg.version)) {
    throw new WindowsPackageError("invalid-version");
  }
  if (pkg.arch !== "x64") throw new WindowsPackageError("unsupported-arch");
  if (pkg.scope !== "per-user") throw new WindowsPackageError("elevation-required-forbidden");

  const expectedDigest = createWindowsPayloadDigest(pkg.files);
  if (typeof pkg.payloadSha256 !== "string" || !SHA256_RE.test(pkg.payloadSha256) ||
      pkg.payloadSha256 !== expectedDigest) {
    throw new WindowsPackageError("digest-mismatch");
  }

  const sig = pkg.signature;
  if (!sig || typeof sig !== "object") throw new WindowsPackageError("missing-signature");
  if (sig.algorithm !== "ed25519") throw new WindowsPackageError("unsupported-signature-algorithm");
  if (!isNonEmptyString(sig.publisher)) throw new WindowsPackageError("missing-publisher");
  if (trust.expectedPublisher && sig.publisher !== trust.expectedPublisher) {
    throw new WindowsPackageError("untrusted-publisher");
  }
  if (sig.authenticodeStatus !== "verified-fixture") {
    throw new WindowsPackageError("authenticode-unverified");
  }
  if (typeof trust.pin !== "string") throw new WindowsPackageError("missing-trust-pin");
  if (sig.publicKey !== trust.pin) throw new WindowsPackageError("untrusted-key");
  if (typeof sig.value !== "string") throw new WindowsPackageError("missing-signature");

  const sigBytes = Buffer.from(sig.value, "base64url");
  if (sigBytes.length !== 64 || sigBytes.toString("base64url") !== sig.value) {
    throw new WindowsPackageError("malformed-signature");
  }
  const signedBody = Buffer.from(JSON.stringify({
    product: pkg.product,
    target: pkg.target,
    arch: pkg.arch,
    scope: pkg.scope,
    version: pkg.version,
    publisher: sig.publisher,
    payloadSha256: pkg.payloadSha256,
  }), "utf8");
  const key = parseEd25519PublicKey(trust.pin);
  if (!cryptoVerify(null, signedBody, key, sigBytes)) {
    throw new WindowsPackageError("signature-mismatch");
  }

  return Object.freeze({
    verified: true,
    mode: "fixture-offline",
    product: pkg.product,
    target: pkg.target,
    version: pkg.version,
    publisher: sig.publisher,
    payloadSha256: expectedDigest,
    fileCount: Object.keys(pkg.files).length,
  });
}
