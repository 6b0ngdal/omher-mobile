import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign, verify } from "node:crypto";
import { test } from "node:test";
import {
  checkClosed, checkLatest, checkRefusal, refusals, releaseFixture,
} from "../scripts/first-run/cases/release.mjs";
import { createCatalog, signRotation } from "../scripts/first-run/catalog.mjs";
import { selectFixtureRelease } from "./release.mjs";

test("read all pages, skip Desktop/drafts/previews, fetch only signed 1.10.0 for Linux x64", checkLatest);
test("the public entry refuses caller-supplied trust before contacting a source", checkClosed);
for (const row of refusals) test(`stop without fallback: ${row[0]}`, () => checkRefusal(row));

test("fresh install chooses the requested chip and returns independent verified bytes", async () => {
  const f = releaseFixture();
  f.request.currentVersion = null;
  f.request.target = "macos-arm64";
  const result = await f.select();
  assert.equal(result.action, "install");
  assert.equal(result.name, "bongdal-pocket-1.10.0-macos-arm64.zip");
  assert.equal(result.sha256, createHash("sha256").update("mac").digest("hex"));
  f.files.get(f.url(result.name)).fill(0);
  assert.deepEqual(result.bytes, Buffer.from("mac"));
});

test("same version gives no bytes to install", async () => {
  const f = releaseFixture();
  f.request.currentVersion = "1.10.0";
  const result = await f.select();
  assert.equal(result.action, "current");
  assert.equal(result.bytes, undefined);
});

test("a later stable version wins even beyond integer precision and out of page order", async () => {
  const f = releaseFixture();
  const version = "1.9007199254740993.0";
  const tag = `bongdal-pocket-v${version}`;
  const assets = f.publish(tag, [{
    target: "linux-x64", name: `bongdal-pocket-${version}-linux-x86_64.tar.gz`, bytes: Buffer.from("new"),
  }]);
  const release = { tag, assets, draft: false, prerelease: false };
  f.pages[0].releases.push(release, { ...release, tag: "bongdal-pocket-v1.9007199254740992.0" });
  for (const suffix of ["-rc.1", "+build", ".1", "\n"]) {
    f.pages[2].releases.push({ ...release, tag: `bongdal-pocket-v9.0.0${suffix}` });
  }
  assert.equal((await f.select()).version, version);
});

function rewrite(f, change, key = f.privateKey) {
  const data = JSON.parse(f.files.get(f.url("mobile.json")));
  change(data);
  const bytes = Buffer.from(JSON.stringify(data));
  f.files.set(f.url("mobile.json"), bytes);
  f.files.set(f.url("mobile.json.sig"), sign(null, bytes, key));
}

for (const row of [
  ["page gap", "page", f => { f.pages[0].next = 3; }],
  ["pagination cycle", "page", f => { f.pages[2].next = 1; }],
  ["unknown continuation", "page", f => { delete f.pages[0].next; }],
  ["missing release flags", "page", f => { delete f.top.draft; }],
  ["duplicate stable", "duplicate", f => { f.pages[0].releases.push(f.top); }],
  ["duplicate asset", "asset", f => { f.top.assets.push(f.top.assets[0]); }],
  ["unsupported target", "target", f => { f.request.target = "windows-arm64"; }],
  ["missing target", "target", f => { f.request.target = "linux-arm64"; }],
  ["unknown installed version", "version", f => { f.request.currentVersion = "current"; }],
  ["other version URL", "origin", f => { f.top.assets[0].url = f.pages[0].releases[0].assets[0].url; }],
  ["redirected response", "origin", f => {
    f.source.readAsset = url => ({ url: `${url}?redirect`, bytes: f.files.get(url) });
  }],
  ["failed asset read", "read", f => { f.source.readAsset = () => Promise.reject(new TypeError("offline")); }],
  ["unsigned manifest change", "signature", f => {
    const data = f.files.get(f.url("mobile.json"));
    f.files.set(f.url("mobile.json"), Buffer.from(data.toString().replace("1.10.0", "1.11.0")));
  }],
  ["signed wrong product", "identity", f => rewrite(f, m => { m.product = "omher"; })],
  ["signed wrong version", "identity", f => rewrite(f, m => { m.version = "1.9.9"; })],
  ["signed wrong repository", "identity", f => rewrite(f, m => { m.repository += "-dev"; })],
  ["signed wrong file", "asset", f => rewrite(f, m => { m.files[1].name = "../omher"; })],
  ["signed duplicate target", "asset", f => rewrite(f, m => { m.files.push(m.files[1]); })],
  ["replaced package and public checksum together", "checksums", f => {
    const name = f.packages[1].name;
    const replacement = Buffer.from("replacement");
    const sums = f.files.get(f.url("SHA256SUMS.txt")).toString();
    const hash = bytes => createHash("sha256").update(bytes).digest("hex");
    f.files.set(f.url("SHA256SUMS.txt"), Buffer.from(sums.replace(hash(f.files.get(f.url(name))), hash(replacement))));
    f.files.set(f.url(name), replacement);
  }],
]) test(`reject ${row[0]}`, () => checkRefusal(row));

