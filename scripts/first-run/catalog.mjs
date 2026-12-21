import { createHash, createPublicKey, sign } from "node:crypto";
import { prepareCatalog, ReleaseError, rotationMessage } from "../../setup/release.mjs";

function publicPart(privateKey) {
  if (privateKey?.type !== "private" || privateKey.asymmetricKeyType !== "ed25519") {
    throw new ReleaseError("signer");
  }
  return createPublicKey(privateKey).export({ format: "jwk" }).x;
}

// Keep signing material out of the installation path and the returned files.
export function signRotation(repository, previousKey, publicKey) {
  const message = rotationMessage(repository, publicPart(previousKey), publicKey);
  return { publicKey, signature: sign(null, message, previousKey).toString("base64url") };
}

// Return the exact three metadata files for a release. The packaging owner
// supplies the matching archives and decides where to stage the complete set.
export function createCatalog({ repository, version, packages, pin, rotations = [] }, privateKey) {
  if (!Array.isArray(packages)) throw new ReleaseError("asset");
  const files = packages.map(file => {
    if (!Buffer.isBuffer(file?.bytes) || !file.bytes.length) throw new ReleaseError("asset");
    const sha256 = createHash("sha256").update(file.bytes).digest("hex");
    return { target: file.target, name: file.name, sha256 };
  });
  const { bytes, checksums } = prepareCatalog({
    repository, version, files, pin, rotations, publicKey: publicPart(privateKey),
  });
  return {
    "mobile.json": bytes,
    "mobile.json.sig": sign(null, bytes, privateKey),
    "SHA256SUMS.txt": checksums,
  };
}
