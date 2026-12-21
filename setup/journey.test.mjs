import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { tmpdir } from "node:os";
import { createFixture, snapshot } from "../scripts/first-run/fixtures/matrix.mjs";
import { openJourney } from "./journey.mjs";

const proof = "7".repeat(64);

function setup(t) {
  const scratch = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), "journey-test-"));
  const { dir, home } = createFixture({ scratch, now: () => 1 }, "both-standard");
  const host = {
    machine: "private-pc", account: "u1", admin: false, writable: true, canExecute: true,
    system: { uid: fs.statSync(home).uid, platform: "darwin", arch: "arm64", supported: true },
    jobs: 1, workOwner: "u1", power: "awake", network: "online", desktop: "none", service: { state: "absent" },
    conflict: false, profileDeleted: false,
  };
  const request = {
    fixture: true, execution: "local", target: "pc", destination: host.machine, profile: "private-profile",
    account: host.account, home, workdir: join(dir, "work"), targetVersion: "1.10.0", observe: () => host,
  };
  const sessions = [];
  t.after(() => {
    for (const session of sessions) session.close?.();
    fs.rmSync(scratch, { recursive: true, force: true });
  });
  let time = 1700000000000;
  const folder = join(home, ".bongdal-pocket-setup-fixture");
  return {
    request, host, folder, checkpoint: join(folder, "checkpoint"),
    tick: ms => { time += ms; },
    open() {
      const session = openJourney(request, () => time);
      sessions.push(session);
      return session;
    },
  };
}

test("two processes elect one writer and a killed writer is rechecked rather than trusted", async t => {
  const { host, request, open } = setup(t);
  const code = `
    import { openJourney } from ${JSON.stringify(new URL("./journey.mjs", import.meta.url).href)};
    process.once("message", ({ request, host }) => {
      const session = openJourney({ ...request, observe: () => host });
      process.once("message", () => { session.close?.(); process.disconnect(); });
      process.send(session.owner);
    });
  `;
  const children = [1, 2].map(() => spawn(process.execPath, ["--input-type=module", "-e", code],
    { stdio: ["ignore", "ignore", "inherit", "ipc"] }));
  const closed = children.map(child => once(child, "close"));
  t.after(async () => {
    children.forEach(child => child.kill());
    await Promise.all(closed);
  });
  const answers = children.map(child => once(child, "message", { signal: AbortSignal.timeout(5000) }));
  for (const child of children) child.send({ request, host });
  const owners = (await Promise.all(answers)).map(([owner]) => owner);
  assert.deepEqual(owners.slice().sort(), [false, true]);
  const follower = open();
  assert.equal(follower.owner, false);
  assert.equal(follower.view().event.status, "verified");
  children[owners.indexOf(false)].send("close");
  children[owners.indexOf(true)].kill("SIGKILL");
  await Promise.all(closed);
  host.network = "offline";
  const next = open();
  assert.equal(next.owner, true);
  assert.equal(next.view().event.next, "check-network");
});

test("a second request only watches, including the last check time and cancel option when stalled", t => {
  const { open, tick, folder } = setup(t);
  const writer = open();
  const start = writer.advance(writer.view().event, "start");
  const before = snapshot(folder);
  const observer = open();
  tick(30_000);
  assert.equal(observer.advance, undefined);
  assert.deepEqual(observer.view(), { event: start, lastCheckedAt: 1700000000000, stalled: true, canCancel: true });
  assert.deepEqual(snapshot(folder), before);
  writer.advance(start, "cancel");
  assert.equal(observer.view().event.status, "cancelled");
  assert.equal(writer.advance(start, "verify", proof), null);
  assert.equal(writer.advance(writer.view().event, "start"), null);
});

test("out of order or superseded completions cannot move the checkpoint", t => {
  const { open, folder } = setup(t);
  const first = open();
  const old = first.advance(first.view().event, "start");
  first.close();
  const current = open();
  const running = current.advance(current.view().event, "start");
  assert.equal(running.attempt, old.attempt + 1);
  assert.equal(running.sequence, old.sequence);
  const before = snapshot(folder);
  for (const event of [old, { ...running, sequence: 1 }, { ...running, sequence: 3 }]) {
    assert.equal(current.advance(event, "verify", proof), null);
  }
  assert.equal(first.advance(old, "verify", proof), null);
  assert.deepEqual(snapshot(folder), before);
});