test("catalog emits Linux sha256sum format and a detached Ed25519 signature over the exact manifest", () => {
  const f = releaseFixture();
  const file = f.packages[1];
  const out = createCatalog({
    repository: f.request.repository, version: "1.10.0", packages: [file], pin: f.pin,
  }, f.privateKey);
  const checksum = createHash("sha256").update(file.bytes).digest("hex");
  assert.equal(out["SHA256SUMS.txt"].toString(), `${checksum}  ${file.name}\n`);
  assert.equal(JSON.parse(out["mobile.json"]).publicKey, f.pin);
  assert.equal(verify(null, out["mobile.json"], f.privateKey, out["mobile.json.sig"]), true);
});

const publicPart = pair => pair.publicKey.export({ format: "jwk" }).x;
function rotate(f) {
  const middle = generateKeyPairSync("ed25519");
  const end = generateKeyPairSync("ed25519");
  const rotations = [
    signRotation(f.request.repository, f.privateKey, publicPart(middle)),
    signRotation(f.request.repository, middle.privateKey, publicPart(end)),
  ];
  f.top.assets = f.publish(f.top.tag, f.packages, end.privateKey, rotations);
  return end.privateKey;
}

test("two successive key changes verify back to the original pin", async () => {
  const f = releaseFixture();
  rotate(f);
  assert.deepEqual((await f.select()).bytes, Buffer.from("linux 1.10.0"));
});

for (const [label, change] of [
  ["missing predecessor", m => m.rotations.shift()],
  ["wrong order", m => m.rotations.reverse()],
  ["invalid authorization", m => { m.rotations[0].signature = m.rotations[1].signature; }],
  ["cycle", m => m.rotations.push(m.rotations[0])],
]) {
  test(`reject a re-signed chain with ${label}`, async () => {
    const f = releaseFixture();
    const key = rotate(f);
    rewrite(f, change, key);
    await assert.rejects(f.select, { name: "ReleaseError", code: "rotation" });
  });
}

test("a self-signed replacement cannot authorize itself or be published under the original pin", async () => {
  const f = releaseFixture();
  const other = generateKeyPairSync("ed25519");
  assert.throws(() => f.publish(f.top.tag, f.packages, other.privateKey), { code: "rotation" });
  rewrite(f, m => { m.publicKey = publicPart(other); }, other.privateKey);
  await assert.rejects(f.select, { name: "ReleaseError", code: "rotation" });
});

test("a fixture signing key cannot make another repository eligible", async () => {
  const f = releaseFixture();
  f.request.repository += "-fork";
  await assert.rejects(() => selectFixtureRelease(f.request, f.source, f.pin), { code: "origin" });
  assert.throws(() => f.publish(f.top.tag, [{ ...f.packages[1], name: "omher-1.10.0-linux-x64.AppImage" }]),
    { code: "asset" });
});
