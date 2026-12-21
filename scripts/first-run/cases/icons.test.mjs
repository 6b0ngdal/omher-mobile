import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { deflateSync } from "node:zlib";
import { afterEach, test } from "vitest";
import { headTags, manifestProblems, opaque, readPng, run, workerTakes } from "./icons.mjs";

const root = resolve(import.meta.dirname, "../../..");
const dirs = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function png(width, height, pixel, filter = 0) {
  const chunk = (type, body) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(body.length);
    return Buffer.concat([len, Buffer.from(type, "latin1"), body, Buffer.alloc(4)]);
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  head[8] = 8;
  head[9] = 6;
  const rows = [];
  for (let y = 0; y < height; y++) {
    const line = Buffer.from(Array.from({ length: width }, (_, x) => pixel(x, y)).flat());
    // filter 1 (Sub): each byte stored as the difference from the pixel to its left
    const stored = filter === 1 ? line.map((v, i) => (i >= 4 ? (v - line[i - 4]) & 255 : v)) : line;
    rows.push(Buffer.from([filter]), stored);
  }
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", head),
    chunk("IDAT", deflateSync(Buffer.concat(rows))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const GOOD = {
  id: "/", name: "Bongdal Pocket", short_name: "Bongdal Pocket", start_url: "/", scope: "/", display: "standalone",
  icons: [
    { src: "/pwa/icon-192.png", sizes: "192x192", type: "image/png" },
    { src: "/pwa/icon-512.png", sizes: "512x512", type: "image/png" },
    { src: "/pwa/icon-maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
  ],
};

test("a PNG reads back the pixels it was written with, through the Sub filter too", () => {
  const solid = readPng(png(3, 2, (x, y) => [10 * x, 20 * y, 30, 255], 1));
  assert.equal(solid.width, 3);
  assert.equal(solid.height, 2);
  assert.deepEqual([...solid.rows[1].subarray(8, 12)], [20, 20, 30, 255]);
  assert.equal(opaque(solid), true);
  assert.throws(() => readPng(Buffer.from("not a png")));
});

test("one see-through pixel in a full-bleed icon fails it", () => {
  assert.equal(opaque(readPng(png(4, 4, (x, y) => [0, 0, 0, x === 3 && y === 0 ? 0 : 255]))), false);
});

test("the manifest must open the app by itself, at its own root, holding no token", () => {
  assert.deepEqual(manifestProblems(GOOD), []);
  assert.deepEqual(manifestProblems({ ...GOOD, display: "browser" }), ["display"]);
  assert.deepEqual(manifestProblems({ ...GOOD, start_url: "/?token=secret" }), ["start_url"]);
  assert.deepEqual(manifestProblems({ ...GOOD, scope: "https://elsewhere.example/" }), ["scope"]);
  assert.deepEqual(manifestProblems({ ...GOOD, icons: GOOD.icons.slice(0, 2) }), ["maskable"]);
});

test("the head's links and metas are found by rel and name", () => {
  const { links, metas } = headTags('<html><head><link rel="manifest" href="/m.json"><meta name="x" content="y"></head><body><link rel="icon" href="/no"></body>');
  assert.equal(links.get("manifest").href, "/m.json");
  assert.equal(links.has("icon"), false);
  assert.equal(metas.get("x"), "y");
});

test("a worker that answers every request would be caught", () => {
  const greedy = workerTakes('self.addEventListener("fetch", (e) => e.respondWith(fetch(e.request)));');
  assert.equal(greedy("https://x.example/manifest.webmanifest", "cors"), true);
  const pages = workerTakes('self.addEventListener("fetch", (e) => { if (e.request.mode === "navigate") e.respondWith(fetch(e.request)); });');
  assert.equal(pages("https://x.example/manifest.webmanifest", "cors"), false);
  assert.equal(pages("https://x.example/", "navigate"), true);
});

test("the case refuses a live run itself", async () => {
  assert.deepEqual(await run({ mode: "live" }), { status: "unverified", checks: 1 });
});

test("qa.mjs icons passes against the real phone origin and keeps --live unverified", () => {
  const scratch = fs.mkdtempSync(join(tmpdir(), "omher-icons-qa-"));
  dirs.push(scratch);
  const env = { PATH: process.env.PATH, HOME: scratch, TMPDIR: scratch, XDG_CONFIG_HOME: scratch, XDG_CACHE_HOME: scratch, XDG_STATE_HOME: scratch };
  const qa = (...args) => {
    try {
      return { code: 0, out: JSON.parse(execFileSync(process.execPath, ["scripts/first-run/qa.mjs", "icons", ...args], { cwd: root, env, encoding: "utf8" })) };
    } catch (err) {
      return { code: err.status, out: JSON.parse(err.stdout) };
    }
  };
  const fixture = qa();
  assert.equal(fixture.code, 0);
  assert.equal(fixture.out.status, "pass");
  const record = JSON.parse(fs.readFileSync(join(root, ".omo/evidence/first-run/1050", `${process.platform}-${process.arch}`, "local", `icons-${fixture.out.runId}.json`), "utf8"));
  assert.equal(record.task, 15);
  assert.ok(record.checks >= 8);
  assert.deepEqual([record.cleanup.workerExited, record.cleanup.portsReleased, record.cleanup.scratchRemoved], [true, true, true]);
  const live = qa("--live");
  assert.equal(live.code, 1);
  assert.equal(live.out.status, "unverified");
  assert.equal(live.out.reason, "live-not-authorized");
}, 60_000);
