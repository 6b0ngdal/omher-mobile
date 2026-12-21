import { createHash, createPublicKey, verify } from "node:crypto";

// Only an approved public repository (including owner) and its independently
// pinned Ed25519 public key belong here. Never infer either from the request.
export const official = Object.freeze({
  repository: "https://github.com/6b0ngdal/bongdal-pocket",
  pin: "B9mv_Br0LwItGyWPn5Gmge_na2E_M5lyd4BHnDemhZM",
});
export const fixtureRepository = "https://releases.invalid/fixture/bongdal-pocket";
const product = "bongdal-pocket";
const prefix = `${product}-v`;
const versionPattern = /^\d+\.\d+\.\d+$/;
const targets = new Map([
  ["linux-x64", "linux-x86_64.tar.gz"], ["linux-arm64", "linux-arm64.tar.gz"],
  ["windows-x64", "windows-x64.zip"], ["macos-x64", "macos-x64.zip"], ["macos-arm64", "macos-arm64.zip"],
]);

export class ReleaseError extends Error {
  constructor(code) {
    super(code);
    this.name = "ReleaseError";
    this.code = code;
  }
}

function requireRelease(condition, code) {
  if (!condition) throw new ReleaseError(code);
}

function isVersion(value) {
  return typeof value === "string" && versionPattern.test(value);
}

function compare(a, b) {
  const left = a.split(".").map(BigInt);
  const right = b.split(".").map(BigInt);
  for (let i = 0; i < 3; i++) {
    if (left[i] !== right[i]) return left[i] > right[i] ? 1 : -1;
  }
  return 0;
}

function publicKey(value) {
  requireRelease(typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value) &&
    Buffer.from(value, "base64url").toString("base64url") === value, "rotation");
  return createPublicKey({ format: "jwk", key: { kty: "OKP", crv: "Ed25519", x: value } });
}

// Domain separation prevents a signed inventory from also authorizing a key.
export function rotationMessage(repository, previous, next) {
  requireRelease(repository === fixtureRepository ||
    (official.repository && repository === official.repository), "origin");
  publicKey(previous);
  publicKey(next);
  requireRelease(previous !== next, "rotation");
  return Buffer.from(JSON.stringify(["bongdal-pocket-key-v1", repository, previous, next]));
}

function authorizedKey(manifest, trust) {
  requireRelease(Array.isArray(manifest?.rotations) && manifest.rotations.length <= 64, "rotation");
  let current = trust.pin;
  const seen = new Set([current]);
  for (const step of manifest.rotations) {
    requireRelease(typeof step?.signature === "string" && !seen.has(step.publicKey), "rotation");
    const message = rotationMessage(trust.repository, current, step.publicKey);
    const proof = Buffer.from(step.signature, "base64url");
    requireRelease(proof.length === 64 && proof.toString("base64url") === step.signature &&
      verify(null, message, publicKey(current), proof), "rotation");
    current = step.publicKey;
    seen.add(current);
  }
  requireRelease(current === manifest.publicKey, "rotation");
  return publicKey(current);
}

function checksumTable(manifest, expected) {
  requireRelease(manifest.format === 1 && manifest.product === product &&
    manifest.repository === expected.repository && manifest.version === expected.version, "identity");
  requireRelease(Array.isArray(manifest.files) && manifest.files.length > 0, "asset");
  const seen = new Set();
  const rows = manifest.files.map(file => {
    const suffix = targets.get(file?.target);
    requireRelease(suffix && !seen.has(file.target) && file.name === `${product}-${expected.version}-${suffix}` &&
      typeof file.sha256 === "string" && /^[a-f0-9]{64}$/.test(file.sha256), "asset");
    seen.add(file.target);
    return `${file.sha256}  ${file.name}\n`;
  });
  return Buffer.from(rows.join(""));
}

// The producer shares the wire format, but the consumer never takes its pin
// or the expected product, version, or repository from published metadata.
export function prepareCatalog({ repository, version, files, rotations, publicKey: key, pin }) {
  requireRelease(repository === fixtureRepository ||
    (official.repository && repository === official.repository && pin === official.pin), "origin");
  requireRelease(isVersion(version), "version");
  const manifest = { format: 1, product, repository, version, publicKey: key, rotations, files };
  authorizedKey(manifest, { repository, pin });
  const checksums = checksumTable(manifest, { repository, version });
  return { bytes: Buffer.from(JSON.stringify(manifest)), checksums };
}

