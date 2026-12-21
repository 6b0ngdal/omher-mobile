import assert from "node:assert/strict";
import { statSync } from "node:fs";
import { join } from "node:path";
import { createFixture, snapshot, sha256 } from "../fixtures/matrix.mjs";
import { openJourney } from "../../../setup/journey.mjs";
import { createProgress } from "../../../setup/progress/index.mjs";
import { showTerminal } from "../../../setup/progress/terminal.mjs";
import { serveProgress } from "../../../setup/progress/local.mjs";

export async function run(ctx) {
  const { dir, home, state } = createFixture(ctx, "mobile-current-standard");
  const workdir = join(dir, "work");
  const original = snapshot(workdir);
  const host = {
    machine: "fixture-pc", account: "u1", admin: false, writable: true, canExecute: true,
    system: { uid: statSync(home).uid, platform: "linux", distribution: "ubuntu",
      version: "24.04", arch: "x64", supported: true },
    jobs: 1, workOwner: state.owner, power: "awake", network: "online", desktop: "none",
    conflict: false, profileDeleted: false,
    service: { owner: state.owner, state: "running", version: state.mobile },
  };
  const request = {
    fixture: true, execution: "local", target: "pc", destination: host.machine,
    profile: "default", account: host.account, home, workdir, targetVersion: "1.10.0", observe: () => host,
  };
  let time = ctx.now();
  const open = () => openJourney(request, () => time);
  const progress = createProgress();
  const text = [];
  const detach = showTerminal(progress, { output: { write: block => text.push(block) } });
  let checks = 0;
  await ctx.releasePorts();
  const local = await serveProgress(progress.read, ctx.ports[0]);
  let session;
  try {
    session = open();
    assert.equal(session.owner, true);
    async function check(status, confirmed, action) {
      const before = snapshot(dir);
      assert.equal(progress.update(session.view()), true);
      const card = progress.read();
      assert.equal(card.state, status);
      assert.equal(card.count, `${confirmed}/5 checked`);
      assert.match(card.action, action);
      const block = text.at(-1);
      assert.deepEqual(block.trimEnd().split("\n"), card.lines);
      assert.equal(card.lines.length, 3);
      for (const line of card.lines) {
        const cells = [...line].reduce((n, c) => n + (c.charCodeAt(0) < 128 ? 1 : 2), 0);
        assert.ok(cells <= 40);
      }
      const length = text.length;
      assert.equal(progress.update(session.view()), false);
      assert.equal(text.length, length);
      for (let tab = 0; tab < 2; tab++) {
        assert.equal((await fetch(local.url)).status, 200);
        const response = await fetch(local.url + "state");
        assert.equal(response.status, 200);
        const body = await response.text();
        assert.doesNotMatch(body, /[a-f0-9]{64}|fixture-pc|attempt|sequence|evidence|users\/|731/);
        assert.deepEqual(JSON.parse(body), card);
      }
      assert.deepEqual(snapshot(dir), before);
      checks++;
    }
    const advance = op => {
      const event = session.view().event;
      assert.ok(session.advance(event, op, sha256(`fixture-${event.stage}`)));
    };
    const waiting = /No action needed/;
    const first = session.view();
    assert.equal(first.event.reason, "same-version");
    await check("verified", 1, waiting);
    advance("start");
    await check("running", 1, waiting);
    time += 29_999;
    assert.equal(progress.update(session.view()), false);
    time++;
    await check("stalled", 1, /cancel/);
    assert.ok(progress.read().hint.includes(new Date(ctx.now()).toTimeString().slice(0, 8)));
    advance("skip");
    await check("skipped", 2, waiting);
    assert.match(progress.read().title, /Already ready/);
    advance("start");
    await check("running", 2, waiting);
    advance("prompt");
    await check("user", 2, /Sign in.*browser/);
    assert.equal(progress.update(first), false);
    advance("cancel");
    await check("cancelled", 2, /Resume/);
    const cancelled = session.view();
    assert.equal(open().owner, false);
    assert.equal(progress.update(first), false);
    session.close();
    session = open();
    await check("verified", 1, waiting);
    assert.equal(progress.update(cancelled), false);
    for (const [i, stage] of ["prepare", "account", "phone", "reply"].entries()) {
      advance("start");
      assert.equal(session.view().event.stage, stage);
      await check("running", i + 1, waiting);
      if (stage === "prepare") {
        assert.ok(session.advance(session.view().event, "handover"));
        await check("user", 1, /^Repeat setup with an AI outside Mobile$/);
        assert.equal(progress.read().hint, "");
        advance("start");
        await check("running", 1, waiting);
        assert.equal(progress.read().hint, "Next: Link account");
      }
      if (stage === "phone") {
        advance("prompt");
        await check("user", 3, /Connect your phone/);
        advance("start");
        await check("running", 3, waiting);
      }
      if (stage === "reply") {
        advance("prompt");
        await check("user", 4, /first phone message/);
        advance("wait");
        await check("waiting", 4, waiting);
        advance("recover");
        await check("recovering", 4, waiting);
        advance("start");
        await check("running", 4, waiting);
      }
      advance("verify");
      await check("verified", i + 2, waiting);
    }
    assert.equal(progress.read().hint, "");
    assert.deepEqual(snapshot(workdir), original);
    return { status: "pass", checks };
  } finally {
    detach();
    session?.close();
    await local.close();
  }
}
