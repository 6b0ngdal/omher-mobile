import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import { runSetup } from "../../../setup/run.mjs";
import { MACOS_LAUNCH_SCOPE } from "../../../setup/package/macos/index.mjs";
import { fixtureRepository } from "../../../setup/release.mjs";
import { differences, failureStages, sha256, snapshot, targetsB } from "../fixtures/matrix.mjs";
import { profileFixture } from "./profiles.mjs";
import { releaseFixture } from "./release.mjs";

const latest = "1.10.0";
const older = "1.9.9";
const arm = "ubuntu-24.04-arm64";
const platforms = {
  "windows-11-x64": { platform: "win32", arch: "x64", edition: "11", release: "10.0.22631" },
  "macos-arm64": { platform: "darwin", arch: "arm64" },
  "macos-x64": { platform: "darwin", arch: "x64" },
  "ubuntu-24.04-x64": { platform: "linux", arch: "x64" },
  [arm]: { platform: "linux", arch: "arm64" },
  "linux-server-x64": { platform: "linux", arch: "x64" },
};

// Each run signs inert bytes in memory. The release selector still checks the
// inventory, target, version, detached signature and bytes independently.
export function bundle(platform, version) {
  const { pin, publish, source, pages } = releaseFixture();
  const { arch, platform: os } = platforms[platform];
  const target = os === "darwin" ? platform : os === "win32" ? "windows-x64" : `linux-${arch}`;
  const suffix = os === "linux" ? `linux-${arch === "x64" ? "x86_64" : arch}.tar.gz` : `${target}.zip`;
  const name = `bongdal-pocket-${version}-${suffix}`;
  const bytes = Buffer.from(`fixture:${target}:${version}`);
  const tag = `bongdal-pocket-v${version}`;
  const assets = publish(tag, [{ target, name, bytes }]);
  pages[0] = { repository: fixtureRepository, page: 1, next: null,
    releases: [{ tag, draft: false, prerelease: false, assets }] };
  const pkg = {
    target, version, arch, bytes, assetName: name, sha256: sha256(bytes),
    signature: { signed: true, valid: true, hardenedRuntime: true,
      teamId: "OMHR123456", authority: "Developer ID Application: OMHER QA Fixture (OMHR123456)" },
    distribution: { notarized: true, stapled: true, gatekeeperAccepted: true, ticketDigest: sha256(tag) },
  };
  return { pin, source, pkg };
}

export function scenario(ctx, target) {
  const { dir, request, probe } = profileFixture(ctx, "both-standard");
  const store = join(request.home, ".mobile-lifecycle-fixture");
  const folder = join(request.home, "Workspace", "731");
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  fs.writeFileSync(join(folder, "conversation"), "731: continue here", { flag: "wx", mode: 0o600 });
  fs.writeFileSync(join(request.home, "mobile-settings"), "original", { flag: "wx", mode: 0o600 });
  const baseline = snapshot(dir);
  const observe = request.observe;
  const system = { ...observe().system, ...platforms[target] };
  request.observe = () => ({ ...observe(), system });
  if (target === "linux-server-x64") Object.assign(request, { execution: "remote", target: "server" });
  const host = {
    target, policy: "allowed", local: true, account: "standard", owner: "current", desktop: "none",
    existing: "reuse", sharedChange: false, native: "available", system: { ...system, uid: 1000 },
    manager: { name: "systemd", state: "running", status: 0 }, uid: 1000, port: 18080,
    hostArch: system.arch, sessionScope: MACOS_LAUNCH_SCOPE.postLogin, loginItemPermission: "granted",
    requestedFolder: folder, grantedFolders: [folder], writable: true, canExecute: true,
  };
  const apply = (targetVersion, options = {}) => runSetup({
    mode: "fixture", request: { ...request, targetVersion }, probe, host,
    now: ctx.now, ...bundle(target, targetVersion), ...options,
  });
  function check(version) {
    const changed = differences(baseline, snapshot(dir)).filter(path =>
      !/^users\/u1\/\.(mobile-lifecycle-fixture|bongdal-pocket-setup-fixture)(\/|$)/.test(path));
    assert.deepEqual(changed, [], `${target}: changed work, settings or identity`);
    const read = name => JSON.parse(fs.readFileSync(join(store, name), "utf8"));
    if (!version) {
      for (const file of ["active.json", "services.json"]) assert.ok(!fs.existsSync(join(store, file)));
      return;
    }
    const active = read("active.json");
    assert.equal(active.version, version);
    assert.equal(sha256(fs.readFileSync(join(store, `version-${version}`, "bundle"))), active.sha256);
    const pair = read("services.json");
    assert.deepEqual(pair.map(service => service.role), ["web", "app"]);
    for (const row of pair) {
      assert.equal(row.running, true);
      assert.equal(row.version, version);
      assert.equal(row.binding, active.binding);
    }
  }
  return { dir, request, probe, host, store, apply, check };
}

