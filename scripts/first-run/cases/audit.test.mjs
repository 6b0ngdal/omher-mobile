import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { dirname, join, resolve } from "node:path";
import { auditInputs, freezeAudit, reviewCandidate, run } from "./audit.mjs";
import { commands, inputs, verify } from "../fixtures/prerequisites.mjs";

const { test } = await (process.env.VITEST ? import("vitest") : import("node:test"));
const device = `${process.platform}-${process.arch}`;
// Independent Q numbering, not the order returned by the auditor.
const cases = ("baseline inspect release profiles host-probe linux windows macos lifecycle connect progress " +
  "landing agent handoff icons reply reference visual timing resume package novice").split(" ");

// Exercise the existing offline prerequisite reader, without invoking either collection command.
function syntheticBaseline(root, evidenceDir) {
  const hash = data => createHash("sha256").update(data).digest("hex");
  const proof = { candidate: "1050", head: "abcdef0", independentCheck: hash("fixture"), originalDirty: 56,
    publicDirty: 7, identicalFiles: 1845, differentFiles: [], inputs: {} };
  for (const file of [".omo/plans/bongdal-pocket-first-run.md", ".omo/drafts/bongdal-pocket-first-run.md",
    "remote/install-service.sh", "remote/install-service.test.mjs", "remote/installerFixture.mjs", "e2e/mock-bridge.mjs",
    "e2e/phone-welcome.spec.ts", "e2e/global-setup.ts", "e2e/mock-call.ts", "e2e/motion.ts", "e2e/term-find-helpers.ts",
    "scripts/first-run/fixtures/welcome.config.mjs"]) {
    fs.mkdirSync(dirname(join(root, file)), { recursive: true });
    fs.writeFileSync(join(root, file), file);
    proof.inputs[file] = hash(file);
  }
  const runId = randomUUID();
  const attempt = `00000001-${runId}`;
  const stage = join(evidenceDir, "prerequisites", attempt);
  fs.mkdirSync(join(stage, "result"), { recursive: true });
  const record = { version: 1, candidate: "1050", device, node: process.version, attempt, runId,
    stable: true, scratchRemoved: true };
  for (const [name, total, startedAt] of [["installer", 77, 86400000], ["welcome", 6, 86401000]]) {
    const installer = name === "installer";
    const title = installer ? "installer-parent" : "welcome";
    const cases = Array.from({ length: total }, (_, i) => installer
      ? `✓ remote/install-service.test.mjs > synthetic ${i} 1ms`
      : `✓ ${i + 1} e2e/phone-welcome.spec.ts:1:1 › synthetic ${i} (1ms)`);
    const lines = installer ? ["RUN v3.0 fixture", ...cases, "Test Files 1 passed (1)", "Tests 77 passed (77)",
      "Start at 00:00:00", "Duration 77ms"] : ["Running 6 tests using 1 worker", ...cases, "6 passed (6ms)"];
    const history = installer ? "installer-parent-full.log" : "welcome.log";
    fs.writeFileSync(join(evidenceDir, history), lines.join("\n"));
    for (const path of [history, `${title}.md`]) proof.inputs[path] = hash(fs.readFileSync(join(evidenceDir, path)));
    const invocationId = randomUUID();
    const start = { runId, invocationId, name, argv: commands[name], startedAt };
    const end = { invocationId, pid: 1, exit: 0, signal: null, error: null, endedAt: startedAt + total };
    const body = [JSON.stringify(start), ...lines, JSON.stringify(end), ""].join("\n");
    const log = `${name}-${invocationId}.log`;
    fs.writeFileSync(join(stage, "result", log), body);
    record[name] = { start, end, log, bytes: Buffer.byteLength(body), sha256: hash(body),
      counts: { passed: total, total, unique: total, complete: true } };
  }
  fs.writeFileSync(join(evidenceDir, "baseline-inputs.json"), JSON.stringify(proof));
  fs.writeFileSync(join(stage, "handoff.json"), JSON.stringify(proof));
  record.inputs = inputs({ root, evidenceDir });
  fs.writeFileSync(join(stage, "result/receipt.json"), JSON.stringify(record));
  fs.writeFileSync(join(stage, "collection.sha256"), hash(JSON.stringify(record)) + "\n");
  return { prior: verify({ root, evidenceDir }) };
}

