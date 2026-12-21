import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { run } from "./windows.mjs";

// The repository also collects scripts/**/*.test.mjs in its regular Vitest suite.
const { test } = await (process.env.VITEST ? import("vitest") : import("node:test"));

test("scripts/first-run/cases/windows.mjs passes in isolated fixture context and cleans up only inside scratch", async () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "omher-case-win-"));
  try {
    const result = await run({
      root: process.cwd(),
      scratch,
      evidenceDir: scratch,
      env: Object.freeze({}),
      mode: "fixture",
      ports: Object.freeze([0, 0]),
      releasePorts: async () => {},
      now: () => Date.UTC(2026, 11, 18),
    });

    assert.equal(result.status, "pass");
    assert.ok(Number.isSafeInteger(result.checks) && result.checks >= 20);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test("scripts/first-run/cases/windows.mjs returns unverified for non-fixture mode", async () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "omher-case-win-live-"));
  try {
    const result = await run({
      root: process.cwd(),
      scratch,
      evidenceDir: scratch,
      env: Object.freeze({}),
      mode: "live",
      ports: Object.freeze([0, 0]),
      releasePorts: async () => {},
      now: () => Date.UTC(2026, 11, 18),
    });
    assert.equal(result.status, "unverified");
    assert.equal(result.checks, 1);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});