async function read(operation) {
  try {
    return await operation();
  } catch (error) {
    // Transport errors may contain private addresses. Do not copy them to progress records.
    if (error instanceof Error) throw new ReleaseError("read");
    throw error;
  }
}

async function latestRelease(repository, source) {
  let best;
  const seen = new Set();
  for (let page = 1; ; page++) {
    const result = await read(() => source.readPage(repository, page));
    requireRelease(result?.repository === repository, "origin");
    requireRelease(result.page === page && Array.isArray(result.releases) &&
      (result.next === null || (result.next === page + 1 && result.releases.length > 0)), "page");
    for (const row of result.releases) {
      requireRelease(typeof row?.tag === "string" && typeof row.draft === "boolean" &&
        typeof row.prerelease === "boolean", "page");
      if (row.draft || row.prerelease || !row.tag.startsWith(prefix)) continue;
      const version = row.tag.slice(prefix.length);
      if (!isVersion(version)) continue;
      const id = version.split(".").map(BigInt).join(".");
      requireRelease(!seen.has(id), "duplicate");
      seen.add(id);
      if (!best || compare(version, best.version) > 0) best = { version, assets: row.assets };
    }
    if (result.next === null) break;
  }
  requireRelease(best, "no-stable");
  return best;
}

function assetReader(repository, release, source) {
  requireRelease(Array.isArray(release.assets), "asset");
  const available = new Map();
  for (const file of release.assets) {
    requireRelease(typeof file?.name === "string" && !available.has(file.name), "asset");
    available.set(file.name, file.url);
  }
  return async name => {
    const url = `${repository}/releases/download/${prefix}${release.version}/${name}`;
    requireRelease(available.has(name), "asset");
    requireRelease(available.get(name) === url, "origin");
    const response = await read(() => source.readAsset(url));
    requireRelease(response?.url === url, "origin");
    requireRelease(Buffer.isBuffer(response.bytes) && response.bytes.length > 0, "asset");
    return Buffer.from(response.bytes);
  };
}

async function signedInventory(asset, trust, version) {
  const bytes = await asset("mobile.json");
  const signature = await asset("mobile.json.sig");
  let manifest;
  try {
    manifest = JSON.parse(bytes.toString("utf8"));
  } catch (error) {
    if (error instanceof SyntaxError) throw new ReleaseError("manifest");
    throw error;
  }
  requireRelease(signature.length === 64 && verify(null, bytes, authorizedKey(manifest, trust), signature), "signature");
  requireRelease(bytes.equals(Buffer.from(JSON.stringify(manifest))), "manifest");
  const expected = checksumTable(manifest, { repository: trust.repository, version });
  requireRelease(expected.equals(await asset("SHA256SUMS.txt")), "checksums");
  return manifest.files;
}

async function select({ repository, target, currentVersion = null }, source, trust) {
  requireRelease(trust.repository && trust.pin, "unconfirmed");
  requireRelease(repository === trust.repository, "origin");
  requireRelease(targets.has(target), "target");
  requireRelease(currentVersion === null || isVersion(currentVersion), "version");
  const release = await latestRelease(repository, source);
  const { version } = release;
  const order = currentVersion === null ? 1 : compare(version, currentVersion);
  requireRelease(order >= 0, "downgrade");
  const asset = assetReader(repository, release, source);
  const files = await signedInventory(asset, trust, version);
  const file = files.find(entry => entry.target === target);
  requireRelease(file, "target");
  const bytes = await asset(file.name);
  requireRelease(createHash("sha256").update(bytes).digest("hex") === file.sha256, "digest");
  const result = { mode: trust === official ? "official" : "fixture", product, version, target,
    name: file.name, sha256: file.sha256 };
  if (order === 0) return { ...result, action: "current" };
  return { ...result, action: currentVersion === null ? "install" : "update", bytes };
}

export function selectRelease(request, source) {
  return select(request, source, official);
}

export function selectFixtureRelease(request, source, pin) {
  return select(request, source, { repository: fixtureRepository, pin });
}
