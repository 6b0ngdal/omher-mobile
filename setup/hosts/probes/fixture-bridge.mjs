import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";

// One local test bot. No model, profile, shell, or arbitrary path access.
export async function fixtureBridge(port, folder, readMarker) {
  const bot = "probe";
  let thread;
  function answer(q) {
    if (q.op === "bots.list") return { bots: [{ name: bot }] };
    assert.equal(q.bot, bot);
    switch (q.op) {
      case "thread.list": return { threads: thread ? [thread] : [] };
      case "thread.create":
        assert.equal(thread, undefined);
        assert.equal(q.cwd, folder);
        thread = { thread: randomUUID(), cwd: folder, title: q.title };
        return thread;
      case "thread.open":
        assert.equal(q.thread, thread.thread);
        return { ...thread, messages: [] };
      case "files.read":
        assert.equal(q.path, "marker.txt");
        return { kind: "text", path: q.path, text: readMarker() };
      default: throw new Error("unexpected-operation");
    }
  }

  // Only short, single-frame, masked text requests are used by this fixture.
  // Exercise the real /bridge upgrade, including its phone marker, on both pages.
  const server = createServer();
  const sockets = new Set();
  server.on("connection", socket => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  server.on("upgrade", (req, socket) => {
    if (req.headers["x-omher-client"] !== "phone") return socket.destroy();
    const accept = createHash("sha1").update(req.headers["sec-websocket-key"] +
      "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
    socket.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\n" +
      `Upgrade: websocket\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    let data = Buffer.alloc(0);
    socket.on("data", chunk => {
      data = Buffer.concat([data, chunk]);
      while (data.length >= 6) {
        const n = data[1] & 127;
        if (data[0] !== 129 || !(data[1] & 128) || n === 127) return socket.destroy();
        const size = n === 126 ? data.readUInt16BE(2) : n;
        const offset = n === 126 ? 8 : 6;
        if (data.length < offset + size) return;
        const body = data.subarray(offset, offset + size);
        for (let i = 0; i < size; i++) body[i] ^= data[offset - 4 + i % 4];
        data = data.subarray(offset + size);
        const q = JSON.parse(body);
        const reply = Buffer.from(JSON.stringify({ id: q.id, ok: true, result: answer(q) }));
        const header = reply.length < 126 ? [129, reply.length] : [129, 126, reply.length >> 8, reply.length & 255];
        socket.write(Buffer.concat([Buffer.from(header), reply]));
      }
    });
  });
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  return async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve));
  };
}
