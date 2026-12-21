import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const { test } = await (process.env.VITEST ? import("vitest") : import("node:test"));
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

test("qa.mjs handoff passes in isolated fixture mode and blocks --live", () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "omher-handoff-qa-"));
  const env = {
    ...process.env,
    HOME: path.join(scratch, "home"),
    TMPDIR: path.join(scratch, "tmp"),
    XDG_CONFIG_HOME: path.join(scratch, "xdg-config"),
    XDG_CACHE_HOME: path.join(scratch, "xdg-cache"),
    XDG_STATE_HOME: path.join(scratch, "xdg-state"),
  };
  for (const dir of [env.HOME, env.TMPDIR, env.XDG_CONFIG_HOME, env.XDG_CACHE_HOME, env.XDG_STATE_HOME]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  try {
    const out = execFileSync(process.execPath, [path.join(root, "scripts/first-run/qa.mjs"), "handoff"], {
      cwd: root, env, encoding: "utf8",
    });
    const parsed = JSON.parse(out.trim());
    assert.equal(parsed.status, "pass");
    const recordPath = path.join(
      root, ".omo/evidence/first-run/1050/linux-x64/local", `handoff-${parsed.runId}.json`,
    );
    const record = JSON.parse(fs.readFileSync(recordPath, "utf8"));
    assert.equal(record.status, "pass");
    assert.ok(record.checks >= 20);
    assert.equal(record.cleanup.workerExited, true);
    assert.equal(record.cleanup.portsReleased, true);
    assert.equal(record.cleanup.scratchRemoved, true);

    let liveFailed = false;
    try {
      execFileSync(process.execPath, [path.join(root, "scripts/first-run/qa.mjs"), "handoff", "--live"], {
        cwd: root, env, encoding: "utf8",
      });
    } catch (err) {
      liveFailed = true;
      const liveParsed = JSON.parse(err.stdout.trim());
      assert.equal(liveParsed.status, "unverified");
      assert.equal(liveParsed.reason, "live-not-authorized");
    }
    assert.equal(liveFailed, true);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});