test("one private atomic checkpoint survives, not paths, host identity, diagnostics or past records", t => {
  const { open, folder, checkpoint } = setup(t);
  const writer = open();
  const event = writer.advance(writer.view().event, "start");
  assert.equal(writer.advance(event, "verify", "private-text"), null);
  const before = fs.statSync(checkpoint);
  const verified = writer.advance(event, "verify", proof);
  writer.close();
  assert.deepEqual(verified, { version: 1, attempt: event.attempt, sequence: 3, stage: "prepare", status: "verified",
    reason: "confirmed", next: "connect-account", evidence: proof });
  assert.notEqual(fs.statSync(checkpoint).ino, before.ino);
  assert.deepEqual(fs.readdirSync(folder).sort(), ["checkpoint", "key"]);
  assert.equal(fs.statSync(folder).mode & 0o077, 0);
  assert.equal(fs.statSync(checkpoint).mode & 0o077, 0);
  assert.doesNotMatch(fs.readFileSync(checkpoint, "utf8"), /private-|users|draft|attachment/);
});

test("tampered, truncated and previously verified checkpoints all require fresh files and service state", t => {
  const { open, request, checkpoint, host } = setup(t);
  const first = open();
  first.close();
  const altered = JSON.parse(fs.readFileSync(checkpoint));
  altered.data.event.stage = "reply";
  altered.data.event.attempt = -1;
  fs.writeFileSync(checkpoint, JSON.stringify(altered));
  fs.truncateSync(join(request.home, ".hermes/config.yaml"));
  const fresh = open();
  assert.equal(fresh.view().event.next, "connect-account");
  fresh.close();
  fs.writeFileSync(checkpoint, "{");
  host.service = { owner: "u2", state: "running", version: "1.10.0" };
  const blocked = open();
  assert.equal(blocked.view().event.reason, "other-owner");
  blocked.close();
  host.service.owner = "u1";
  host.service.state = "interrupted";
  assert.equal(open().view().event.status, "recovering");
});

for (const key of ["profile", "destination"]) {
  test(`changed ${key} requires explicit selection across restarts`, t => {
    const { request, open, host } = setup(t);
    open().close();
    request[key] = "changed";
    host.machine = request.destination;
    const waiting = open();
    assert.equal(waiting.view().event.next, "choose-target");
    waiting.close();
    const again = open();
    const prompt = again.view().event;
    assert.equal(again.advance(prompt, "start"), null);
    assert.equal(again.advance(prompt, "confirm-selection").next, "verify-profiles");
  });
}

for (const [profile, path, replacement] of [
  ["default", "config.yaml", "model: other-test\n"],
  ["omh-tui", "profiles/omh-tui/config.yaml", "model: other-test\n"],
  ["omh-tui", "profiles/omh-tui/omh-tui-home.json", '{"id":"other-test"}'],
]) {
  for (const timing of ["resume", "reply"]) {
    test(`${timing} rejects a same-name replacement of ${path}`, t => {
      const { request, open, checkpoint } = setup(t);
      request.profile = profile;
      const writer = open();
      const step = op => writer.advance(writer.view().event, op, proof);
      for (const stage of ["prepare", "account", "phone"]) {
        assert.equal(step("start").stage, stage);
        assert.equal(step("verify").status, "verified");
      }
      const pending = step("start");
      assert.equal(pending.stage, "reply");
      if (timing === "resume") writer.close();
      const file = join(request.home, ".hermes", path);
      fs.writeFileSync(`${file}.new`, replacement);
      fs.renameSync(`${file}.new`, file);
      const active = timing === "resume" ? open() : writer;
      const prompt = timing === "resume" ? active.view().event : step("verify");
      assert.equal(prompt.next, "choose-target");
      assert.equal(prompt.evidence, null);
      assert.equal(active.advance(pending, "verify", proof), null);
      assert.doesNotMatch(fs.readFileSync(checkpoint, "utf8"), /other-test|config\.yaml|omh-tui/);
      fs.appendFileSync(file, "\n");
      const newer = active.advance(prompt, "confirm-selection");
      assert.equal(newer.next, "choose-target");
      assert.equal(active.advance(newer, "confirm-selection").next, "verify-profiles");
    });
  }
}

