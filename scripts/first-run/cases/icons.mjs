// Q icons: what a phone needs from the address it opens before "Add to Home Screen" or Chrome's Install can make an
// icon that opens Bongdal Pocket as an app. The real phone origin (remote/server.mjs) runs in this process on the case's
// port with a stand-in page, and every check reads what it serves. --live (a real iPhone and Android phone adding,
// closing and reopening the icon) is refused by qa.mjs before this file loads.
import fs from "node:fs";
import { join } from "node:path";
import vm from "node:vm";
import { inflateSync } from "node:zlib";
import { startServer } from "../../../remote/server.mjs";

const ORIGIN = "https://omher.example";

/** Width, height and RGBA rows of an 8-bit truecolour PNG (the only kind remote/pwa/make-icons.mjs writes). */
export function readPng(buf) {
  if (buf.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a") throw new TypeError("not a png");
  let at = 8;
  let head;
  const data = [];
  while (at < buf.length) {
    const len = buf.readUInt32BE(at);
    const type = buf.toString("latin1", at + 4, at + 8);
    const body = buf.subarray(at + 8, at + 8 + len);
    if (type === "IHDR") head = { width: body.readUInt32BE(0), height: body.readUInt32BE(4), depth: body[8], colour: body[9], interlace: body[12] };
    else if (type === "IDAT") data.push(body);
    else if (type === "IEND") break;
    at += 12 + len;
  }
  if (!head || head.depth !== 8 || head.interlace !== 0 || (head.colour !== 6 && head.colour !== 2)) throw new TypeError("unsupported png");
  const bpp = head.colour === 6 ? 4 : 3;
  const stride = head.width * bpp;
  const raw = inflateSync(Buffer.concat(data));
  const rows = [];
  let prev = Buffer.alloc(stride);
  for (let y = 0; y < head.height; y++) {
    const filter = raw[y * (stride + 1)];
    const line = Buffer.from(raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)));
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? line[x - bpp] : 0;
      const b = prev[x];
      const c = x >= bpp ? prev[x - bpp] : 0;
      const p = a + b - c;
      const paeth = Math.abs(p - a) <= Math.abs(p - b) && Math.abs(p - a) <= Math.abs(p - c) ? a : Math.abs(p - b) <= Math.abs(p - c) ? b : c;
      line[x] = (line[x] + [0, a, b, (a + b) >> 1, paeth][filter]) & 255;
    }
    rows.push(bpp === 4 ? line : Buffer.from(Array.from({ length: head.width }, (_, i) => [...line.subarray(i * 3, i * 3 + 3), 255]).flat()));
    prev = line;
  }
  return { width: head.width, height: head.height, rows };
}

/** A launcher's mask or iOS's rounding cuts a full-bleed icon: any see-through pixel would show as a black or white hole. */
export const opaque = (png) => png.rows.every((row) => row.every((v, i) => i % 4 !== 3 || v === 255));

