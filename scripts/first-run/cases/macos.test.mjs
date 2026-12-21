import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "vitest";
import { run } from "./macos.mjs";
import { liveInstallMacos, liveLaunchMacos } from "../../../setup/hosts/macos.mjs";

const dirs = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function makeContext(mode = "fixture") {
  const scratch = fs.mkdtempSync(join(tmpdir(), "macos-case-"));
  dirs.push(scratch);
  return {
    mode,
    scratch,
    ports: [15881, 15882],
    now: () => Date.UTC(2026, 11, 18),
  };
}

test("macos QA case refuses live certification and returns unverified", async () => {
  const result = await run({ mode: "live" });
  assert.equal(result.status, "unverified");
  assert.equal(result.checks, 1);
});

test("macos QA case passes all offline fixture checks without enabling live installation", async () => {
  const ctx = makeContext("fixture");
  const result = await run(ctx);
  assert.equal(result.status, "pass");
  assert.ok(result.checks >= 29);
  assert.equal(liveInstallMacos().supported, false);
  assert.equal(liveLaunchMacos().supported, false);
});
