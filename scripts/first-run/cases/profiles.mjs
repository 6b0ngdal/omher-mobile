import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import { inspectHost } from "../../../setup/inspect.mjs";
import { planProfiles } from "../../../setup/profiles.mjs";
import { createFixture, differences, matrixA, snapshot } from "../fixtures/matrix.mjs";

// Only this fixture adapter knows the synthetic layout. The executables are
// inert stubs; these diagnostic results are not real logins or tool runs.
export function profileFixture(ctx, id) {
  const { dir, home, state } = createFixture(ctx, id);
  const read = path => fs.readFileSync(join(dir, path), "utf8");
  const json = path => JSON.parse(read(path));
  const exists = path => fs.existsSync(join(dir, path));
  const user = json("users/u1/identity.json");
  const other = json("users/u2/identity.json");
  assert.equal(user.name, other.name);
  assert.equal(user.bot.name, other.bot.name);
  assert.notEqual(user.uid, other.uid);
  assert.notEqual(user.bot.id, other.bot.id);
  const identity = { account: user.uid, providerId: "fixture-provider", machine: "fixture-pc" };
  const request = {
    fixture: true, execution: "local", target: "pc", home, workdir: join(dir, "work"),
    destination: identity.machine, account: user.uid, profile: "default", botId: user.bot.id,
    providerId: identity.providerId, targetVersion: "1.10.0",
    observe() {
      const { admin, writable, owner } = json("host.json");
      const job = json("work/731/job.json");
      const service = exists("mobile/package.json") ? {
        state: exists("mobile/staging/checkpoint") ? "interrupted" : "running",
        version: json("mobile/package.json").version, owner,
      } : { state: "absent" };
      return {
        system: { uid: fs.statSync(home).uid, platform: "linux", distribution: "ubuntu",
          version: "24.04", arch: "x64", supported: true },
        account: json("users/u1/identity.json").uid, machine: identity.machine, admin, writable,
        canExecute: true, power: "awake", network: "online", service,
        desktop: exists("desktop/mode") ? read("desktop/mode") : "none",
        jobs: job.status === "running" && !exists("work/731/result") ? 1 : 0, workOwner: job.owner,
        profileDeleted: exists("history/removed-profile"), conflict: exists("settings/override.json"),
      };
    },
  };
  if (state.desktop) {
    const binding = { ...identity, botId: user.bot.id, mode: state.desktop, running: true, access: "read-only",
      profileId: inspectHost(request).facts.profileIds?.primary };
    fs.writeFileSync(join(dir, "desktop/binding"), JSON.stringify(binding), { flag: "wx" });
    for (const name of ["conversation", "memory", "permissions", "connection"]) {
      fs.writeFileSync(join(dir, "desktop", name), `fixture-${name}`, { flag: "wx", mode: 0o600 });
    }
  }
  function probe({ selection, facts }) {
    assert.equal(facts.mode, "fixture");
    assert.equal(facts.profileValidity, "unverified");
    const installed = json("host.json");
    const primary = "users/u1/.hermes/config.yaml";
    const dedicated = "users/u1/.hermes/profiles/omh-tui";
    const model = path => read(path).trim() === "model: local-test";
    const account = exists(primary) ? "connected" : "absent";
    const owner = { ...identity, account: installed.owner };
    return {
      selection, files: facts.files, account, prerequisites: "verified", location: "standard",
      runtime: "own", messaging: false, locked: false,
      hermes: installed.hermes ? "verified" : "absent", omh: installed.omh ? "verified" : "absent",
      plugin: exists("users/u1/.hermes/plugins/omh/plugin.json"),
      link: installed.hermes ? "matched" : "absent",
      primary: exists(primary) ? { ...owner, valid: model(primary), id: facts.profileIds.primary,
        botId: user.bot.id } : null,
      dedicated: exists(dedicated) ? { ...owner, id: facts.profileIds.dedicated, botId: "bot-dedicated",
        valid: model(`${dedicated}/config.yaml`) && read(`${dedicated}/omh-tui-home.json`).trim() === "{}" } : null,
      desktop: exists("desktop/binding") ? json("desktop/binding") : null,
    };
  }
  return { dir, request, probe };
}

