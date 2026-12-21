import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { startServer } from "./server.mjs";

const js = Buffer.from('console.log("안녕하세요");\n'.repeat(4096));
const css = Buffer.from(".phone { color: #123456; }\n".repeat(4096));
const immutable = "public, max-age=31536000, immutable";
let scratch, server;

beforeEach(async () => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "phone-assets-"));
  const dist = path.join(scratch, "dist");
  fs.mkdirSync(path.join(dist, "assets"), { recursive: true });
  fs.writeFileSync(path.join(dist, "index.html"), "<html><head></head></html>");
  fs.writeFileSync(path.join(dist, "assets/app.js"), js);
  fs.writeFileSync(path.join(dist, "assets/app.css"), css);
  fs.writeFileSync(path.join(dist, "assets/page.html"), "<html></html>");
  fs.writeFileSync(path.join(dist, "assets/icon.svg"), "<svg/>");
  fs.writeFileSync(path.join(dist, "other.js"), js);
  server = await startServer({
    dist, stateDir: path.join(scratch, "state"), origin: "http://127.0.0.1",
    phoneToken: "p".repeat(32), hostToken: "h".repeat(32),
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await server?.close();
  fs.rmSync(scratch, { recursive: true, force: true });
});

// fetch transparently decodes gzip. Inspect the bytes delivered by the origin instead.
function request(url, encoding, method = "GET") {
  const headers = encoding === undefined ? {} : { "Accept-Encoding": encoding };
  return new Promise((resolve, reject) => {
    http.request({
      host: "127.0.0.1", port: server.port, path: url, method, headers,
      agent: false, signal: AbortSignal.timeout(4000),
    }, resolve).on("error", reject).end();
  });
}

async function bytes(response) {
  const chunks = [];
  for await (const chunk of response) chunks.push(chunk);
  return Buffer.concat(chunks);
}

it.each([
  ["/assets/app.js?v=1", "br, GZip; q=0.5", "text/javascript", js],
  ["/assets/app.css", "*;q=0.8", "text/css", css],
])("delivers a smaller, byte-exact gzip representation of %s", async (url, encoding, type, original) => {
  const response = await request(url, encoding);
  const body = await bytes(response);
  expect(response.statusCode).toBe(200);
  expect(response.headers).toMatchObject({
    "content-encoding": "gzip", vary: "Accept-Encoding", "cache-control": immutable,
    "content-type": `${type}; charset=utf-8`, "x-content-type-options": "nosniff",
  });
  expect(body.length).toBeLessThan(original.length);
  expect(gunzipSync(body).equals(original)).toBe(true);
});

it.each([undefined, "", "br", "identity", "gzip;q=0", "*;q=1, GZIP;Q=0.000", "gzip;q=0, *", "gzip;q=0.2, identity;q=1", "gzip;q=0, gzip"])(
  "keeps the original and varies the cache for %j", async (encoding) => {
    const response = await request("/assets/app.js", encoding);
    expect((await bytes(response)).equals(js)).toBe(true);
    expect(response.headers["content-encoding"]).toBeUndefined();
    expect(response.headers.vary).toBe("Accept-Encoding");
    expect(response.headers["cache-control"]).toBe(immutable);
  },
);

it.each(["gzip;q=0, identity;q=0", "*;q=0"])("sends no representation when both are refused by %s", async (encoding) => {
  const response = await request("/assets/app.js", encoding);
  expect(await bytes(response)).toHaveLength(0);
  expect(response.statusCode).toBe(406);
  expect(response.headers).toMatchObject({ vary: "Accept-Encoding", "cache-control": "no-store" });
});

it.each([["gzip", "gzip"], ["gzip;q=0", undefined]])("returns matching HEAD metadata for %s", async (encoding, expected) => {
  const response = await request("/assets/app.css", encoding, "HEAD");
  expect(await bytes(response)).toHaveLength(0);
  expect(response.statusCode).toBe(200);
  expect(response.headers["content-encoding"]).toBe(expected);
  expect(response.headers).toMatchObject({ vary: "Accept-Encoding", "cache-control": immutable, "content-type": "text/css; charset=utf-8" });
});

it.each([
  ["/", 200], ["/sw.js", 200], ["/api/update", 401], ["/assets/missing.js", 404],
  ["/assets/page.html", 200], ["/assets/icon.svg", 200], ["/other.js", 200],
  ["/assets/..%2fother.js", 200],
])("does not negotiate gzip for %s", async (url, status) => {
  const response = await request(url, "gzip");
  await bytes(response);
  expect(response.statusCode).toBe(status);
  expect(response.headers["content-encoding"]).toBeUndefined();
  expect(response.headers.vary).toBeUndefined();
});

it.each(["disconnect", "read error"])("closes a partial gzip transfer on %s", async (reason) => {
  // Hold a real file open after one small chunk so cancellation cannot race EOF.
  const open = fs.createReadStream;
  let source;
  vi.spyOn(fs, "createReadStream").mockImplementationOnce((file) => {
    source = open(file, { highWaterMark: 4096 });
    source.once("data", () => source.pause());
    return source;
  });
  const response = await request("/assets/app.js", "gzip");
  const closed = new Promise((resolve) => source.once("close", resolve));
  if (reason === "disconnect") response.destroy();
  else {
    const aborted = once(response, "aborted");
    response.resume();
    source.destroy(new Error("fixture read failure"));
    await aborted;
  }
  await closed;
  expect(source.readableEnded).toBe(false);
  expect(response.headers["content-encoding"]).toBe("gzip");
});

it("returns an uncached 404 if an asset disappears before open", async () => {
  const open = fs.createReadStream;
  vi.spyOn(fs, "createReadStream").mockImplementationOnce((file) => {
    fs.unlinkSync(path.join(scratch, "dist/assets/app.js"));
    return open(file);
  });
  const response = await request("/assets/app.js", "gzip");
  await bytes(response);
  expect(response.statusCode).toBe(404);
  expect(response.headers["cache-control"]).toBe("no-store");
  expect(response.headers["content-encoding"]).toBeUndefined();
});
