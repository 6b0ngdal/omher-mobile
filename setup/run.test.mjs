import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { inspectHost } from "./inspect.mjs";
import { runSetup } from "./run.mjs";
import { failureStages, snapshot, targetsB } from "../scripts/first-run/fixtures/matrix.mjs";
import { bundle, run, scenario } from "../scripts/first-run/cases/lifecycle.mjs";

// Separate process, no inherited test runner, no executable from the package.
// The parent keeps its own observations and reopens the directory after death.
if (process.argv[2] === "interrupt") {
  const { request, host, proof, observation, stage, operation } = JSON.parse(fs.readFileSync(0, "utf8"));
  request.observe = () => observation;
  const result = await runSetup({
    mode: "fixture", request, host, ...bundle(host.target, request.targetVersion),
    probe: ({ selection, facts }) => ({ ...proof, selection, files: facts.files }),
    operation, restart: true,
    checkpoint(name) {
      if (stage === name) process.kill(process.pid, "SIGKILL");
    },
  });
  assert.fail(result.reason);
} else {
  function context(t) {
    const parent = fileURLToPath(new URL("../.omo/scratch", import.meta.url));
    fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
    const scratch = fs.mkdtempSync(join(parent, "lifecycle-"));
    t.after(() => fs.rmSync(scratch, { recursive: true }));
    return { scratch, now: Date.now, mode: "fixture", releasePorts: async () => {} };
  }

  test("all disposable lifecycle cases", async t => {
    assert.equal((await run(context(t))).status, "pass");
  });

  function interrupt(pc, stage, targetVersion, operation = "apply") {
    const request = { ...pc.request, targetVersion };
    const observation = request.observe();
    const proof = pc.probe(inspectHost(request));
    const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), "interrupt"], {
      input: JSON.stringify({ request, host: pc.host, observation, proof, stage, operation }), encoding: "utf8",
      env: Object.fromEntries(Object.entries(process.env).filter(([key]) =>
        /^(HOME|TMPDIR|XDG_\w+|COREPACK_ENABLE_NETWORK|PATH|LANG|TZ)$/.test(key))),
      timeout: 8000, killSignal: "SIGTERM",
    });
    assert.ifError(child.error);
    assert.equal(child.signal, "SIGKILL", `${operation}/${stage}: ${child.stderr}`);
    const pending = join(pc.store, "pending.json");
    assert.ok(fs.existsSync(pending));
    const entry = JSON.parse(fs.readFileSync(pending, "utf8"));
    assert.equal(entry.stage, stage);
    return entry;
  }

  for (const target of targetsB) {
    test(`${target}: a new process recovers each interrupted disk transition`, async t => {
      const ctx = context(t);
      for (const stage of failureStages) {
        const pc = scenario(ctx, target);
        const initial = interrupt(pc, stage, "1.9.9");
        assert.equal(initial.before, null);
        assert.equal(initial.after.version, "1.9.9");
        assert.equal((await pc.apply("1.9.9")).reason, "installed");
        assert.equal(fs.existsSync(join(pc.store, "pending.json")), false);
        pc.check("1.9.9");
        const update = interrupt(pc, stage, "1.10.0");
        assert.equal(update.before.version, "1.9.9");
        assert.equal(update.after.version, "1.10.0");
        assert.equal((await pc.apply("1.10.0", { restart: true })).reason, "updated");
        assert.equal(fs.existsSync(join(pc.store, "pending.json")), false);
        pc.check("1.10.0");
        const backup = join(pc.store, "version-1.9.9");
        const original = snapshot(backup);
        const removal = interrupt(pc, stage, "1.10.0", "remove");
        assert.equal(removal.before.version, "1.10.0");
        assert.equal(removal.after, null);
        const removed = await pc.apply("1.10.0", { operation: "remove", restart: true });
        assert.equal(removed.reason, "removed");
        for (const name of ["pending.json", "intent.json", "version-1.10.0"]) {
          assert.equal(fs.existsSync(join(pc.store, name)), false);
        }
        assert.deepEqual(snapshot(backup), original);
        pc.check(null);
      }
    });
  }

  test("another caller cannot publish a competing activation", async t => {
    const pc = scenario(context(t), targetsB[0]);
    const first = pc.apply("1.10.0");
    const second = pc.apply("1.10.0");
    assert.equal((await second).reason, "in-progress");
    assert.equal((await first).reason, "installed");
    pc.check("1.10.0");
  });

  test("removal commits even when the version folder holds an unrelated user file", async t => {
    const pc = scenario(context(t), targetsB[0]);
    assert.equal((await pc.apply("1.10.0")).reason, "installed");
    const dir = join(pc.store, "version-1.10.0");
    const note = join(dir, "my-notes");
    fs.writeFileSync(note, "keep this", { flag: "wx", mode: 0o600 });
    const remove = () => pc.apply("1.10.0", { operation: "remove", restart: true });
    const outcome = await remove();
    assert.equal(outcome.reason, "removed");
    assert.equal(outcome.status, "fixture");
    assert.deepEqual(fs.readdirSync(dir), ["my-notes"]);
    assert.equal(fs.readFileSync(note, "utf8"), "keep this");
    pc.check(null);
    assert.equal((await remove()).reason, "absent");
  });

  async function removedWithNotes(t, { withBackup = false, target = "linux-server-x64" } = {}) {
    const pc = scenario(context(t), target);
    const version = "1.10.0";
    if (withBackup) assert.equal((await pc.apply("1.9.9")).reason, "installed");
    assert.equal((await pc.apply(version, { restart: withBackup })).reason, withBackup ? "updated" : "installed");
    const dir = join(pc.store, `version-${version}`);
    const bytes = fs.readFileSync(join(dir, "bundle"));
    const note = join(dir, "my-notes");
    fs.writeFileSync(note, "retain", { flag: "wx", mode: 0o600 });
    // User-owned fixture, separate from the installer's previous version.
    const settings = join(pc.store, "settings-backup.json");
    fs.writeFileSync(settings, '{"fixture":"retain"}\n', { flag: "wx", mode: 0o600 });
    const settingsBytes = fs.readFileSync(settings);
    const settingsFile = fs.lstatSync(settings);
    const original = fs.statSync(dir);
    const previous = join(pc.store, "version-1.9.9", "bundle");
    const backup = withBackup && fs.readFileSync(previous);
    assert.equal((await pc.apply(version, { operation: "remove", restart: true })).reason, "removed");
    const verify = () => {
      assert.equal(fs.lstatSync(dir).ino, original.ino);
      const current = fs.lstatSync(settings);
      assert.equal(current.ino, settingsFile.ino);
      assert.equal(current.mode & 0o777, 0o600);
      assert.deepEqual(fs.readFileSync(settings), settingsBytes);
      if (withBackup) assert.deepEqual(fs.readFileSync(previous), backup);
    };
    verify();
    return { pc, version, dir, note, bytes, verify };
  }

  test("same-version reinstall preserves the removed folder and my-notes", async t => {
    const { pc, version, note, verify } = await removedWithNotes(t);
    assert.equal((await pc.apply(version)).reason, "installed");
    pc.check(version);
    verify();
    assert.equal(fs.readFileSync(note, "utf8"), "retain");
  });

  test("cancelling reinstall keeps the backup and original directory even if now empty", async t => {
    const { pc, version, dir, note, verify } = await removedWithNotes(t, { withBackup: true });
    fs.renameSync(note, join(pc.store, "moved-note"));
    for (const at of failureStages) {
      const result = await pc.apply(version, { checkpoint: stage => stage === at ? "cancel" : undefined });
      assert.equal(result.reason, "cancelled", at);
      pc.check(null);
      verify();
      assert.deepEqual(fs.readdirSync(dir), []);
    }
    assert.equal((await pc.apply(version)).reason, "installed");
    verify();
  });

  for (const target of targetsB) {
    test(`${target}: interrupted reinstall rolls back only its own bundle`, async t => {
      const { pc, version, note, verify } = await removedWithNotes(t, { target, withBackup: true });
      const original = snapshot(pc.store);
      for (const stage of failureStages) {
        interrupt(pc, stage, version);
        assert.equal((await pc.apply(version, { operation: "cancel" })).reason, "cancelled");
        assert.deepEqual(snapshot(pc.store), original);
        verify();
        pc.check(null);
      }
      assert.equal((await pc.apply(version)).reason, "installed");
      assert.equal(fs.readFileSync(note, "utf8"), "retain");
      verify();
      pc.check(version);
    });
  }

  test("a matching bundle in an unknown directory does not prove ownership", async t => {
    const pc = scenario(context(t), "linux-server-x64");
    const version = "1.10.0";
    assert.equal((await pc.apply(version)).reason, "installed");
    const dir = join(pc.store, `version-${version}`);
    const bytes = fs.readFileSync(join(dir, "bundle"));
    assert.equal((await pc.apply(version, { operation: "remove", restart: true })).reason, "removed");
    fs.mkdirSync(dir, { mode: 0o700 });
    fs.writeFileSync(join(dir, "bundle"), bytes, { flag: "wx", mode: 0o600 });
    const original = snapshot(pc.store);
    assert.equal((await pc.apply(version)).reason, "unexpected-folder");
    assert.deepEqual(snapshot(pc.store), original);
    pc.check(null);
  });

  test("reinstall refuses an unrelated bundle, linked path or substituted directory", async t => {
    const { pc, version, dir, note, verify } = await removedWithNotes(t);
    const file = join(dir, "bundle");
    fs.writeFileSync(file, "unrelated", { flag: "wx" });
    assert.equal((await pc.apply(version)).status, "blocked");
    assert.equal(fs.readFileSync(file, "utf8"), "unrelated");
    fs.renameSync(file, join(pc.store, "moved-bundle"));
    fs.symlinkSync(note, file);
    assert.equal((await pc.apply(version)).status, "blocked");
    assert.equal(fs.readlinkSync(file), note);
    fs.unlinkSync(file);
    verify();
    const moved = `${dir}-original`;
    fs.renameSync(dir, moved);
    fs.symlinkSync(moved, dir);
    assert.equal((await pc.apply(version)).status, "blocked");
    assert.equal(fs.readlinkSync(dir), moved);
    fs.unlinkSync(dir);
    fs.mkdirSync(dir, { mode: 0o700 });
    assert.equal((await pc.apply(version)).reason, "unexpected-folder");
    assert.deepEqual(fs.readdirSync(dir), []);
    assert.equal(fs.readFileSync(join(moved, "my-notes"), "utf8"), "retain");
    pc.check(null);
  });

  test("reinstall does not replace or roll back a file introduced after preparation", async t => {
    const { pc, version, dir, bytes, verify } = await removedWithNotes(t);
    const file = join(dir, "bundle");
    let original;
    const result = await pc.apply(version, { checkpoint(stage) {
      if (stage !== "prepare") return;
      fs.writeFileSync(file, bytes, { flag: "wx", mode: 0o600 });
      original = fs.statSync(file);
    } });
    assert.equal(result.status, "blocked");
    assert.equal(fs.lstatSync(file).ino, original.ino);
    assert.deepEqual(fs.readFileSync(file), bytes);
    pc.check(null);
    verify();
  });

  test("an old initial-install journal cannot delete the retained backup after a later removal", async t => {
    const pc = scenario(context(t), targetsB[1]);
    const pending = join(pc.store, "pending.json");
    let replay;
    assert.equal((await pc.apply("1.9.9", { checkpoint(stage) {
      if (stage === "verify") replay = fs.readFileSync(pending);
    } })).reason, "installed");
    assert.equal((await pc.apply("1.10.0", { restart: true })).reason, "updated");
    assert.equal((await pc.apply("1.10.0", { operation: "remove", restart: true })).reason, "removed");
    fs.writeFileSync(pending, replay, { flag: "wx", mode: 0o600 });
    const before = snapshot(pc.store);
    const result = await pc.apply("1.10.0");
    assert.deepEqual(snapshot(pc.store), before);
    assert.equal(result.reason, "recovery-mismatch");
    assert.ok(fs.existsSync(join(pc.store, "version-1.9.9", "bundle")));
  });

  test("a changed removal target is rejected before deleting the package or the recovery record", async t => {
    const pc = scenario(context(t), targetsB[3]);
    assert.equal((await pc.apply("1.10.0")).reason, "installed");
    const path = join(pc.store, "version-1.10.0", "bundle");
    const held = join(pc.store, "original");
    const outcome = await pc.apply("1.10.0", { operation: "remove", restart: true, checkpoint(stage) {
      if (stage !== "verify") return;
      fs.renameSync(path, held);
      fs.writeFileSync(path, "not the bundle", { flag: "wx", mode: 0o600 });
    } });
    assert.equal(outcome.reason, "rollback-failed");
    assert.equal(fs.readFileSync(path, "utf8"), "not the bundle");
    assert.ok(fs.existsSync(join(pc.store, "pending.json")));
    fs.renameSync(path, join(pc.store, "unrelated"));
    fs.renameSync(held, path);
    assert.equal((await pc.apply("1.10.0", { operation: "cancel" })).reason, "cancelled");
    pc.check("1.10.0");
  });

  test("never follow a linked store or replace an unrelated file", async t => {
    const pc = scenario(context(t), targetsB[1]);
    fs.symlinkSync(pc.request.workdir, pc.store);
    const before = snapshot(pc.request.workdir);
    assert.equal((await pc.apply("1.10.0")).status, "blocked");
    assert.deepEqual(snapshot(pc.request.workdir), before);
  });

  test("no approved live route, even with an injected source", async () => {
    let reads = 0;
    const result = await runSetup({ mode: "live", source: { readPage() { reads++; } } });
    assert.equal(result.status, "unverified");
    assert.equal(reads, 0);
    const sh = fileURLToPath(new URL("./bootstrap.sh", import.meta.url));
    const child = spawnSync("/bin/sh", [sh], { encoding: "utf8", env: { PATH: "" } });
    assert.equal(child.status, 1);
    assert.match(child.stderr, /unverified/);
  });
}
