import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { dirname, join } from "node:path";
import { sha256 } from "./matrix.mjs";

const summaries = { installer: "Tests  77 passed (77)", welcome: "6 passed (1s)" };
const historicalLogs = { installer: "installer-parent-full.log", welcome: "welcome.log" };

function report(name, count = 77) {
  const lines = name === "vitest"
    ? ["RUN v3.2.7 fixture", ...Array.from({ length: count }, (_, n) =>
      `✓ remote/install-service.test.mjs > fixture > install ${n} 0ms`),
      "Test Files  1 passed (1)", `Tests  ${count} passed (${count})`, "Start at  CLOCK", "Duration  1ms"]
    : ["Running 6 tests using 1 worker", ...Array.from({ length: 6 }, (_, n) =>
      `✓  ${n + 1} e2e/phone-welcome.spec.ts:${n + 1}:1 › ${n === 5 ? "desktop width never shows the phone summary" : `visit ${n}`} (1ms)`),
      "6 passed (6ms)"];
  return lines.join("\n");
}

function history(root, evidence) {
  const proof = {
    candidate: "1050", head: "a49a777", independentCheck: "a".repeat(64),
    originalDirty: 56, publicDirty: 7, identicalFiles: 1845, differentFiles: [], inputs: {},
  };
  for (const file of [".omo/plans/bongdal-pocket-first-run.md", ".omo/drafts/bongdal-pocket-first-run.md",
    "remote/install-service.sh", "remote/install-service.test.mjs", "remote/installerFixture.mjs",
    "e2e/mock-bridge.mjs", "e2e/phone-welcome.spec.ts", "installer-parent.md", "welcome.md", ...Object.values(historicalLogs)]) {
    const path = join(file.includes("/") ? root : evidence, file);
    fs.mkdirSync(dirname(path), { recursive: true });
    const body = file === historicalLogs.installer ? report("vitest").replace("CLOCK", "11:46:34")
      : file === historicalLogs.welcome ? report("playwright") : file;
    fs.writeFileSync(path, body);
    proof.inputs[file] = sha256(body);
  }
  fs.writeFileSync(join(evidence, "baseline-inputs.json"), JSON.stringify(proof));
  return proof;
}

function sandbox(ctx, runner) {
  const { options, evidence, script, invoke } = runner;
  const root = ctx.scratch;
  history(root, evidence);
  fs.mkdirSync(join(root, "src"));
  for (const file of ["package.json", "pnpm-lock.yaml", "index.html", "vite.config.ts", "playwright.config.ts",
    "e2e/global-setup.ts", "e2e/mock-call.ts", "e2e/motion.ts", "e2e/term-find-helpers.ts"]) {
    fs.writeFileSync(join(root, file), "{}");
  }
  const bin = join(root, "node_modules/.bin");
  fs.mkdirSync(bin, { recursive: true });
  const stub = (name, exit, output = report(name)) => {
    fs.writeFileSync(join(bin, name),
      `#!${process.execPath}\nconsole.log(${JSON.stringify(output)}.replace("CLOCK",new Date().toISOString().slice(11,19)));
       process.exitCode = ${exit};`, { mode: 0o700 });
  };
  stub("vitest", 0);
  stub("playwright", 0);
  const collect = (exit = 0) => {
    const child = spawnSync(process.execPath, [join(dirname(script), "collect.mjs")], { ...options, encoding: "utf8" });
    assert.ifError(child.error);
    assert.equal(child.status, exit, child.stdout + child.stderr);
    const { attempt } = JSON.parse(child.stdout.split("\n")[0]);
    const dir = join(evidence, "prerequisites", attempt, "result");
    const path = join(dir, "receipt.json");
    return { dir, path, record: JSON.parse(fs.readFileSync(path)) };
  };
  const reject = () => {
    const result = invoke("baseline");
    assert.deepEqual([result.exit, result.status], [1, "unverified"]);
  };
  return { collect, reject, stub };
}