// The job belongs to the pre-existing desktop, not setup. Start it before
// inspection, let it finish across the check, then re-enter setup. Appending
// (not overwriting or deduplicating) makes a second completion observable.
async function finishExistingJob(dir) {
  const job = JSON.parse(fs.readFileSync(join(dir, "work/731/job.json"), "utf8"));
  assert.equal(job.status, "running");
  await Promise.resolve();
  await fs.promises.appendFile(join(dir, "work/731/result"), `${job.owner}:${job.id}\n`);
}

const idle = {
  empty: ["install-hermes", ["hermes", "omh"]],
  hermes: ["install-omh", ["omh"]],
  omh: ["install-hermes", ["hermes"]],
  both: ["verify-runtime", []],
  desktop: ["choose-environment", []],
  "desktop-both": ["verify-runtime", []],
  "desktop-remote": ["choose-host", []],
  "mobile-current": ["verify-services", []],
  "mobile-older": ["review-update", []],
  "mobile-newer": ["keep-version", []],
  "mobile-interrupted": ["inspect-recovery", []],
  "multiple-users": ["choose-account", []],
};

function expected({ install, variant }, busy) {
  if (variant === "admin") return ["choose-account", []];
  if (variant === "denied") return ["check-permission", []];
  if (busy && install === "multiple-users") return ["choose-account", []];
  if (["mobile-newer", "mobile-interrupted", "desktop-remote"].includes(install)) return idle[install];
  if (variant === "deleted-profile") return ["choose-profile", []];
  if (variant === "conflict") return ["review-settings", []];
  if (busy && ["empty", "hermes", "omh", "mobile-older"].includes(install)) return ["review-work", []];
  return idle[install];
}

function checkPlan(fixture, row, busy) {
  const { dir, request, probe } = fixture;
  const before = snapshot(dir);
  const result = planProfiles(request, probe);
  const [next, tools] = expected(row, busy);
  assert.deepEqual([result.next, result.tools], [next, tools], row.id);
  const reuse = ["verify-runtime", "verify-services"].includes(next);
  assert.equal(result.status === "verified", reuse, row.id);
  if (!tools.length) assert.deepEqual(result.steps, reuse ? [next] : [], row.id);
  assert.deepEqual(differences(before, snapshot(dir)), [], row.id);
}

async function checkCancellation(ctx) {
  const { dir, request, probe } = profileFixture(ctx, "hermes-standard");
  await finishExistingJob(dir);
  const before = snapshot(dir);
  assert.equal(planProfiles(request, probe).next, "install-omh");
  const result = planProfiles(request, host => ({ ...probe(host), account: "cancelled" }));
  assert.equal(result.status, "cancelled");
  assert.deepEqual([result.tools, result.steps], [[], []]);
  assert.equal(fs.existsSync(join(request.home, ".hermes/profiles/omh-tui")), false);
  assert.deepEqual(differences(before, snapshot(dir)), []);
}

export async function run(ctx) {
  if (ctx.mode !== "fixture") return { status: "unverified", checks: 1 };
  const covered = new Set();
  for (const row of matrixA) {
    const fixture = profileFixture(ctx, row.id);
    const { dir } = fixture;
    const before = snapshot(dir);
    const job = finishExistingJob(dir);
    try {
      checkPlan(fixture, row, true);
    } finally {
      await job;
    }
    checkPlan(fixture, row, false);
    const owner = row.install === "multiple-users" ? "u2" : "u1";
    assert.equal(fs.readFileSync(join(dir, "work/731/result"), "utf8"), `${owner}:731\n`, row.id);
    assert.deepEqual(differences(before, snapshot(dir)), ["work/731/result"], row.id);
    covered.add(`${row.install}:${row.variant}`);
  }
  assert.equal(covered.size, 60);
  assert.equal(matrixA.length, 60);
  await checkCancellation(ctx);
  return { status: "pass", checks: covered.size * 2 + 1 };
}