test("a destination changed during work cannot receive the previous completion", t => {
  const { open, request } = setup(t);
  const owner = open();
  const started = owner.advance(owner.view().event, "start");
  request.destination = "different";
  assert.equal(owner.advance(started, "verify", proof).reason, "selection-changed");
});

test("ownership changes during execution invalidate an otherwise well-formed completion", t => {
  const { open, host } = setup(t);
  const writer = open();
  const started = writer.advance(writer.view().event, "start");
  host.service = { owner: "u2", state: "running", version: "1.10.0" };
  const stopped = writer.advance(started, "verify", proof);
  assert.equal(stopped.status, "blocked");
  assert.equal(stopped.next, "choose-account");
  assert.equal(writer.advance(started, "verify", proof), null);
});

test("an account mismatch cannot claim the other account's folder or see its progress", t => {
  const { open, request, folder } = setup(t);
  request.account = "u2";
  assert.throws(open, TypeError);
  assert.equal(fs.existsSync(folder), false);
  request.account = "u1";
  const owner = open();
  assert.equal(owner.owner, true);
  request.account = "u2";
  assert.throws(open, TypeError);
});

test("preparation, approval, connection and a real reply are distinct sequential checkpoints", t => {
  const owner = setup(t).open();
  const step = op => owner.advance(owner.view().event, op, proof);
  step("start");
  assert.equal(step("skip").status, "skipped");
  step("start");
  assert.equal(step("prompt").next, "connect-account");
  assert.equal(step("verify"), null);
  step("start");
  step("verify");
  assert.equal(step("start").stage, "phone");
  assert.equal(step("wait").status, "waiting");
  step("start");
  assert.equal(step("verify").next, "send-first-message");
  assert.equal(step("start").stage, "reply");
  assert.equal(step("skip"), null);
  assert.equal(step("verify").next, "open-app");
  assert.equal(step("start"), null);
});

test("a link to a different user's checkpoint is refused without replacing it", t => {
  const { open, request, checkpoint } = setup(t);
  open().close();
  const target = join(request.home, "../u2/identity.json");
  const before = fs.statSync(target);
  fs.unlinkSync(checkpoint);
  fs.symlinkSync(target, checkpoint);
  assert.throws(open, TypeError);
  assert.equal(fs.statSync(target).ctimeMs, before.ctimeMs);
  assert.equal(fs.lstatSync(checkpoint).isSymbolicLink(), true);
});

test("handover is bounded to an active prepare step, rejects arbitrary text and keeps guards", t => {
  const { open, host, request, checkpoint } = setup(t);
  const writer = open();
  const inspect = writer.view().event;
  assert.equal(writer.advance(inspect, "handover"), null);
  const preparing = writer.advance(inspect, "start");
  assert.equal(writer.advance(preparing, "handover", "custom user prompt"), null);
  const paused = writer.advance(preparing, "handover");
  assert.deepEqual(paused, {
    version: 1, attempt: preparing.attempt, sequence: 3, stage: "prepare",
    status: "user", reason: "agent-inside-mobile", next: "continue-outside-mobile", evidence: null,
  });
  const observer = open();
  assert.equal(observer.owner, false);
  assert.deepEqual(observer.view().event, paused);
  assert.equal(writer.advance(preparing, "handover"), null);
  assert.equal(writer.advance(paused, "verify", proof), null);
  assert.doesNotMatch(fs.readFileSync(checkpoint, "utf8"), /custom user prompt/);

  const resumed = writer.advance(paused, "start");
  const prepared = writer.advance(resumed, "verify", proof);
  assert.equal(writer.advance(prepared, "handover"), null);
  for (const stage of ["account", "phone", "reply"]) {
    const running = writer.advance(writer.view().event, "start");
    assert.equal(running.stage, stage);
    assert.equal(writer.advance(running, "handover"), null);
    if (stage !== "reply") assert.equal(writer.advance(running, "verify", proof).status, "verified");
  }
  writer.close();

  const second = open();
  assert.equal(second.view().event.stage, "inspect");
  const again = second.advance(second.view().event, "start");
  request.destination = "changed-pc";
  host.machine = "changed-pc";
  assert.equal(second.advance(again, "handover").reason, "selection-changed");
});
