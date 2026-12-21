import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import { linuxPreflight, observeLinuxPair } from "../../../setup/hosts/linux.mjs";
import { verifyLinuxFixture } from "../../../setup/package/linux.mjs";
import { createFixture, snapshot } from "../fixtures/matrix.mjs";
import { releaseFixture } from "./release.mjs";

// The QA worker cannot spawn processes. These are synthetic observations of
// the two units, not evidence from systemd. The shell runs separately under
// remote/install-service.test.mjs with disposable directories and fake tools.
function windowFor(host, boot, pid, at) {
  const unit = { uid: host.uid, enabled: true, active: true, state: "running", result: "success", restarts: 0 };
  const pair = { boot, web: { ...unit, pid }, app: { ...unit, pid: pid + 1 },
    listener: { address: "127.0.0.1", port: host.port, pid } };
  return [{ ...pair, at }, { ...structuredClone(pair), at: at + 15_000 }];
}

export async function run(context) {
  assert.equal(context.mode, "fixture");
  const now = context.now();
  const host = {
    mode: context.mode, target: "linux-server-x64", uid: 1000, port: context.ports[0],
    system: { platform: "linux", arch: "x64", distribution: "ubuntu", version: "24.04", supported: true, uid: 1000 },
    manager: { name: "systemd", state: "running", status: 0 },
    policy: "allowed", local: true, account: "standard", owner: "current", desktop: "none",
    existing: "reuse", sharedChange: false, native: "available", installed: null,
  };
  const catalog = releaseFixture();
  const { pages, files, pin } = catalog;
  const archive = { mode: context.mode, target: host.target, pages, files, pin };
  const candidate = await verifyLinuxFixture(archive);
  assert.equal(candidate.verified, true);
  assert.equal(candidate.supported, false);
  assert.equal((await verifyLinuxFixture({ ...archive, target: "ubuntu-24.04-arm64" })).verified, false);
  let checks = 2;
  const fresh = createFixture(context, "both-standard");
  const untouched = snapshot(fresh.dir);
  assert.equal(linuxPreflight({ ...host, manager: null }).reason, "service-manager");
  assert.deepEqual(snapshot(fresh.dir), untouched);
  assert.equal(linuxPreflight(host).observed, true);
  checks += 2;

  // Place only a version marker. Its existence must never count as a start.
  const folder = join(fresh.dir, "mobile");
  fs.mkdirSync(folder);
  const marker = join(folder, "package.json");
  const version = JSON.stringify({ name: "bongdal-pocket", version: candidate.version });
  fs.writeFileSync(marker, version, { flag: "wx", mode: 0o600 });
  assert.equal(observeLinuxPair(host, []).observed, false);
  checks++;
  const installed = { webUid: host.uid, appUid: host.uid };
  const previous = { ...host, installed };
  for (const [label, boot, pid, offset] of [
    ["fresh", "first", 11, 0], ["logout", "first", 11, 20_000], ["reboot", "second", 31, 40_000],
  ]) {
    const samples = windowFor(host, boot, pid, now + offset);
    assert.equal(fs.readFileSync(marker, "utf8"), version);
    assert.deepEqual(observeLinuxPair(host, samples),
      { supported: false, observed: true, reason: "live-unverified" }, label);
    checks++;
  }
  fs.unlinkSync(marker);
  fs.rmdirSync(folder);
  assert.deepEqual(snapshot(fresh.dir), untouched);
  checks++;

  const older = createFixture(context, "mobile-older-deleted-profile");
  const before = snapshot(older.dir);
  const liveMarker = join(older.dir, "mobile/package.json");
  const backup = join(older.dir, "previous");
  const update = await verifyLinuxFixture({ ...archive, currentVersion: older.state.mobile });
  assert.equal(update.verified && !update.current && update.sha256 === candidate.sha256, true);
  assert.equal(linuxPreflight(previous).reason, "restart-consent");
  assert.deepEqual(snapshot(older.dir), before);
  checks += 2;
  const upgrade = { ...previous, restartConsent: true };
  for (const [reason, fault] of [
    ["app-unstable", end => { end.app.active = false; }],
    ["app-owner", end => { end.app.uid = 1001; }],
    ["web-owner", end => { end.web.uid = 1001; }],
    ["web-listener", end => { end.listener.pid = 99; }],
  ]) {
    const trial = windowFor(host, "update", 51, now);
    fault(trial[1]);
    fs.renameSync(liveMarker, backup);
    fs.writeFileSync(liveMarker, version, { flag: "wx", mode: 0o600 });
    const result = observeLinuxPair(upgrade, trial);
    assert.deepEqual(result, { supported: false, observed: false, reason });
    fs.renameSync(backup, liveMarker);
    assert.deepEqual(snapshot(older.dir), before);
    assert.equal(observeLinuxPair(upgrade, windowFor(host, "update", 71, now + 20_000)).observed, true);
    checks += 2;
  }
  return { status: "pass", checks };
}
