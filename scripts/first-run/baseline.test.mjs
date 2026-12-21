import assert from "node:assert/strict";
import { fork, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { createServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createFixture, differences, matrixA, snapshot } from "./fixtures/matrix.mjs";
import { prerequisiteTests } from "./fixtures/prerequisite-tests.mjs";

// The repository also collects scripts/**/*.test.mjs in its regular Vitest suite.
const { test } = await (process.env.VITEST ? import("vitest") : import("node:test"));
const source = dirname(fileURLToPath(import.meta.url));
const workspace = resolve(source, "../../.omo");

async function temporary(check) {
  fs.mkdirSync(workspace, { recursive: true });
  assert.equal(fs.realpathSync(workspace), workspace);
  const scratch = fs.mkdtempSync(join(workspace, "baseline-test-"));
  try {
    await check({ scratch, now: () => 1234567890123 });
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

function copyRunner({ scratch }, body) {
  const dir = join(scratch, "scripts/first-run");
  fs.mkdirSync(join(dir, "cases"), { recursive: true });
  fs.cpSync(join(source, "fixtures"), join(dir, "fixtures"), { recursive: true });
  for (const file of ["qa.mjs", "collect.mjs", "cases/baseline.mjs"]) fs.copyFileSync(join(source, file), join(dir, file));
  if (body) fs.writeFileSync(join(dir, "cases/inspect.mjs"), body);
  const evidence = join(scratch, ".omo/evidence/first-run/1050", `${process.platform}-${process.arch}`, "local");
  fs.mkdirSync(evidence, { recursive: true });
  const script = join(dir, "qa.mjs");
  const options = {
    cwd: scratch, timeout: 10000,
    env: { HOME: scratch, TMPDIR: scratch, PATH: "/usr/bin:/bin", PRIVATE_TEST: "never-report-this" },
  };
  const receipt = task => join(evidence, `task-${task}-bongdal-pocket-first-run.json`);
  const invoke = (...args) => {
    const result = spawnSync(process.execPath, [script, ...args], { ...options, encoding: "utf8" });
    assert.ifError(result.error);
    assert.equal(result.stderr, "");
    assert.doesNotMatch(result.stdout, /never-report-this/);
    return { exit: result.status, ...JSON.parse(result.stdout) };
  };
  return { script, options, evidence, receipt, invoke };
}

prerequisiteTests(test, temporary, copyRunner);

test("each A installation and account condition produces two independent matching file trees", () =>
  temporary(ctx => {
    const pairs = new Set();
    const installs = new Set();
    const variants = new Set();
    for (const { id, install, variant } of matrixA) {
      const a = createFixture(ctx, id);
      const b = createFixture(ctx, id);
      assert.notEqual(a.home, b.home);
      assert.deepEqual(snapshot(a.dir), snapshot(b.dir));
      const exists = path => fs.existsSync(join(a.home, path));
      assert.equal(exists(".hermes/hermes-agent/venv/bin/python"), a.state.hermes);
      assert.equal(exists(".local/bin/omh"), a.state.omh);
      assert.equal(exists(".hermes/profiles/omh-tui"), a.state.hermes && a.state.omh && variant !== "deleted-profile");
      pairs.add(`${install}:${variant}`);
      installs.add(install);
      variants.add(variant);
    }
    assert.deepEqual([installs.size, variants.size, pairs.size, matrixA.length], [12, 5, 60, 60]);
  }));

test("same display names keep distinct identities and the clock is injected into job 731", () =>
  temporary(ctx => {
    const { dir } = createFixture(ctx, "multiple-users-standard");
    const [one, two] = ["u1", "u2"].map(uid => JSON.parse(fs.readFileSync(join(dir, "users", uid, "identity.json"))));
    assert.equal(one.name, two.name);
    assert.equal(one.bot.name, two.bot.name);
    assert.notEqual(one.bot.id, two.bot.id);
    const job = JSON.parse(fs.readFileSync(join(dir, "work/731/job.json")));
    assert.deepEqual([job.id, job.owner, job.started], [731, two.uid, ctx.now()]);
  }));

test("editing a draft reports only its relative filename, not its contents or its parent directories", () =>
  temporary(ctx => {
    const { dir } = createFixture(ctx, "desktop-both-standard");
    const before = snapshot(dir);
    fs.writeFileSync(join(dir, "work/731/draft.txt"), "never-report-this");
    const after = snapshot(dir);
    assert.deepEqual(differences(before, after), ["work/731/draft.txt"]);
    assert.doesNotMatch(JSON.stringify([...after]), /never-report-this/);
  }));

test("permission changes, new files and missing attachments fail preservation", () =>
  temporary(ctx => {
    const { dir } = createFixture(ctx, "mobile-interrupted-standard");
    const before = snapshot(dir);
    fs.chmodSync(join(dir, "work/731/marker"), 0o400);
    fs.unlinkSync(join(dir, "work/731/attachment.bin"));
    fs.writeFileSync(join(dir, "unexpected"), "x");
    assert.deepEqual(differences(before, snapshot(dir)), ["unexpected", "work/731/attachment.bin", "work/731/marker"]);
  }));

test("unknown fixture IDs and linked trees cannot read outside the fixture", () =>
  temporary(ctx => {
    assert.throws(() => createFixture(ctx, "../escape"), RangeError);
    const { dir } = createFixture(ctx, "empty-standard");
    fs.symlinkSync(ctx.scratch, join(dir, "link"), "dir");
    assert.throws(() => snapshot(dir), TypeError);
  }));

test("invalid arguments and paths are refused without echoing caller data", () =>
  temporary(ctx => {
    const { invoke } = copyRunner(ctx);
    for (const args of [[], ["../never-report-this"], ["baseline", "--now=NaN"], ["baseline", "--other"],
      ["baseline", "--now=1234567890123", "--now=1234567890123"]]) {
      assert.equal(invoke(...args).exit, 1);
    }
    assert.equal(invoke("inspect").status, "unverified");
  }));

test("live requests never load a fixture, even after a successful local run", () =>
  temporary(ctx => {
    const { invoke, receipt } = copyRunner(ctx, `
      export function run() { return {status:"pass", checks:1, live:"pass", text:process.env.PRIVATE_TEST} }
    `);
    const local = invoke("inspect");
    assert.equal(local.exit, 0);
    assert.equal(JSON.parse(fs.readFileSync(receipt(2))).live, "unverified");
    const live = invoke("inspect", "--live");
    const record = JSON.parse(fs.readFileSync(receipt(2)));
    assert.deepEqual([live.exit, record.status, record.cleanup.workerExited], [1, "unverified", null]);
    assert.notEqual(record.runId, local.runId);
    assert.equal(invoke("baseline", "--live").status, "unverified");
  }));

test("the case runs with isolated paths, distinct ports, a fixed clock and no inherited credentials", () =>
  temporary(ctx => {
    const { invoke, receipt } = copyRunner(ctx, `
      import fs from "node:fs";
      import {join} from "node:path";
      export async function run({scratch, ports, now, releasePorts}) {
        const ok = ["HOME","TMPDIR","XDG_CACHE_HOME","OMHER_VITE_CACHE_DIR"].every(k =>
          process.env[k].startsWith(scratch+"/") && fs.statSync(process.env[k]).isDirectory());
        await releasePorts();
        console.log("never-report-this");
        const denied = !process.permission.has("fs.read", join(process.cwd(), ".."));
        return {checks:1, status: ok && denied && !process.env.PRIVATE_TEST && ports[0] !== ports[1] &&
          now() === 1234567890123 ? "pass" : "fail", details:"never-report-this"};
      }
    `);
    assert.equal(invoke("inspect", "--now=1234567890123").exit, 0);
    const text = fs.readFileSync(receipt(2), "utf8");
    assert.doesNotMatch(text, /never-report-this/);
    assert.deepEqual(fs.readdirSync(join(ctx.scratch, ".omo")), ["evidence"]);
  }));

test("malformed results and thrown messages cannot produce success or expose raw text", () =>
  temporary(ctx => {
    for (const body of ['return {status:"pass"}', 'return {status:"pass", checks:0}', 'throw Error("never-report-this")']) {
      const { invoke, receipt } = copyRunner(ctx, `export function run(){ ${body} }`);
      assert.equal(invoke("inspect").exit, 1);
      assert.doesNotMatch(fs.readFileSync(receipt(2), "utf8"), /never-report-this/);
    }
  }));

test("a stale pass is replaced on missing, malformed or mismatched prerequisite evidence", () =>
  temporary(ctx => {
    const { invoke, evidence, receipt } = copyRunner(ctx);
    const input = join(evidence, "baseline-inputs.json");
    for (const value of [null, "{", JSON.stringify({ candidate: "older" })]) {
      fs.writeFileSync(receipt(1), JSON.stringify({ status: "pass", runId: "old" }));
      if (value) fs.writeFileSync(input, value);
      const result = invoke("baseline");
      const record = JSON.parse(fs.readFileSync(receipt(1)));
      assert.equal(result.exit, 1);
      assert.equal(record.status, "unverified");
      assert.equal(record.runId, result.runId);
      assert.notEqual(record.runId, "old");
    }
  }));

for (const signal of ["SIGINT", "SIGTERM"]) {
  test(`${signal} during a case reaps its worker, releases both ports and supersedes the stale pass`, () =>
    temporary(async ctx => {
      const { script, options, receipt } = copyRunner(ctx, `export function run(){ return new Promise(() => {}) }`);
      fs.writeFileSync(receipt(2), JSON.stringify({ status: "pass" }));
      const child = fork(script, ["inspect"], { ...options, silent: true, execArgv: [] });
      const closed = once(child, "close");
      const ready = once(child, "message", { signal: AbortSignal.timeout(3000) });
      const [event] = await ready;
      assert.equal(JSON.parse(fs.readFileSync(receipt(2))).status, "unverified");
      child.kill(signal);
      assert.equal((await closed)[0], 1);
      const record = JSON.parse(fs.readFileSync(receipt(2)));
      assert.equal(record.reason, "interrupted");
      assert.deepEqual(fs.readdirSync(join(ctx.scratch, ".omo")), ["evidence"]);
      assert.deepEqual(record.cleanup, { ports: event.ports, workerExited: true, portsReleased: true, scratchRemoved: true });
      for (const port of event.ports) {
        const probe = createServer();
        probe.listen(port, "127.0.0.1");
        await once(probe, "listening");
        await new Promise(done => probe.close(done));
      }
    }));
}