function fixture(check) {
  const parent = resolve(import.meta.dirname, "../../../.omo/scratch");
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  assert.equal(fs.realpathSync(parent), parent);
  const root = fs.mkdtempSync(join(parent, "audit-test-"));
  const evidenceDir = join(root, ".omo/evidence/first-run/1050", device, "local");
  const alias = n => join(evidenceDir, `task-${n}-bongdal-pocket-first-run.json`);
  const archive = r => join(evidenceDir, `${r.name}-${r.runId}.json`);
  const pair = r => {
    const raw = JSON.stringify(r, null, 2) + "\n";
    fs.writeFileSync(alias(r.task), raw);
    fs.writeFileSync(archive(r), raw);
  };
  try {
    for (const { paths } of auditInputs()) {
      for (const path of paths) {
        if (path.endsWith("/prerequisites/")) continue; // Populated by syntheticBaseline.
        const file = join(root, path, path.endsWith("/") ? "sample" : "");
        assert.ok(file.startsWith(root + "/"));
        fs.mkdirSync(dirname(file), { recursive: true });
        fs.writeFileSync(file, `synthetic:${path}`);
      }
    }
    const records = cases.map((name, i) => ({
      version: 1, candidate: "1050", task: i + 1, name, runId: randomUUID(), device, node: process.version,
      kernel: "synthetic", mode: "fixture", live: "unverified", demonstration: "not-tested",
      startedAt: "2025-01-01T00:00:00.000Z", endedAt: "2025-01-01T00:00:01.000Z",
      status: "pass", checks: 10, cleanup: { ports: [14567, 14568], workerExited: true,
        portsReleased: true, scratchRemoved: true },
    }));
    records[0].baseline = syntheticBaseline(root, evidenceDir);
    records.forEach(pair);
    const candidate = () => {
      const review = reviewCandidate(root);
      for (const row of review.tasks) row.review = "pass";
      return review;
    };
    const ctx = { root, evidenceDir, mode: "fixture" };
    check({ ...ctx, alias, archive, pair, records, candidate, audit: () => run(ctx),
      freeze: (review = candidate()) => freezeAudit(review, root) });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test("a current alias cannot re-certify an obsolete baseline collection before the first freeze", () =>
  fixture(({ root, freeze }) => {
    fs.appendFileSync(join(root, "remote/install-service.sh"), "changed");
    assert.throws(() => freeze(), /incomplete or changed/);
  }));

test("only a reviewed local candidate covers all ten plan rows, never real devices", () =>
  fixture(({ root, audit, freeze }) => {
    assert.equal(audit().status, "unverified");
    freeze();
    const report = audit();
    assert.equal(report.status, "pass");
    assert.equal(report.live, "unverified");
    assert.equal(run({ mode: "live", root }).status, "unverified");
    assert.deepEqual(report.rows.map(row => [row.id, row.tasks.join(","), row.status]), [
      "12,13,17,22", "2,5,6,7,8,21", "1,4,9,20", "3,9,21", "2,6,11,13,16",
      "10,14", "12,14,15,18", "16,20,21", "17,18,19,20", "1,12,17,19,21,22",
    ].map((set, i) => [`IS-${i + 1}`, set, "pass"]));
    assert.throws(() => freeze(), { code: "EEXIST" });
  }));

test("each individual archive and each current alias is mandatory, including the last task", () =>
  fixture(({ audit, freeze, records, alias, archive, pair }) => {
    freeze();
    for (const r of records) {
      for (const path of [alias(r.task), archive(r)]) {
        fs.unlinkSync(path);
        assert.equal(audit().status, "fail", `${r.name}: ${path}`);
        pair(r);
      }
    }
    assert.equal(audit().status, "pass");
  }));

test("one edited archive cannot be approved even before a manifest exists", () =>
  fixture(({ records, archive, freeze }) => {
    fs.appendFileSync(archive(records[21]), " ");
    assert.throws(() => freeze(), /incomplete or changed/);
  }));

test("replacing both copies with matching different results invalidates the review", () =>
  fixture(({ audit, records, pair, freeze }) => {
    freeze();
    pair({ ...records[18], checks: 59 });
    assert.equal(audit().status, "fail");
  }));

test("newer failed evidence retires an older matching pass without editing the alias", () =>
  fixture(({ records, archive, freeze, audit }) => {
    freeze();
    const later = { ...records[18], runId: randomUUID(), status: "fail",
      startedAt: "2025-01-02T00:00:00.000Z", endedAt: "2025-01-02T00:00:01.000Z" };
    fs.writeFileSync(archive(later), JSON.stringify(later));
    assert.equal(audit().status, "fail");
  }));

test("matching pairs still need the right identity, sequence, completed work and honest scope", () =>
  fixture(({ records, alias, archive, freeze }) => {
    const r = records[12];
    for (const change of [
      { candidate: "1049" }, { device: "elsewhere" }, { name: "reply" }, { task: 16 },
      { runId: "../escape" }, { mode: "live" }, { live: "pass" },
      { demonstration: "pass" }, { liveVerified: true }, { checks: 0 }, { reason: "in-progress" },
      { cleanup: { ...r.cleanup, portsReleased: false } }, { endedAt: "2024-12-31T23:59:59.000Z" },
      { startedAt: "invalid" }, { endedAt: "2999-01-01T00:00:00.000Z" },
    ]) {
      const changed = { ...r, ...change };
      fs.writeFileSync(alias(13), JSON.stringify(changed));
      fs.writeFileSync(archive(r), JSON.stringify(changed));
      assert.throws(() => freeze(), /incomplete or changed/, JSON.stringify(change));
    }
  }));

test("one run ID cannot identify two otherwise valid pairs", () =>
  fixture(({ records, archive, pair, freeze }) => {
    fs.unlinkSync(archive(records[12]));
    pair({ ...records[12], runId: records[11].runId });
    assert.throws(() => freeze(), /incomplete or changed/);
  }));

test("timing failure wins over an unverified task and cannot be reviewed as a success", () =>
  fixture(({ candidate, records, pair, audit, freeze }) => {
    pair({ ...records[18], status: "fail" });
    pair({ ...records[21], status: "unverified", mode: "live", reason: "live-not-authorized", checks: undefined,
      cleanup: { ports: [], portsReleased: null, workerExited: null, scratchRemoved: null } });
    const review = candidate();
    assert.throws(() => freeze(review), /incomplete or changed/);
    review.tasks[18].review = "fail";
    assert.throws(() => freeze(review), /incomplete or changed/);
    review.tasks[21].review = "unverified";
    freeze(review);
    const result = audit();
    assert.equal(result.status, "fail");
    assert.deepEqual(result.rows.filter(row => row.status === "fail").map(row => row.id), ["IS-9", "IS-10"]);
    assert.equal(result.rows[0].status, "unverified");
  }));

for (const outcome of ["fail", "unverified"]) {
  test(`a fixture pass cannot hide an independent ${outcome} review`, () =>
    fixture(({ audit, candidate, freeze }) => {
      const review = candidate();
      review.tasks[19].review = outcome;
      freeze(review);
      const report = audit();
      assert.equal(report.status, outcome);
      assert.deepEqual(report.rows.filter(row => row.status === outcome).map(row => row.id), ["IS-3", "IS-8", "IS-9"]);
    }));
}

test("cannot freeze a stale review, a missing input, an omitted task or a remapped criterion", () =>
  fixture(({ root, candidate, freeze }) => {
    const review = candidate();
    const forged = structuredClone(review);
    forged.criteria["IS-10"].pop();
    assert.throws(() => freeze(forged), /incomplete or changed/);
    assert.throws(() => freeze({ ...review, tasks: review.tasks.slice(1) }), /incomplete or changed/);
    const file = join(root, "setup/inspect.mjs");
    fs.appendFileSync(file, "!");
    assert.throws(() => freeze(review), /incomplete or changed/);
    fs.unlinkSync(file);
    assert.throws(() => freeze(), /incomplete or changed/);
  }));

test("each task's case and nested product inputs are bound by bytes, not timestamps", () =>
  fixture(({ root, audit, freeze }) => {
    freeze();
    for (const path of [...cases.map(name => `scripts/first-run/cases/${name}.mjs`),
      "docs/images/start/sample", "src/sample", "remote/sample", "setup/release.mjs", "scripts/first-run/qa.mjs"]) {
      const file = join(root, path);
      const original = fs.readFileSync(file);
      const { atime, mtime } = fs.statSync(file);
      fs.writeFileSync(file, Buffer.alloc(original.length));
      fs.utimesSync(file, atime, mtime);
      assert.equal(audit().status, "fail", path);
      fs.writeFileSync(file, original);
    }
    assert.equal(audit().status, "pass");
  }));

test("linked evidence with the same bytes cannot stand in for the archive", () =>
  fixture(({ audit, freeze, records, alias, archive }) => {
    freeze();
    fs.unlinkSync(archive(records[0]));
    fs.symlinkSync(alias(1), archive(records[0]));
    assert.equal(audit().status, "fail");
  }));

test("a rewritten review cannot drop a task even if its local checksum is recomputed", () =>
  fixture(({ evidenceDir, audit, freeze, candidate }) => {
    const review = candidate();
    freeze(review);
    review.tasks.pop();
    const raw = JSON.stringify(review);
    const file = join(evidenceDir, "audit-inputs.json");
    for (const path of [file, `${file}.sha256`]) fs.chmodSync(path, 0o600);
    fs.writeFileSync(file, raw);
    fs.writeFileSync(`${file}.sha256`, createHash("sha256").update(raw).digest("hex") + "\n");
    assert.equal(audit().status, "fail");
  }));