/** The manifest fields that decide whether the icon opens this app by itself, at its start, holding no secret. */
export function manifestProblems(m) {
  const out = [];
  if (m.display !== "standalone" && m.display !== "fullscreen") out.push("display");
  for (const key of ["start_url", "scope", "id"]) {
    const value = m[key];
    if (typeof value !== "string" || !value.startsWith("/") || value.startsWith("//") || /[?#]/.test(value)) out.push(key);
  }
  if (!m.name || !m.short_name) out.push("name");
  const icons = Array.isArray(m.icons) ? m.icons : [];
  const has = (size, purpose) => icons.some((i) => i.sizes === size && i.type === "image/png" && (i.purpose ?? "any").split(/\s+/).includes(purpose));
  if (!has("192x192", "any") || !has("512x512", "any")) out.push("icons");
  if (!has("512x512", "maskable")) out.push("maskable");
  return out;
}

/** `<link rel=... href=...>` and `<meta name=... content=...>` of a page's head, by rel or name. */
export function headTags(html) {
  const head = html.slice(0, Math.max(0, html.indexOf("</head>")));
  const attrs = (tag) => Object.fromEntries([...tag.matchAll(/([a-z-]+)="([^"]*)"/g)].map((m) => [m[1], m[2]]));
  const links = new Map();
  const metas = new Map();
  for (const m of head.matchAll(/<link\b[^>]*>/g)) {
    const a = attrs(m[0]);
    if (a.rel) links.set(a.rel, a);
  }
  for (const m of head.matchAll(/<meta\b[^>]*>/g)) {
    const a = attrs(m[0]);
    if (a.name) metas.set(a.name, a.content);
  }
  return { links, metas };
}

/** Runs a service worker's source with a stand-in `self` and answers whether its fetch handler takes over a request. */
export function workerTakes(source) {
  const on = {};
  const self = { addEventListener: (type, fn) => (on[type] = fn), skipWaiting() {}, clients: { claim() {} }, registration: {}, navigator: {} };
  vm.runInNewContext(source, { self, URL, Response, Headers, fetch: () => new Promise(() => {}) });
  return (url, mode) => {
    let taken = false;
    on.fetch?.({ request: { url, mode, headers: new Headers() }, respondWith: () => (taken = true) });
    return taken;
  };
}

export async function run(ctx) {
  if (ctx.mode !== "fixture") return { status: "unverified", checks: 1 };
  const dist = join(ctx.scratch, "dist");
  fs.mkdirSync(join(dist, "assets"), { recursive: true });
  fs.writeFileSync(join(dist, "index.html"), "<!doctype html><html><head><title>omher</title></head><body></body></html>");
  const stateDir = join(ctx.scratch, "state");
  fs.mkdirSync(stateDir);
  await ctx.releasePorts();
  const server = await startServer({ port: ctx.ports[0], dist, stateDir, origin: ORIGIN, phoneToken: "p".repeat(32), hostToken: "h".repeat(32) });
  let checks = 0;
  const fail = () => ({ status: "fail", checks: Math.max(1, checks) });
  try {
    const base = `http://127.0.0.1:${server.port}`;
    const get = async (path) => {
      const r = await fetch(base + path, { redirect: "manual" });
      return { status: r.status, type: r.headers.get("content-type") ?? "", cache: r.headers.get("cache-control") ?? "", body: Buffer.from(await r.arrayBuffer()) };
    };

    // 1. The page a phone opens names its manifest and its iOS icon, and asks to open as an app.
    const page = await get("/");
    if (page.status !== 200) return fail();
    const { links, metas } = headTags(page.body.toString("utf8"));
    const manifestHref = links.get("manifest")?.href;
    const touchHref = links.get("apple-touch-icon")?.href;
    if (!manifestHref?.startsWith("/") || !touchHref?.startsWith("/")) return fail();
    if (metas.get("apple-mobile-web-app-capable") !== "yes" || metas.get("mobile-web-app-capable") !== "yes") return fail();
    if (!/viewport-fit=cover/.test(metas.get("viewport") ?? "")) return fail();
    checks++;

    // 2. The manifest is served fresh at that address and opens this app on its own, at its root, with no token.
    const manifest = await get(manifestHref);
    if (manifest.status !== 200 || !manifest.type.startsWith("application/manifest+json") || !/no-store/.test(manifest.cache)) return fail();
    const m = JSON.parse(manifest.body.toString("utf8"));
    if (manifestProblems(m).length) return fail();
    checks++;

    // 3. Each icon the manifest names is a PNG of the size it claims; the maskable one has no see-through pixel.
    for (const icon of m.icons) {
      const file = await get(icon.src);
      if (file.status !== 200 || !file.type.startsWith("image/png")) return fail();
      const png = readPng(file.body);
      if (`${png.width}x${png.height}` !== icon.sizes) return fail();
      if ((icon.purpose ?? "").includes("maskable") && !opaque(png)) return fail();
      checks++;
    }

    // 4. iOS's home screen icon is 180 square and full-bleed (iOS fills transparency with black).
    const touch = await get(touchHref);
    if (touch.status !== 200 || !touch.type.startsWith("image/png")) return fail();
    const touchPng = readPng(touch.body);
    if (touchPng.width !== 180 || touchPng.height !== 180 || !opaque(touchPng)) return fail();
    checks++;

    // 5. The first screen's sign-in check reads the manifest address: without a sign-in in front, it answers the
    //    file itself, never a redirect that would read as an expired sign-in.
    const probe = await fetch(base + "/manifest.webmanifest", { redirect: "manual", cache: "no-store" });
    await probe.arrayBuffer();
    if (probe.status !== 200 || probe.type === "opaqueredirect") return fail();
    checks++;

    // 6. The phone's service worker leaves that read to the network (so an expired sign-in's redirect reaches the
    //    page), while it does answer a page load.
    const sw = await get("/sw.js");
    const takes = workerTakes(sw.body.toString("utf8"));
    if (takes(base + "/manifest.webmanifest", "cors") || takes(base + "/manifest.webmanifest", "same-origin") || !takes(base + "/", "navigate")) return fail();
    checks++;

    return { status: "pass", checks };
  } finally {
    await server.close();
  }
}
