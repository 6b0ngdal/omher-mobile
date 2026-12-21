import assert from "node:assert/strict";
import test from "node:test";
import { releaseFixture } from "../../scripts/first-run/cases/release.mjs";
import { verifyLinuxFixture } from "./linux.mjs";

test("signed x64 inventory retains the existing archive name without exposing files or actions", async () => {
  const fixture = releaseFixture();
  for (const target of ["linux-server-x64", "ubuntu-24.04-x64"]) {
    const request = { ...fixture, mode: "fixture", target };
    const release = await verifyLinuxFixture(request);
    assert.equal(release.name, "bongdal-pocket-1.10.0-linux-x86_64.tar.gz");
    assert.match(release.sha256, /^[a-f0-9]{64}$/);
    assert.equal(release.verified, true);
    assert.equal(release.supported, false);
    assert.equal(release.current, false);
    assert.equal("bytes" in release || "action" in release, false);
    assert.equal((await verifyLinuxFixture({ ...request, currentVersion: release.version })).current, true);
    await assert.rejects(verifyLinuxFixture({ ...request, currentVersion: "1.11.0" }), { code: "downgrade" });
  }
});

test("no live or ARM fallback, even when the x64 catalog is available", async () => {
  const fixture = releaseFixture();
  for (const [mode, target] of [
    ["live", "linux-server-x64"], ["fixture", "ubuntu-24.04-arm64"], ["fixture", "linux-server-arm64"],
  ]) {
    const result = await verifyLinuxFixture({ ...fixture, mode, target });
    assert.equal(result.verified, false);
    assert.equal(result.supported, false);
  }
});

test("rejects replaced x64 bytes, without selecting the older signed package", async () => {
  const fixture = releaseFixture();
  fixture.files.set(fixture.url("bongdal-pocket-1.10.0-linux-x86_64.tar.gz"), Buffer.from("changed"));
  await assert.rejects(verifyLinuxFixture({ ...fixture, mode: "fixture", target: "linux-server-x64" }),
    { code: "digest" });
});