async function retryEndpoints(ctx, target) {
  let checks = 0;
  for (const stage of failureStages) {
    const pc = scenario(ctx, target);
    const checkpoint = name => name === stage ? "interrupt" : undefined;
    const pending = join(pc.store, "pending.json");
    const journal = () => JSON.parse(fs.readFileSync(pending, "utf8"));
    assert.equal((await pc.apply(latest, { checkpoint })).reason, "interrupted");
    assert.equal(journal().before, null);
    assert.equal(journal().stage, stage);
    assert.equal((await pc.apply(latest)).reason, "installed");
    assert.equal(fs.existsSync(pending), false);
    pc.check(latest);
    checks++;

    const dir = join(pc.store, `version-${latest}`);
    const note = join(dir, "user-note");
    fs.writeFileSync(note, "retain", { flag: "wx", mode: 0o600 });
    const original = fs.statSync(note);
    const folder = fs.statSync(dir).ino;
    function checkNote() {
      assert.equal(fs.lstatSync(dir).ino, folder);
      assert.equal(fs.readFileSync(note, "utf8"), "retain");
      const current = fs.lstatSync(note);
      for (const key of ["ino", "mode", "mtimeMs"]) assert.equal(current[key], original[key]);
    }
    const remove = { operation: "remove", restart: true };
    assert.equal((await pc.apply(latest, { ...remove, checkpoint })).reason, "interrupted");
    assert.equal(journal().after, null);
    assert.equal(journal().stage, stage);
    const result = await pc.apply(latest, remove);
    assert.equal(result.reason, "removed");
    assert.equal(result.next, "stop");
    assert.equal(fs.existsSync(pending), false);
    assert.deepEqual(fs.readdirSync(dir), ["user-note"]);
    checkNote();
    pc.check(null);
    checks++;

    const cancel = name => name === stage ? "cancel" : undefined;
    assert.equal((await pc.apply(latest, { checkpoint: cancel })).reason, "cancelled");
    assert.deepEqual(fs.readdirSync(dir), ["user-note"]);
    checkNote();
    pc.check(null);
    checks++;

    assert.equal((await pc.apply(latest, { checkpoint })).reason, "interrupted");
    assert.equal(journal().stage, stage);
    assert.equal((await pc.apply(latest)).reason, "installed");
    assert.equal(fs.existsSync(pending), false);
    checkNote();
    pc.check(latest);
    checks++;
  }
  return checks;
}

