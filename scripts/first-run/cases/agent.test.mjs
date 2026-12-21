import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, test } from "vitest";
import { run } from "./agent.mjs";

const root = resolve(import.meta.dirname, "../../..");
const dirs = [];
afterEach(() => {
  for (const dir of dirs.splice(0).reverse()) fs.rmSync(dir, { recursive: true });
});

// runSetup only accepts fixture stores under this checkout's .omo/scratch
// tree. Each run gets its own private folder there, whatever TMPDIR is.
function context(parent = join(root, ".omo", "scratch")) {
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  const scratch = fs.mkdtempSync(join(parent, "agent-"));
  dirs.push(scratch);
  return { scratch, now: () => Date.UTC(2026, 11, 18), mode: "fixture", releasePorts: async () => {} };
}

test("seven tools: same order and outcome for fresh, existing and cancel, plus controls", async () => {
  const result = await run(context());
  assert.equal(result.status, "pass");
  assert.equal(result.setup, "full");
  assert.ok(result.checks > 70, `${result.checks} checks: full setup scenarios must run`);
}, 120_000);

test("a refused fixture store fails the case instead of passing on controls", async () => {
  const parent = fs.mkdtempSync(join(root, ".omo", "qa-other-"));
  dirs.push(parent);
  await assert.rejects(run(context(parent)), /fixture-required/);
}, 60_000);

test("a non-fixture context is never a pass", async () => {
  assert.deepEqual(await run({ mode: "live" }), { status: "unverified", checks: 1 });
});

function qa(...args) {
  const child = spawnSync(process.execPath, ["scripts/first-run/qa.mjs", "agent", ...args], {
    cwd: root, encoding: "utf8", timeout: 150_000,
    env: Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      /^(HOME|TMPDIR|XDG_\w+|COREPACK_ENABLE_NETWORK|PATH|LANG|TZ)$/.test(key))),
  });
  assert.ifError(child.error);
  return { code: child.status, ...JSON.parse(child.stdout) };
}

test("Q agent passes in the shared runner and --live stays unverified", () => {
  const fixture = qa();
  assert.deepEqual([fixture.code, fixture.status], [0, "pass"]);
  const live = qa("--live");
  assert.deepEqual([live.code, live.status, live.reason], [1, "unverified", "live-not-authorized"]);
}, 160_000);
