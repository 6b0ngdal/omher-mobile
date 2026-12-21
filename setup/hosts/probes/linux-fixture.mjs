import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import vm from "node:vm";
import { startServer } from "../../../remote/server.mjs";
import { fixtureBridge } from "./fixture-bridge.mjs";

const source = name => readFileSync(new URL(`../../../remote/${name}.js`, import.meta.url), "utf8");
const token = () => randomBytes(32).toString("hex");
const markerInput = "printf '731\\n' > marker.txt && cat marker.txt\r";

// As in remote/scripts.test.mjs, run the product scripts unchanged. Observe the
// actual term frames, not a synthetic id returned by the native stand-in.
function page(origin, script, globals) {
  const sockets = [];
  const terms = [];
  class LocalSocket extends WebSocket {
    constructor(url, protocols) {
      assert.equal(new URL(url).origin, origin.replace("http:", "ws:"));
      super(url, { protocols: protocols ?? [], headers: { Origin: origin } });
      sockets.push(this);
      this.addEventListener("message", ({ data }) => {
        const frame = JSON.parse(data);
        if (frame.t === "term") terms.push(frame);
      });
    }
  }
  const context = {
    WebSocket: LocalSocket, ArrayBuffer, Uint8Array, TextEncoder, TextDecoder, URL, Headers, crypto, btoa, atob,
    setTimeout, clearTimeout, console, navigator: {}, localStorage: { getItem: () => null, setItem() {} },
    location: new URL(origin), ...globals,
  };
  context.window = context;
  const close = async () => {
    await Promise.all(sockets.filter(ws => ws.readyState !== WebSocket.CLOSED).map(ws => {
      const done = once(ws, "close");
      // Discard the old page, including its automatic reconnect handlers.
      ws.onclose = ws.onerror = ws.onmessage = null;
      ws.close();
      return done;
    }));
  };
  vm.runInNewContext(script, context);
  return { context, terms, close, relay: sockets[0] };
}

async function phone(origin) {
  const html = await (await fetch(origin)).text();
  const script = html.match(/<script>([\s\S]+?)<\/script>/)?.[1];
  assert.ok(script);
  const { context, terms, close } = page(origin, script);
  const api = context.__TAURI_INTERNALS__;
  const bridge = new context.WebSocket(context.__OMHER_REMOTE_BRIDGE__);
  const ready = once(bridge, "open");
  let sequence = 0;
  let output = "";
  const received = Promise.withResolvers();
  const channels = {
    onData: "__CHANNEL__:" + api.transformCallback(event => {
      output += new TextDecoder().decode(event.message);
      received.resolve();
    }),
    onExit: "__CHANNEL__:" + api.transformCallback(() => received.reject(new Error("terminal-exit"))),
  };
  const row = async () => {
    const rows = await api.invoke("remote_sessions", {});
    assert.equal(rows.length, 1);
    assert.equal(terms.length, 1);
    return { ...rows[0], boot: terms[0].boot };
  };
  return {
    close,
    async request(op, params) {
      await ready;
      const id = String(++sequence);
      const result = once(bridge, "message");
      bridge.send(JSON.stringify({ id, op, ...params }));
      const [event] = await result;
      const reply = JSON.parse(event.data);
      assert.equal(reply.id, id);
      assert.equal(reply.ok, true);
      return reply.result;
    },
    async start(cwd) {
      await api.invoke("shell_start", { cwd, link: "abcdefghijklmnop", ...channels });
      return row();
    },
    async writeMarker({ id }) {
      await api.invoke("session_write", { id, data: markerInput });
      await received.promise;
      assert.equal(output, "731\n");
    },
    async attach(link) {
      assert.deepEqual([...context.__OMHER_KEPT__], [link]);
      await api.invoke("kept_attach", { link, ...channels });
      await received.promise;
      const current = await row();
      assert.equal(terms[0].through, new TextEncoder().encode(output).byteLength);
      return { ...current, output };
    },
  };
}

export async function linuxFixture(scratch) {
  const folder = join(scratch, "probe");
  const marker = join(folder, "marker.txt");
  const readMarker = () => readFileSync(marker, "utf8");
  mkdirSync(folder, { mode: 0o700 });
  const dist = join(scratch, "page");
  mkdirSync(dist, { mode: 0o700 });
  writeFileSync(join(dist, "index.html"), "<html><head></head><body></body></html>", { flag: "wx" });
  const origin = "http://127.0.0.1:15831";
  const hostToken = token();
  const callbacks = new Map();
  let nextId = 0;
  let output;
  let pages = 0;
  const native = {
    transformCallback(fn) { callbacks.set(++nextId, fn); return nextId; },
    unregisterCallback(id) { callbacks.delete(id); },
    async invoke(cmd, args) {
      switch (cmd) {
        case "bridge_url": return "ws://127.0.0.1:15832/";
        case "shell_start":
          assert.equal(output, undefined);
          assert.equal(args.cwd, folder);
          output = callbacks.get(Number(args.onData.split(":")[1]));
          return { id: 17, cwd: folder };
        case "session_write":
          assert.equal(args.id, 17);
          assert.equal(args.data, markerInput);
          // Simulate just the fixed command. Never evaluate arbitrary shell input.
          writeFileSync(marker, "731\n", { flag: "wx", mode: 0o600 });
          output({ message: new TextEncoder().encode(readMarker()).buffer, index: 0 });
          return null;
        case "session_ack": return null;
        default: throw new Error("unexpected-native-call");
      }
    },
  };
  let server, app, web;
  const stopBridge = await fixtureBridge(15832, folder, readMarker);
  const close = async () => {
    try {
      await web?.close();
      await app?.close();
    } finally {
      try { await server?.close(); } finally { await stopBridge(); }
    }
  };
  try {
    server = await startServer({ port: 15831, dist, origin, hostToken, phoneToken: token(),
      stateDir: join(scratch, "state") });
    app = page(origin, source("wire") + "\n" + source("host"), {
      __TAURI_INTERNALS__: native, location: new URL("/remote-host.html", origin),
      __OMHER_RELAY__: `ws://127.0.0.1:15831/relay?role=host&token=${hostToken}`,
    });
    await once(app.relay, "open");
    async function connect() {
      assert.ok(++pages <= 2);
      web = await phone(origin);
      return { ...web, async reconnect() { await web.close(); return connect(); } };
    }
    return {
      identity: { user: "fixture", app: "fixture", web: "fixture", local: true,
        elevated: false, mobileOnly: true, route: "native" },
      folder, testBot: "probe", connect, readMarker, close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
