import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { startServer } from "../remote/server.mjs";

// Only the built phone is real. Like remote/pwa-e2e.mjs this is a disposable
// relay peer, with no executable, filesystem picker, external URL or AI backend.
export async function phone(build, dist) {
  const port = build === "before" ? 16351 : 16352;
  const origin = `http://127.0.0.1:${port}`;
  const stateDir = mkdtempSync(join(tmpdir(), "timing-"));
  const hostToken = randomUUID();
  const server = await startServer({
    port, origin, dist, stateDir, phoneToken: randomUUID(), hostToken,
    bridgeOf: async () => "ws://127.0.0.1:16353/?token=e2e",
  });
  const host = new WebSocket(`ws://127.0.0.1:${port}/relay?token=${hostToken}&role=host`);
  const close = async () => {
    host.close();
    await server.close();
    rmSync(stateDir, { recursive: true, force: true });
  };
  const fixtures = new Map([
    ["bridge_status", { state: "ready" }], ["remote_status", { mode: "local" }],
    ["sessions_agents", [{ id: "grok", label: "Grok", mode: "terminal", path: "/fixture/grok" }]],
    ["plugin:path|resolve_directory", "/fixture"], ["shells_available", []],
    ["remote_sessions", []], ["accounts_list", []], ["peers_list", []], ["program_resume_records", []],
    ["account_clis", []], ["forward_list", []], ["term_share_take", []], ["term_ports", []],
  ]);
  let term, timer;
  const send = msg => host.send(JSON.stringify(msg));
  const channel = handle => Number(handle.split(":")[1]);
  function output(text) {
    send({ t: "cb", p: term.p, cb: term.data, msg: {
      index: term.index++, message: { __b64: Buffer.from(text).toString("base64") },
    } });
  }
  host.onmessage = ({ data }) => {
    const m = JSON.parse(data);
    if (m.t !== "inv") return;
    const { p, id, args, cmd } = m;
    let ok = fixtures.get(cmd) ?? null;
    if (cmd === "session_start") {
      ok = 731;
      term = { p, id: ok, data: channel(args.onData), exit: channel(args.onExit), index: 0, lines: 0, interrupts: [] };
      send({ t: "term", p, id: ok, boot: "fixture", data: term.data, exit: term.exit,
        at: 0, through: 0, ended: false, next: 0, exitNext: 0 });
    }
    if (cmd === "session_write" && args.data.includes("\x03")) {
      term.interrupts.push({ during: term.lines, sameTarget: p === term.p && args.id === term.id && args.data === "\x03" });
      output("INT731\r\n");
    }
    send({ t: "res", p, id, ok });
    if (cmd === "session_start") output("READY731\r\n");
  };
  try {
    await once(host, "open", { signal: AbortSignal.timeout(5000) });
  } catch (error) {
    await close();
    throw error;
  }
  return {
    origin,
    pump() {
      if (!term || term.lines) throw new TypeError("Expected a fresh mock terminal");
      const batch = () => {
        const from = term.lines;
        term.lines += 100;
        output(Array.from({ length: 100 }, (_, i) => `row-${from + i + 1} 0123456789\r\n`).join(""));
        if (term.lines < 20000) timer = setTimeout(batch, 10);
      };
      batch();
    },
    receipt() {
      return { lines: term.lines, writes: term.interrupts.length, ...term.interrupts[0] };
    },
    async close() {
      clearTimeout(timer);
      await close();
    },
  };
}
