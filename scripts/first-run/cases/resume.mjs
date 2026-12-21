import { greetingTarget, sendGreeting } from "../../../src/home/firstReply.ts";
import { commitStep, ECHO_WAIT_MS } from "../../../src/sessions/termDeliver.ts";

// Q cannot start a browser. Interrupt the phone's real greeting transaction
// on either side of submission, including a late receipt on the old socket.
async function interrupted(at) {
  const bot = "fixture";
  const text = "731";
  const row = { thread: "new", message_count: 0 };
  const writes = [];
  const states = [];
  let status;
  let closed = false;
  const client = {
    onStatus(fn) { status = fn; return () => {}; },
    onAny() { return () => {}; },
    async connect() { status("open"); },
    close() { closed = true; },
    async request(op, params) {
      switch (op) {
        case "bots.list": return { bots: [{ name: bot, status: "online" }] };
        case "bots.ready": return { ok: true };
        case "thread.list": return { threads: [] };
        case "thread.create": return row;
        case "thread.open":
          if (at === "before") status("closed");
          return { ...row, session_id: row.thread, messages: [] };
        case "chat.send":
          writes.push(params);
          status("closed");
          return { input_id: "late" };
        default: throw new Error("unexpected operation");
      }
    },
  };
  const stop = sendGreeting(client, bot, "fixture", text, state => states.push(state.kind));
  try {
    await new Promise(resolve => setImmediate(resolve));
    status("open");
    await new Promise(resolve => setImmediate(resolve));
    return closed && states.length === 2 && states[0] === "sending" && (
      at === "before" ? writes.length === 0 && states[1] === "unavailable"
        : writes.length === 1 && writes[0].bot === bot && writes[0].session === row.thread &&
          writes[0].text === text && states[1] === "unknown"
    );
  } finally {
    stop();
  }
}

export async function run(ctx) {
  if (ctx.mode !== "fixture") return { status: "unverified", checks: 1 };
  const bots = [{ name: "one" }, { name: "two" }];
  const front = { agent: "codex", run: 1, conv: "practice", target: {} };
  const look = { front, running: true, rev: 1, holding: true, screen: () => ({ shown: "732" }) };
  const step = (view, waited = 0) => commitStep(view, front, "732", 1, waited);
  const checks = [
    greetingTarget([...bots].reverse(), "two") === bots[1],
    greetingTarget([bots[1]], "two") === bots[1],
    greetingTarget([bots[0]], "two") === undefined,
    greetingTarget([bots[0], { name: "two", host: { peer: "another" } }], "two") === undefined,
    await interrupted("before"),
    await interrupted("after"),
    step(look) === "enter",
    step(null) === "closed",
    step({ ...look, front: { ...front, target: {} } }) === "changed",
    step({ ...look, front: { ...front, conv: "other" } }) === "changed",
    step({ ...look, rev: 2 }) === "input",
    step({ ...look, screen: () => ({ shown: "73" }) }) === "wait",
    step(look, ECHO_WAIT_MS) === "no_echo",
  ];
  return { status: checks.every(Boolean) ? "pass" : "fail", checks: checks.length };
}
