// Sign a locally rehearsed Linux archive. Supply the private key on stdin.
import { readFileSync, writeFileSync } from "node:fs";
import { createPrivateKey, createPublicKey, sign, verify } from "node:crypto";
import { join } from "node:path";
import assert from "node:assert/strict";
import { official } from "../setup/release.mjs";
import { createCatalog } from "./first-run/catalog.mjs";

const dir = process.argv[2];
assert.ok(dir && process.argv.length === 3, "Usage: node scripts/sign-release.mjs DIR < PRIVATE_KEY");
const { name, version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url)));
const archive = name + "-" + version + "-linux-x86_64.tar.gz";
const key = createPrivateKey(readFileSync(0));
const pub = createPublicKey(readFileSync(new URL("./release-key.pem", import.meta.url)));
assert.equal(pub.export({ format: "jwk" }).x, official.pin);
const files = createCatalog({
  ...official, version, packages: [{ target: "linux-x64", name: archive, bytes: readFileSync(join(dir, archive)) }],
}, key);
const sums = files["SHA256SUMS.txt"];
assert.ok(sums.equals(readFileSync(join(dir, "SHA256SUMS.txt"))), "Archive differs from build checksums");
assert.ok(verify(null, files["mobile.json"], pub, files["mobile.json.sig"]));
delete files["SHA256SUMS.txt"];
files["SHA256SUMS.txt.sig"] = sign(null, sums, key);
for (const [file, bytes] of Object.entries(files)) writeFileSync(join(dir, file), bytes, { flag: "wx" });
