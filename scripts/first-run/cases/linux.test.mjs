import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "./linux.mjs";

const { test, afterEach } = await (process.env.VITEST ? import("vitest") : import("node:test"));
const scratchDirs = [];
afterEach(() => {
  for (const dir of scratchDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

test("live requests stop before creating fixtures", async () => {
  await assert.rejects(run({ mode: "live", get scratch() { assert.fail("unexpected disk access"); } }),
    { code: "ERR_ASSERTION", actual: "live", expected: "fixture" });
});

test("disposable Linux drill restores the original version and leaves the removed profile absent", async () => {
  const scratch = fs.mkdtempSync(join(tmpdir(), "linux-drill-"));
  scratchDirs.push(scratch);
  const result = await run({ scratch, mode: "fixture", now: () => 1_798_000_000_000, ports: [18081, 18082] });
  assert.equal(result.status, "pass");
  const homes = fs.readdirSync(scratch).map(name => join(scratch, name));
  const old = homes.find(dir => fs.existsSync(join(dir, "history/removed-profile")));
  assert.equal(JSON.parse(fs.readFileSync(join(old, "mobile/package.json"), "utf8")).version, "1.9.9");
  assert.equal(fs.existsSync(join(old, "users/u1/.hermes/profiles/omh-tui")), false);
  assert.equal(fs.existsSync(join(old, "previous")), false);
  assert.equal(homes.filter(dir => fs.existsSync(join(dir, "mobile"))).length, 1);
});
