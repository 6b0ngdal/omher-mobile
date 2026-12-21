import assert from "node:assert/strict";
import { sign } from "node:crypto";
import fs from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { sha256, snapshot, targetsB } from "../fixtures/matrix.mjs";
import { bundle, scenario } from "./lifecycle.mjs";
import { releaseFixture } from "./release.mjs";

// One temporary catalog, five assets for six hosts (Ubuntu and the server
// share x64). These are inert lifecycle inputs, not native builds. For the
// separate archive drill publish ONLY the Linux file we actually checked.
function candidate(version, platforms, archive) {
  const { pin, source, publish, pages, files, privateKey } = releaseFixture();
  const packages = new Map();
  const hosts = new Map();
  for (const platform of platforms) {
    const { pkg } = bundle(platform, version);
    if (archive) {
      assert.equal(pkg.target, "linux-x64");
      assert.equal(pkg.assetName, archive.name);
      pkg.bytes = archive.bytes;
      pkg.sha256 = archive.sha256;
    }
    hosts.set(platform, pkg);
    packages.set(pkg.target, { target: pkg.target, name: pkg.assetName, bytes: pkg.bytes });
  }
  const tag = `omher-mobile-v${version}`;
  const assets = publish(tag, [...packages.values()]);
  pages.splice(0, pages.length, { ...pages[0], next: null, releases: [{ tag, draft: false, prerelease: false, assets }] });
  const url = name => assets.find(asset => asset.name === name).url;
  const manifest = files.get(url("mobile.json"));
  const signature = files.get(url("mobile.json.sig"));
  assert.equal(JSON.parse(manifest).files.length, archive ? 1 : 5);
  // Sign a different product with the SAME ephemeral key. A mere signature
  // error would not prove that the product identity check runs.
  const other = Buffer.from(JSON.stringify({ ...JSON.parse(manifest), product: "omher" }));
  const bad = Buffer.from(signature);
  bad[0] ^= 1;
  function altered(bytes, proof) {
    return { ...source, readAsset(address) {
      if (address === url("mobile.json")) return { url: address, bytes };
      if (address === url("mobile.json.sig")) return { url: address, bytes: proof };
      assert.fail("unexpected asset read");
    } };
  }
  return { pin, source, hosts, refusals: [
    ["signature", altered(manifest, bad)], ["identity", altered(other, sign(null, other, privateKey))],
  ] };
}

