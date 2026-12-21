import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "vitest";
import { inspectHost } from "../../../setup/inspect.mjs";
import { planProfiles } from "../../../setup/profiles.mjs";
import { differences, snapshot } from "../fixtures/matrix.mjs";
import { profileFixture, run } from "./profiles.mjs";

const scratch = [];
afterEach(() => {
  for (const dir of scratch.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function fixture(id) {
  const dir = fs.mkdtempSync(join(tmpdir(), "profile-case-"));
  scratch.push(dir);
  return profileFixture({ scratch: dir, now: () => 100 }, id);
}

test("the fixture case cannot certify live coexistence", async () => {
  assert.equal((await run({ mode: "live" })).status, "unverified");
});

for (const [file, field, next] of [
  ["config.yaml", "primary", "connect-account"],
  ["profiles/omh-tui/config.yaml", "dedicated", "review-profile"],
  ["profiles/omh-tui/omh-tui-home.json", "dedicated", "review-profile"],
]) {
  test(`whitespace in ${file} is present but not a usable profile`, () => {
    const { request, probe, dir } = fixture("both-standard");
    fs.writeFileSync(join(request.home, ".hermes", file), "    ");
    const before = snapshot(dir);
    assert.equal(inspectHost(request).facts[field], "present");
    const result = planProfiles(request, probe);
    assert.equal(result.next, next);
    assert.deepEqual(result.steps, []);
    assert.deepEqual(differences(before, snapshot(dir)), []);
  });
}

for (const field of ["account", "botId"]) {
  test(`same display name cannot substitute the second Desktop ${field} during work`, () => {
    const { dir, request, probe } = fixture("desktop-both-standard");
    const binding = join(dir, "desktop/binding");
    const other = JSON.parse(fs.readFileSync(join(dir, "users/u2/identity.json"), "utf8"));
    const selected = JSON.parse(fs.readFileSync(binding, "utf8"));
    selected[field] = field === "account" ? other.uid : other.bot.id;
    fs.writeFileSync(binding, JSON.stringify(selected));
    const before = snapshot(dir);
    const result = planProfiles(request, probe);
    assert.equal(result.next, "choose-environment");
    assert.deepEqual(result.steps, []);
    assert.deepEqual(differences(before, snapshot(dir)), []);
  });
}

test("a stale Desktop binding cannot follow a replacement at the same path", () => {
  const { request, probe } = fixture("desktop-both-standard");
  const path = join(request.home, ".hermes/config.yaml");
  fs.renameSync(path, `${path}.saved`);
  fs.writeFileSync(path, "model: local-test\n");
  assert.equal(planProfiles(request, probe).next, "choose-environment");
});

test("a missing standard binary is not proof of absence when the runtime still reports it", () => {
  const { request, probe } = fixture("both-standard");
  const path = join(request.home, ".local/bin/omh");
  fs.renameSync(path, `${path}.custom`);
  const result = planProfiles(request, probe);
  assert.equal(result.next, "review-location");
  assert.deepEqual(result.tools, []);
});
