import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { planRehearsal, run } from "./cases/package.mjs";
import { makeScratch, stageSupport, supportInventory } from "./package.mjs";
import { bundle, scenario } from "./cases/lifecycle.mjs";
import { runSetup } from "../../setup/run.mjs";

const { test } = await (process.env.VITEST ? import("vitest") : import("node:test"));
const root = fileURLToPath(new URL("../../", import.meta.url)).slice(0, -1);

async function temporary(check) {
  const scratch = makeScratch(root, "package-test-");
  try {
    await check(scratch);
  } finally {
    fs.rmSync(scratch, { recursive: true });
  }
}

test("documentation inventory contains only the English illustration and practice icons", () => {
  const images = [...supportInventory(root).keys()].filter(name => name.startsWith("docs/images/"));
  assert.deepEqual(images.sort(), ["jeju-en", "mobile", "paste", "tool"].map(name => `docs/images/start/${name}.svg`));
});

test("live requests cannot reach a fixture or the filesystem", async () => {
  assert.equal((await run({ mode: "live", get scratch() { assert.fail(); } })).status, "unverified");
});

test("the repository setup guard admits scratch and actually verifies a fresh installation", () =>
  temporary(async scratch => {
    const now = () => Date.UTC(2026, 11, 18);
    const target = "linux-server-x64";
    const pc = scenario({ scratch, now }, target);
    const { version } = JSON.parse(fs.readFileSync(join(root, "package.json")));
    const artifact = bundle(target, version);
    const result = await runSetup({
      mode: "fixture", now, host: pc.host, probe: pc.probe,
      request: { ...pc.request, targetVersion: version }, ...artifact,
    });
    assert.equal(result.reason, "installed");
    assert.equal(result.status, "fixture");
    assert.equal(result.event.status, "verified");
    assert.equal(result.version, version);
    assert.equal(result.live, "unverified");
    pc.check(version);
    assert.ok(fs.readFileSync(join(pc.store, `version-${version}`, "bundle")).equals(artifact.pkg.bytes));
  }));

test("an unlisted second-hop guide asset stops staging instead of silently publishing a broken link", () =>
  temporary(scratch => {
    const source = join(scratch, "source");
    stageSupport(root, source);
    fs.appendFileSync(join(source, "docs/start/index.html"), '<img src="../images/start/extra.svg">');
    assert.throws(() => stageSupport(source, join(scratch, "bundle")), /unpackaged local reference/);
  }));

test("a linked guide cannot import a private file into an allowed public name", () =>
  temporary(scratch => {
    const source = join(scratch, "source");
    stageSupport(root, source);
    const guide = join(source, "INSTALL-AGENT.md");
    fs.unlinkSync(guide);
    fs.symlinkSync("LICENSE", guide);
    assert.throws(() => stageSupport(source, join(scratch, "bundle")), /unlinked file/);
  }));

const expected = {
  "windows-11-x64": "windows-x64", "macos-x64": "macos-x64", "macos-arm64": "macos-arm64",
  "ubuntu-24.04-x64": "linux-x64", "ubuntu-24.04-arm64": "linux-arm64", "linux-server-x64": "linux-x64",
};
for (const [platform, target] of Object.entries(expected)) {
  test(`${platform}: staged setup selects the right bytes from the shared inventory and recovers`, () =>
    temporary(async scratch => {
      const tree = join(scratch, "candidate");
      stageSupport(root, tree);
      fs.copyFileSync(join(root, "package.json"), join(tree, "package.json"));
      const plan = await planRehearsal(tree, () => Date.UTC(2026, 11, 18));
      assert.deepEqual([...plan.platforms].sort(), Object.keys(expected).sort());
      await plan.exercise(platform);
      const homes = join(tree, ".omo/scratch/package");
      assert.equal(fs.readdirSync(homes).length, 2);
      for (const dir of fs.readdirSync(homes)) {
        const store = join(homes, dir, "users/u1/.mobile-lifecycle-fixture");
        const { version } = JSON.parse(fs.readFileSync(join(store, "active.json")));
        const bytes = fs.readFileSync(join(store, `version-${version}`, "bundle"), "utf8");
        assert.equal(bytes, `fixture:${target}:${version}`);
        assert.equal(fs.existsSync(join(store, "pending.json")), false);
      }
    }));
}