export function prerequisiteTests(test, temporary, copyRunner) {
  test("verify-1-r2: rehashing a prior installer's body inside the latest invocation cannot certify it", () =>
    temporary(ctx => {
      const runner = copyRunner(ctx);
      const { collect, reject, stub } = sandbox(ctx, runner);
      const a = collect();
      // Both bodies have the same required cases and plausible timing. Only the original receipt binds them.
      stub("vitest", 0, report("vitest").replace("RUN v3.2.7 fixture", "RUN v3.2.7 second-fixture"));
      const b = collect();
      assert.equal(runner.invoke("baseline").exit, 0);
      const lines = run => fs.readFileSync(join(run.dir, run.record.installer.log), "utf8").split("\n");
      const current = lines(b);
      const mixed = [current[0], ...lines(a).slice(1, -2), ...current.slice(-2)].join("\n");
      const item = b.record.installer;
      assert.notEqual(sha256(mixed), item.sha256);
      fs.writeFileSync(join(b.dir, item.log), mixed);
      item.bytes = Buffer.byteLength(mixed);
      item.sha256 = sha256(mixed);
      fs.writeFileSync(b.path, JSON.stringify(b.record, null, 2) + "\n");
      reject();
    }));

  for (const [bin, before, after] of [
    ["playwright", "desktop width never shows the phone summary", "unrelated placeholder"],
    ["vitest", "install 76 ", "unrelated placeholder "],
    ["vitest", "Duration  1ms", "Duration  41.63s"],
    ["vitest", "Start at  CLOCK", `Start at  ${new Date(Date.now() + 43_200_000).toISOString().slice(11, 19)}`],
    ["vitest", "Start at  CLOCK", "Start at  25:61:00"],
    ["playwright", "6 passed (6ms)", "6 passed (20.5s)"],
    ["playwright", "visit 0 (1ms)", "visit 0 (2m)"],
  ]) {
    test(`verify-1-r2: collection rejects ${bin} replacing ${before} with ${after}`, () =>
      temporary(ctx => {
        const { stub, collect, reject } = sandbox(ctx, copyRunner(ctx));
        const changed = report(bin).replace(before, after);
        assert.notEqual(changed, report(bin));
        stub(bin, 0, changed);
        collect(1);
        reject();
      }));
  }

  test("verify-1-r2: removing the separate collection digest invalidates an otherwise intact result", () =>
    temporary(ctx => {
      const { collect, reject } = sandbox(ctx, copyRunner(ctx));
      const { dir } = collect();
      fs.rmSync(join(dirname(dir), "collection.sha256"), { force: true });
      reject();
    }));

  test("verify-1: rehashing two summary-only logs from failed commands cannot certify the baseline", () =>
    temporary(ctx => {
      const { invoke, evidence, options } = copyRunner(ctx);
      const proof = history(ctx.scratch, evidence);
      for (const [name, log] of Object.entries(historicalLogs)) {
        const child = spawnSync(process.execPath, ["-e", "console.log(process.argv[1]); process.exitCode = 1", summaries[name]], options);
        assert.equal(child.status, 1);
        fs.writeFileSync(join(evidence, log), child.stdout);
        proof.inputs[log] = sha256(child.stdout);
      }
      fs.writeFileSync(join(evidence, "baseline-inputs.json"), JSON.stringify(proof));
      const result = invoke("baseline");
      assert.deepEqual([result.exit, result.status], [1, "unverified"]);
    }));

  for (const [suite, bin] of [["installer", "vitest"], ["welcome", "playwright"]]) {
    test(`${suite}: a real nonzero exit retires the previous pass despite all individual success lines`, () =>
      temporary(ctx => {
        const runner = copyRunner(ctx);
        const { collect, reject, stub } = sandbox(ctx, runner);
        collect();
        assert.equal(runner.invoke("baseline").exit, 0);
        stub(bin, 9);
        const { record } = collect(1);
        assert.equal(record[suite].end.exit, 9);
        assert.equal(record[suite].counts.complete, true);
        reject();
      }));

    test(`${suite}: even an updated receipt cannot turn just the summary into a completed run`, () =>
      temporary(ctx => {
        const { collect, reject } = sandbox(ctx, copyRunner(ctx));
        const { dir, path, record } = collect();
        const item = record[suite];
        const text = `${JSON.stringify(item.start)}\n${summaries[suite]}\n\n${JSON.stringify(item.end)}\n`;
        fs.writeFileSync(join(dir, item.log), text);
        item.bytes = Buffer.byteLength(text);
        item.sha256 = sha256(text);
        fs.writeFileSync(path, JSON.stringify(record));
        reject();
      }));
  }

  test("repeated individual results cannot replace a missing case even with matching totals and digest", () =>
    temporary(ctx => {
      const { collect, reject } = sandbox(ctx, copyRunner(ctx));
      const { dir, path, record } = collect();
      const log = join(dir, record.installer.log);
      const text = fs.readFileSync(log, "utf8").replace("install 76 ", "install 75 ");
      assert.notEqual(sha256(text), record.installer.sha256);
      fs.writeFileSync(log, text);
      record.installer.sha256 = sha256(text);
      fs.writeFileSync(path, JSON.stringify(record, null, 2) + "\n");
      reject();
    }));

  test("a missing exit, incorrect command, incorrect counts, digest mismatch or missing log blocks verification", () =>
    temporary(ctx => {
      const { collect, reject } = sandbox(ctx, copyRunner(ctx));
      const { dir, path, record } = collect();
      for (const change of [
        r => delete r.installer.end.exit,
        r => { r.welcome.start.argv[2] = "other.spec.ts"; },
        r => { r.welcome.counts.passed = 5; },
        r => { r.installer.sha256 = "0".repeat(64); },
      ]) {
        const copy = structuredClone(record);
        change(copy);
        fs.writeFileSync(path, JSON.stringify(copy));
        reject();
      }
      fs.writeFileSync(path, JSON.stringify(record));
      fs.unlinkSync(join(dir, record.welcome.log));
      reject();
    }));

  test("two independently successful collections cannot be mixed or replayed after interruption", () =>
    temporary(ctx => {
      const runner = copyRunner(ctx);
      const { collect, reject } = sandbox(ctx, runner);
      const a = collect();
      const b = collect();
      assert.equal(runner.invoke("baseline").exit, 0);
      const log = a.record.welcome.log;
      fs.copyFileSync(join(a.dir, log), join(b.dir, log));
      fs.writeFileSync(b.path, JSON.stringify({ ...b.record, welcome: a.record.welcome }));
      reject();
      fs.writeFileSync(b.path, JSON.stringify(b.record, null, 2) + "\n");
      fs.mkdirSync(join(runner.evidence, "prerequisites", `00000003-${randomUUID()}`));
      reject();
    }));

  test("later source changes require fresh collection and preserve the original comparison and real count", () =>
    temporary(ctx => {
      const runner = copyRunner(ctx);
      const { collect, reject, stub } = sandbox(ctx, runner);
      const first = collect();
      const file = "remote/install-service.test.mjs";
      fs.appendFileSync(join(ctx.scratch, file), "new test");
      reject();
      stub("vitest", 0, report("vitest", 78));
      const next = collect();
      assert.equal(runner.invoke("baseline").exit, 0);
      const prior = JSON.parse(fs.readFileSync(runner.receipt(1))).baseline.prior;
      assert.equal(prior.installer.passed, 78);
      assert.deepEqual(prior.changedSinceHandoff, [file]);
      assert.notEqual(first.record.inputs.sources[file], next.record.inputs.sources[file]);
      assert.equal(first.record.inputs.inputs, next.record.inputs.inputs);
      const manifest = join(runner.evidence, "baseline-inputs.json");
      const proof = JSON.parse(fs.readFileSync(manifest));
      proof.inputs[file] = sha256(fs.readFileSync(join(ctx.scratch, file)));
      fs.writeFileSync(manifest, JSON.stringify(proof));
      reject();
    }));
}