async function exercise(ctx, target) {
  let checks = 0;
  const pc = scenario(ctx, target);
  async function expect(version, options, reason, active) {
    const result = await pc.apply(version, options);
    assert.equal(result.reason, reason, `${target}: expected ${reason}, got ${result.reason}`);
    assert.equal(result.supported, false);
    assert.equal(result.live, "unverified");
    assert.equal(result.handoff, null);
    pc.check(active);
    checks++;
    return result;
  }
  const bad = bundle(target, older);
  bad.pkg.bytes[0] ^= 1;
  await expect(older, bad, "invalid-package", null);
  await expect(older, { availableBytes: 0 }, "no-space", null);
  await expect(older, { operation: "cancel" }, "cancelled", null);
  const first = await expect(older, {}, "installed", older);
  assert.equal(first.gate, target === arm ? "separate-arm64-build-and-device-required" : "fixture-only");
  assert.notEqual(first.connection.status, "verified");
  const original = snapshot(pc.store);
  const serviceFile = join(pc.store, "services.json");
  const unchanged = fs.statSync(serviceFile);
  const same = await expect(older, {}, "current", older);
  assert.equal(same.event.status, "skipped");
  assert.equal(fs.statSync(serviceFile).ino, unchanged.ino);
  assert.deepEqual(snapshot(pc.store), original);
  const defer = await expect(latest, {}, "restart-deferred", older);
  assert.deepEqual([defer.jobs, defer.impact, defer.next], [1, "mobile-restart", "later"]);
  await expect(latest, { restart: false }, "restart-deferred", older);
  await expect(latest, { operation: "remove", scope: "all", restart: true }, "scope", older);
  assert.deepEqual(snapshot(pc.store), original);

  for (const stage of failureStages) {
    const checkpoint = name => name === stage ? "cancel" : undefined;
    await expect(latest, { restart: true, checkpoint }, "cancelled", older);
    assert.deepEqual(snapshot(pc.store), original);
    const stopped = await pc.apply(latest, {
      restart: true, checkpoint: name => name === stage ? "interrupt" : undefined,
    });
    assert.equal(stopped.reason, "interrupted");
    const journal = JSON.parse(fs.readFileSync(join(pc.store, "pending.json"), "utf8"));
    assert.deepEqual([journal.stage, journal.before.version, journal.after.version], [stage, older, latest]);
    await expect(latest, { operation: "cancel" }, "cancelled", older);
    assert.deepEqual(snapshot(pc.store), original);
  }

  const appDown = rows => rows?.map(row => row.role === "app" ? { ...row, running: false } : row);
  const observeServices = rows => rows?.[0].version === latest ? appDown(rows) : rows;
  const failed = await expect(latest, { restart: true, observeServices }, "service-failed", older);
  assert.equal(failed.restored, true);
  assert.deepEqual(snapshot(pc.store), original);
  const critical = await expect(latest, { restart: true,
    observeServices: (rows, restoring) => restoring ? appDown(rows) : observeServices(rows),
  }, "rollback-failed", older);
  assert.equal(critical.status, "critical");
  assert.ok(fs.existsSync(join(pc.store, "pending.json")));
  const other = { ...pc.request, account: "u2" };
  const pending = snapshot(pc.store);
  await expect(latest, { request: other, restart: true }, "identity-mismatch", older);
  assert.deepEqual(snapshot(pc.store), pending);
  await expect(latest, { operation: "cancel" }, "cancelled", older);
  assert.deepEqual(snapshot(pc.store), original);

  // Unlike the failed health reading, remove access to the actual old bytes.
  // No new install may cover up a pending recovery, even on a fresh call.
  const previous = join(pc.store, `version-${older}`, "bundle");
  const aside = join(pc.store, "held-for-test");
  const diskFailure = await pc.apply(latest, { restart: true, checkpoint(stage) {
    if (stage !== "start") return;
    fs.renameSync(previous, aside);
    return "cancel";
  } });
  assert.equal(diskFailure.status, "critical");
  assert.equal(diskFailure.reason, "rollback-failed");
  const unresolved = snapshot(pc.store);
  assert.equal((await pc.apply(latest, { restart: true })).reason, "rollback-failed");
  assert.deepEqual(snapshot(pc.store), unresolved);
  fs.renameSync(aside, previous);
  await expect(latest, { operation: "cancel" }, "cancelled", older);
  assert.deepEqual(snapshot(pc.store), original);

  const changed = { ...pc.request, botId: "other-bot" };
  await expect(latest, { request: changed, restart: true }, "identity-mismatch", older);
  await expect(latest, { request: { ...pc.request, destination: "other-pc" } }, "identity-mismatch", older);
  await expect(latest, { request: { ...pc.request, providerId: "other-provider" } }, "identity-mismatch", older);
  await expect(latest, { request: { ...pc.request, profile: "omh-tui" } }, "identity-mismatch", older);
  await expect(latest, { observeServices: rows => [...rows, rows[1]] }, "service-failed", older);
  await expect(latest, { observeServices: rows => rows.map(row => ({ ...row, binding: "u2" })) },
    "service-failed", older);
  assert.deepEqual(snapshot(pc.store), original);
  const stop = await pc.apply(latest, { restart: true, checkpoint: stage => stage === "switch" ? "interrupt" : undefined });
  assert.equal(stop.reason, "interrupted");
  await expect(latest, { restart: true }, "updated", latest);
  await expect(older, { restart: true }, "downgrade", latest);
  await expect(latest, { operation: "remove" }, "restart-deferred", latest);
  await expect(latest, { operation: "remove", restart: true }, "removed", null);
  assert.ok(!fs.existsSync(join(pc.store, `version-${latest}`)));
  assert.ok(fs.existsSync(join(pc.store, `version-${older}`, "bundle")));
  await expect(latest, {}, "installed", latest);
  assert.ok(!fs.existsSync(join(pc.store, "pending.json")));
  return checks;
}

export async function run(ctx) {
  if (ctx?.mode !== "fixture") return { status: "unverified", checks: 1 };
  await ctx.releasePorts();
  let checks = 0;
  for (const target of targetsB) {
    checks += await exercise(ctx, target);
    checks += await retryEndpoints(ctx, target);
  }
  return { status: "pass", checks };
}
