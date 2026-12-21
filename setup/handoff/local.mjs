import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";

// Local-only read-only handoff card server. Mirrors setup/progress/local.mjs:
// loopback-only, random unguessable path, GET-only, strict CSP, no-store.
export async function serveHandoff(read, port = 0) {
  const base = `/${randomUUID()}/`;
  const files = new Map([
    ["", ["text/html; charset=utf-8", "./card.html"]],
    ["card.css", ["text/css; charset=utf-8", "./card.css"]],
    ["card.js", ["text/javascript; charset=utf-8", "./card.js"]],
    ["brand.woff2", ["font/woff2", "../../src/assets/fonts/Oswald.woff2"]],
  ]);
  const assets = new Map();
  for (const [name, [mime, path]] of files) {
    assets.set(base + name, [mime, readFileSync(new URL(path, import.meta.url))]);
  }
  const server = createServer((request, response) => {
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("Referrer-Policy", "no-referrer");
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    response.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; img-src data:; base-uri 'none'; frame-ancestors 'none'; form-action 'none'; object-src 'none'",
    );
    const host = `127.0.0.1:${server.address().port}`;
    const { origin, host: requestedHost } = request.headers;
    if (
      request.method !== "GET" ||
      requestedHost !== host ||
      (origin && origin !== `http://${host}`) ||
      request.headers["sec-fetch-site"] === "cross-site"
    ) {
      response.writeHead(403).end();
      return;
    }
    if (request.url === base + "state") {
      response.setHeader("Content-Type", "application/json; charset=utf-8");
      try {
        response.end(JSON.stringify(read() ?? null));
      } catch {
        response.writeHead(503).end();
      }
      return;
    }
    const asset = assets.get(request.url);
    if (!asset) return response.writeHead(404).end();
    response.setHeader("Content-Type", asset[0]);
    response.end(asset[1]);
  });
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  const url = `http://127.0.0.1:${server.address().port}${base}`;
  return {
    url,
    close: () =>
      new Promise(resolve => {
        server.close(resolve);
        server.closeAllConnections();
      }),
  };
}
