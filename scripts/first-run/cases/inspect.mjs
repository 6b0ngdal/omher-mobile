import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import { inspectHost } from "../../../setup/inspect.mjs";
import { openJourney } from "../../../setup/journey.mjs";
import { createFixture, differences, matrixA, sha256, snapshot, targetsB } from "../fixtures/matrix.mjs";

const ubuntu = { platform: "linux", distribution: "ubuntu", version: "24.04" };
const systems = {
  "windows-11-x64": { platform: "win32", edition: "11", release: "10.0.22631", arch: "x64" },
  "macos-arm64": { platform: "darwin", arch: "arm64" },
  "macos-x64": { platform: "darwin", arch: "x64" },
  "ubuntu-24.04-x64": { ...ubuntu, arch: "x64" },
  "ubuntu-24.04-arm64": { ...ubuntu, arch: "arm64" },
  "linux-server-x64": { ...ubuntu, arch: "x64" },
};

// Independent acceptance table, not derived from the probe's output. A running
// job on every fixture precludes silently restarting an older installation.
const standard = {
  empty: ["verified", "check-tools"],
  hermes: ["verified", "check-account"],
  omh: ["verified", "locate-hermes"],
  both: ["verified", "verify-profiles"],
  desktop: ["user", "check-coexistence"],
  "desktop-both": ["user", "check-coexistence"],
  "desktop-remote": ["user", "choose-host"],
  "mobile-current": ["verified", "verify-services"],
  "mobile-older": ["user", "review-work"],
  "mobile-newer": ["blocked", "keep-version"],
  "mobile-interrupted": ["recovering", "inspect-recovery"],
  "multiple-users": ["blocked", "choose-account"],
};

function expected({ install, variant }) {
  if (variant === "admin") return ["blocked", "choose-account"];
  if (variant === "denied") return ["blocked", "check-permission"];
  if (["empty", "hermes", "omh", "both", "mobile-current", "mobile-older"].includes(install)) {
    if (variant === "deleted-profile") return ["user", "choose-profile"];
    if (variant === "conflict") return ["blocked", "review-settings"];
  }
  return standard[install];
}

// Only this fixture adapter knows the synthetic layout. The production probe
// never reads host.json, job records or another user's identity.
function requestFor({ home, dir }, platform) {
  const server = platform === "linux-server-x64";
  const exists = path => fs.existsSync(join(dir, path));
  const json = path => JSON.parse(fs.readFileSync(join(dir, path), "utf8"));
  return {
    fixture: true, home, workdir: join(dir, "work"), execution: server ? "remote" : "local",
    target: server ? "server" : "pc", destination: platform, account: "u1", profile: "default",
    targetVersion: "1.10.0",
    observe() {
      const { owner, writable, admin } = json("host.json");
      const service = { state: "absent" };
      const job = json("work/731/job.json");
      if (exists("mobile/package.json")) {
        const pkg = json("mobile/package.json");
        assert.equal(pkg.name, "bongdal-pocket");
        service.owner = owner;
        service.version = pkg.version;
        service.state = exists("mobile/staging/checkpoint") ? "interrupted" : "running";
      }
      return {
        system: { ...systems[platform], uid: fs.lstatSync(home).uid, supported: true },
        account: json("users/u1/identity.json").uid, machine: platform, admin, writable, canExecute: true,
        power: "awake", network: "online", service,
        jobs: job.status === "running" ? 1 : 0, workOwner: job.owner,
        desktop: exists("desktop/mode") ? fs.readFileSync(join(dir, "desktop/mode"), "utf8") : "none",
        profileDeleted: exists("history/removed-profile"), conflict: exists("settings/override.json"),
      };
    },
  };
}

function checkOwnership(ctx) {
  const fixture = createFixture(ctx, "both-standard");
  const request = requestFor(fixture, "ubuntu-24.04-x64");
  const open = () => openJourney(request, ctx.now);
  const owner = open();
  let running;
  try {
    assert.equal(owner.owner, true);
    running = owner.advance(owner.view().event, "start");
    const before = snapshot(fixture.dir);
    const follower = open();
    assert.equal(follower.owner, false);
    assert.deepEqual(follower.view().event, running);
    assert.deepEqual(differences(before, snapshot(fixture.dir)), []);
    assert.equal(owner.advance(running, "cancel").status, "cancelled");
    assert.equal(owner.advance(running, "verify", sha256("late")), null);
  } finally {
    owner.close();
  }
  const resumed = open();
  try {
    const active = resumed.advance(resumed.view().event, "start");
    assert.equal(active.sequence, running.sequence);
    assert.equal(resumed.advance(running, "verify", sha256("old")), null);
    assert.deepEqual(resumed.view().event, active);
  } finally {
    resumed.close();
  }
  const checkpoint = join(fixture.home, ".bongdal-pocket-setup-fixture/checkpoint");
  const altered = JSON.parse(fs.readFileSync(checkpoint));
  altered.data.event.stage = "reply";
  altered.data.event.status = "verified";
  altered.data.selection = sha256("other");
  fs.writeFileSync(checkpoint, JSON.stringify(altered));
  fs.truncateSync(join(fixture.home, ".hermes/config.yaml"));
  const fresh = open();
  try {
    assert.equal(fresh.view().event.stage, "inspect");
    assert.equal(fresh.view().event.next, "connect-account");
  } finally {
    fresh.close();
  }
  return 3;
}