// Run the actual staged modules. Their fixture guard requires a private
// .omo/scratch under their OWN root; do not broaden it for qa-package-*.
export async function planRehearsal(tree, now, archive) {
  const load = name => import(/* @vite-ignore */ pathToFileURL(join(tree, "setup", name)).href);
  const { runSetup } = await load("run.mjs");
  const { startSetup } = await load("entry.mjs");
  const { fixtureRepository, selectFixtureRelease, selectRelease } = await load("release.mjs");
  assert.equal((await startSetup()).reason, "official-unverified");
  const version = JSON.parse(fs.readFileSync(join(tree, "package.json"))).version;
  const platforms = archive ? ["ubuntu-24.04-x64", "linux-server-x64"] : targetsB;
  const { pin, source, hosts, refusals } = candidate(version, platforms, archive);
  const scratch = join(tree, ".omo/scratch/package");
  fs.mkdirSync(scratch, { recursive: true, mode: 0o700 });
  async function exercise(target) {
    let checks = 0;
    const pkg = hosts.get(target);
    const selection = { repository: fixtureRepository, target: pkg.target };
    const fresh = scenario({ scratch, now }, target);
    const options = pc => ({ mode: "fixture", now, host: pc.host, probe: pc.probe,
      request: { ...pc.request, targetVersion: version }, pkg, source, pin });
    // Validate before even opening setup's progress journal. runSetup then
    // independently checks the signed catalog and the selected bytes again.
    async function install(input) {
      const release = await selectFixtureRelease(selection, input, pin);
      assert.equal(release.sha256, pkg.sha256);
      assert.equal(release.version, version);
      return runSetup({ ...options(fresh), source: input });
    }
    const pristine = snapshot(fresh.dir);
    await assert.rejects(selectRelease(selection, source), { code: "unconfirmed" });
    for (const [code, changed] of refusals) {
      await assert.rejects(install(changed), { code });
      assert.deepEqual(snapshot(fresh.dir), pristine);
      checks++;
    }
    // Independent installer check. runSetup records its inspection checkpoint
    // even on refusal; neither a package nor a service record may be created.
    for (const [, changed] of refusals) {
      const result = await runSetup({ ...options(fresh), source: changed });
      assert.equal(result.reason, "invalid-package");
      assert.equal(fs.existsSync(fresh.store), false);
      fresh.check(null);
      checks++;
    }
    const installed = await install(source);
    assert.equal(installed.reason, "installed");
    assert.equal(installed.status, "fixture");
    assert.equal(installed.event.status, "verified");
    assert.equal(installed.version, version);
    assert.equal(installed.live, "unverified");
    fresh.check(version);
    assert.ok(fs.readFileSync(join(fresh.store, `version-${version}`, "bundle")).equals(pkg.bytes));
    checks++;
    const pc = scenario({ scratch, now }, target);
    const apply = async (reason, active, changes = {}) => {
      const result = await runSetup({ ...options(pc), ...changes });
      assert.equal(result.reason, reason, `${target}: ${result.reason} instead of ${reason}`);
      assert.equal(result.live, "unverified");
      assert.equal(result.supported, false);
      assert.equal(result.cleanup, undefined);
      pc.check(active);
      if (active === version) {
        const saved = fs.readFileSync(join(pc.store, `version-${version}`, "bundle"));
        assert.ok(saved.equals(pkg.bytes) && sha256(saved) === pkg.sha256, "wrong installed bytes");
      }
      checks++;
      return result;
    };
    const old = "0.0.0";
    await apply("installed", old, { ...bundle(target, old), request: { ...pc.request, targetVersion: old } });
    const original = snapshot(pc.store);
    await apply("restart-deferred", old);
    const failed = await apply("service-failed", old, { restart: true, observeServices: rows =>
      rows?.map(row => row.version === version && row.role === "app" ? { ...row, running: false } : row) });
    assert.equal(failed.restored, true);
    assert.deepEqual(snapshot(pc.store), original);
    await apply("interrupted", version, { restart: true, checkpoint: stage => stage === "start" ? "interrupt" : undefined });
    await apply("updated", version, { restart: true });
    const current = snapshot(pc.store);
    await apply("current", version);
    assert.deepEqual(snapshot(pc.store), current);
    await apply("removed", null, { operation: "remove", restart: true });
    assert.equal(fs.existsSync(join(pc.store, `version-${version}`)), false);
    await apply("installed", version);
    assert.equal(fs.existsSync(join(pc.store, "pending.json")), false);
    return checks;
  }
  return { platforms, exercise };
}

export async function rehearse(tree, now, archive) {
  const { platforms, exercise } = await planRehearsal(tree, now, archive);
  assert.equal(new Set(platforms).size, archive ? 2 : 6);
  let checks = 1; // Unconfigured official entry
  for (const platform of platforms) {
    const completed = await exercise(platform);
    assert.equal(completed, 13, `incomplete package rehearsal: ${platform}`);
    checks += completed;
  }
  return { status: "pass", checks, platforms: platforms.length };
}

export async function run(ctx) {
  if (ctx?.mode !== "fixture") return { status: "unverified", checks: 1 };
  await ctx.releasePorts();
  // Only Q needs staging. The CLI already extracted a verified tree and is
  // waiting on rehearse(), so it must not be imported by that path.
  const { stageSupport, supportInventory } = await import("../package.mjs");
  const tree = join(ctx.scratch, "candidate");
  const inventory = supportInventory(ctx.root);
  stageSupport(ctx.root, tree);
  fs.mkdirSync(join(tree, "remote/pwa"), { recursive: true });
  for (const [file, hash] of inventory) {
    if (file.startsWith("remote/")) {
      fs.copyFileSync(join(ctx.root, file), join(tree, file), fs.constants.COPYFILE_EXCL);
    }
    assert.equal(sha256(fs.readFileSync(join(tree, file))), hash);
  }
  const { name, version } = JSON.parse(fs.readFileSync(join(ctx.root, "package.json")));
  assert.equal(name, "omher-mobile");
  fs.writeFileSync(join(tree, "package.json"), JSON.stringify({ name, version }), { flag: "wx" });
  return rehearse(tree, ctx.now);
}
