import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { catalog, createFixture, differences, snapshot } from "../fixtures/matrix.mjs";
import { createCatalog } from "../catalog.mjs";
import { fixtureRepository, selectFixtureRelease, selectRelease } from "../../../setup/release.mjs";

const latest = "bongdal-pocket-v1.10.0";
const linux = "bongdal-pocket-1.10.0-linux-x86_64.tar.gz";
const other = "https://other.invalid/example/bongdal-pocket";

// Keep a usable older release. A fallback would actually return the wrong archive.
export function releaseFixture() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const pin = publicKey.export({ format: "jwk" }).x;
  const repository = fixtureRepository;
  const files = new Map();
  const reads = [];
  function publish(tag, packages, signer = privateKey, rotations = []) {
    const version = tag.slice("bongdal-pocket-v".length);
    const metadata = createCatalog({ repository, version, packages, rotations, pin }, signer);
    const assets = [];
    for (const [name, bytes] of [
      ...Object.entries(metadata), ...packages.map(file => [file.name, file.bytes]),
    ]) {
      const url = `${repository}/releases/download/${tag}/${name}`;
      files.set(url, bytes);
      assets.push({ name, url });
    }
    return assets;
  }
  const packages = [
    { target: "macos-arm64", name: "bongdal-pocket-1.10.0-macos-arm64.zip", bytes: Buffer.from("mac") },
    { target: "linux-x64", name: linux, bytes: Buffer.from("linux 1.10.0") },
  ];
  const pages = catalog().map((rows, i, all) => ({
    repository, page: i + 1, next: i + 1 === all.length ? null : i + 2,
    releases: rows.map(row => ({ draft: false, prerelease: false, ...row })),
  }));
  pages[0].releases[0].assets = publish("bongdal-pocket-v1.9.9", [{
    target: "linux-x64", name: "bongdal-pocket-1.9.9-linux-x86_64.tar.gz", bytes: Buffer.from("old"),
  }]);
  const top = pages.at(-1).releases[0];
  top.assets = publish(latest, packages);
  const url = name => `${repository}/releases/download/${latest}/${name}`;
  const source = {
    readPage: (_repository, page) => pages[page - 1],
    readAsset(address) {
      reads.push(address);
      return { url: address, bytes: files.get(address) };
    },
  };
  const request = { repository, target: "linux-x64", currentVersion: "1.9.9" };
  const select = () => selectFixtureRelease(request, source, pin);
  return { request, source, pages, files, top, packages, publish, pin, privateKey, url, reads, select };
}

export async function checkLatest() {
  const f = releaseFixture();
  const result = await f.select();
  assert.equal(result.mode, "fixture");
  assert.equal(result.action, "update");
  assert.equal(result.version, "1.10.0");
  assert.equal(result.name, linux);
  assert.deepEqual(result.bytes, Buffer.from("linux 1.10.0"));
  assert.deepEqual(f.reads.sort(), [linux, "SHA256SUMS.txt", "mobile.json", "mobile.json.sig"].map(f.url).sort());
}

export const refusals = [
  ["missing latest file", "asset", f => { f.top.assets = f.top.assets.filter(a => a.name !== linux); }],
  ["unsigned", "asset", f => { f.top.assets = f.top.assets.filter(a => a.name !== "mobile.json.sig"); }],
  ["altered archive", "digest", f => { f.files.get(f.url(linux))[0] ^= 1; }],
  ["altered signature", "signature", f => { f.files.get(f.url("mobile.json.sig"))[0] ^= 1; }],
  ["altered public checksum", "checksums", f => { f.files.get(f.url("SHA256SUMS.txt"))[0] ^= 1; }],
  ["wrong repository", "origin", f => { f.request.repository = other; }],
  ["wrong page origin", "origin", f => { f.pages[2].repository = other; }],
  ["wrong file origin", "origin", f => { f.top.assets.find(a => a.name === linux).url = other; }],
  ["no stable release", "no-stable", f => {
    f.pages[0].releases.shift();
    f.top.draft = true;
  }],
  ["newer installed", "downgrade", f => { f.request.currentVersion = "1.11.0"; }],
  ["last page unavailable", "read", f => {
    f.source.readPage = async (_, page) => {
      if (page === 3) throw new TypeError("offline");
      return f.pages[page - 1];
    };
  }],
];

export async function checkRefusal([, code, change]) {
  const f = releaseFixture();
  change(f);
  await assert.rejects(f.select, { name: "ReleaseError", code });
  assert.equal(f.reads.some(url => url.includes("/bongdal-pocket-v1.9.9/")), false);
}

export async function checkClosed() {
  const f = releaseFixture();
  let contacted = false;
  f.source.readPage = () => { contacted = true; };
  await assert.rejects(() => selectRelease({ ...f.request, pin: f.pin }, f.source),
    { name: "ReleaseError", code: "origin" });
  assert.equal(contacted, false);
  assert.deepEqual(f.reads, []);
}

export async function run(ctx) {
  assert.equal(ctx.mode, "fixture");
  createFixture(ctx, "mobile-older-standard");
  const before = snapshot(ctx.scratch);
  let checks = 0;
  for (const exercise of [checkLatest, checkClosed, ...refusals.map(row => () => checkRefusal(row))]) {
    await exercise();
    assert.deepEqual(differences(before, snapshot(ctx.scratch)), []);
    checks++;
  }
  return { status: "pass", checks };
}