function checkCreation(ctx, scenario) {
  const { home, dir } = createFixture(ctx, "both-standard");
  const request = requestFor({ home, dir }, "ubuntu-24.04-x64");
  request.profile = "omh-tui";
  const profile = join(home, ".hermes/profiles/omh-tui");
  const marker = join(profile, "omh-tui-home.json");
  fs.renameSync(profile, `${profile}.saved`);
  const open = () => openJourney(request, ctx.now);
  let owner = open();
  try {
    const preparing = owner.advance(owner.view().event, "start");
    assert.equal(preparing.stage, "prepare");
    if (scenario === "unexpected-creation") {
      for (const stage of ["prepare", "account", "phone"]) {
        const event = owner.advance(owner.view().event, "verify", sha256(stage));
        assert.equal(event.stage, stage);
        owner.advance(event, "start");
      }
      const reply = owner.view().event;
      assert.equal(reply.stage, "reply");
      fs.renameSync(`${profile}.saved`, profile);
      assert.equal(owner.advance(reply, "verify", sha256("late")).next, "choose-target");
      return;
    }
    fs.renameSync(`${profile}.saved`, profile);
    if (scenario === "resume") {
      owner.close();
      owner = open();
      assert.equal(owner.view().event.next, "verify-profiles");
      assert.equal(owner.advance(preparing, "verify", sha256("old")), null);
      return;
    }
    if (scenario === "changed-primary") fs.appendFileSync(join(home, ".hermes/config.yaml"), "\n");
    if (scenario === "changed-target") request.profile = "default";
    const result = owner.advance(preparing, "verify", sha256("prepared"));
    if (scenario !== "created") {
      assert.equal(result.next, "choose-target");
      return;
    }
    assert.equal(result.status, "verified");
    const connecting = owner.advance(result, "start");
    fs.writeFileSync(marker, '{"profile":"replacement"}');
    assert.equal(owner.advance(connecting, "verify", sha256("stale")).next, "choose-target");
    assert.equal(owner.advance(owner.view().event, "cancel").status, "cancelled");
    owner.close();
    owner = open();
    assert.equal(owner.view().event.next, "choose-target");
  } finally {
    owner.close();
  }
}

export function run(ctx) {
  if (ctx.mode !== "fixture") return { status: "unverified", checks: 1 };
  assert.equal(new Set(matrixA.map(row => row.id)).size, 60);
  assert.deepEqual([...targetsB].sort(), Object.keys(systems).sort());
  const coverage = new Set();
  for (const row of matrixA) {
    const fixture = createFixture(ctx, row.id);
    const before = snapshot(fixture.dir);
    for (const platform of targetsB) {
      const { facts, decision } = inspectHost(requestFor(fixture, platform));
      const id = `${row.id}:${platform}`;
      assert.equal(facts.mode, "fixture", id);
      assert.equal(facts.platform, platform, id);
      assert.deepEqual([decision.status, decision.next], expected(row), id);
      if (!["denied", "admin"].includes(row.variant)) {
        assert.equal(facts.jobs, 1, id);
        assert.equal(facts.workOwner, row.install === "multiple-users" ? "other" : "self", id);
        assert.equal(facts.hermes === "executable", fixture.state.hermes, id);
        assert.equal(facts.omh === "executable", fixture.state.omh, id);
        assert.equal(facts.installedVersion, fixture.state.mobile, id);
        assert.equal(facts.profileDeleted, fixture.state.profileDeleted, id);
        assert.equal(facts.conflict, fixture.state.conflict, id);
      }
      assert.deepEqual(differences(before, snapshot(fixture.dir)), [], id);
      coverage.add(id);
    }
  }
  assert.equal(coverage.size, 360);
  const scenarios = ["created", "resume", "changed-primary", "changed-target", "unexpected-creation"];
  for (const scenario of scenarios) checkCreation(ctx, scenario);
  return { status: "pass", checks: coverage.size + checkOwnership(ctx) + scenarios.length };
}
