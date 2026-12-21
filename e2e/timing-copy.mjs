import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { expect } from "@playwright/test";
import { page as landing, request } from "../scripts/first-run/landing.mjs";
import { device, tap } from "./timing-scenes.mjs";

// Generate a silent, synthetic codec sample locally. Never use a recording of
// the app, the user's clipboard, a camera or a real installation destination.
async function codecSample(browser) {
  const tab = await browser.newPage();
  try {
    const bytes = await tab.evaluate(async () => {
      const canvas = document.createElement("canvas");
      canvas.width = 160;
      canvas.height = 96;
      const ctx = canvas.getContext("2d");
      const stream = canvas.captureStream(12);
      const recorder = new MediaRecorder(stream, { mimeType: "video/webm;codecs=vp8" });
      const data = new Promise(resolve => { recorder.ondataavailable = e => resolve(e.data.arrayBuffer()); });
      recorder.start();
      for (let i = 0; i < 30; i++) {
        ctx.fillStyle = `rgb(${80 + i}, 128, 128)`;
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        await new Promise(requestAnimationFrame);
      }
      recorder.stop();
      stream.getTracks().forEach(track => track.stop());
      return [...new Uint8Array(await data)];
    });
    return Buffer.from(bytes);
  } finally {
    await tab.close();
  }
}

export async function rehearsal(browser) {
  const clip = await codecSample(browser);
  const root = process.cwd();
  const source = landing(root, "en", { rehearsal: true });
  if (!landing(root, "en").includes('class="hold"')) throw new Error("Expected closed production copy");
  const assets = new Map([
    ["/docs/start/story.js", ["text/javascript", readFileSync("docs/start/story.js")]],
    ["/docs/start/start.css", ["text/css", readFileSync("docs/start/start.css")]],
    ["/docs/images/start/jeju-en.svg", ["image/svg+xml", readFileSync("docs/images/start/jeju-en.svg")]],
    ["/docs/images/start/paste.svg", ["image/svg+xml", readFileSync("docs/images/start/paste.svg")]],
    ["/landing-client.mjs", ["text/javascript", readFileSync("scripts/first-run/landing-client.mjs")]],
  ]);
  const origin = "http://127.0.0.1:16354";
  const samples = new Map();
  const server = createServer((req, res) => {
    if (req.method !== "GET" || req.headers.host !== "127.0.0.1:16354") return res.writeHead(403).end();
    const { pathname, searchParams } = new URL(req.url, origin);
    const sample = samples.get(searchParams.get("trial"));
    res.setHeader("Cache-Control", "no-store");
    if (pathname === "/docs/start/index.html" && sample) {
      const video = `<video muted playsinline preload="auto" width="160" height="96" src="/sample?trial=${sample.id}"></video>`;
      const html = sample.scene === "still" ? source : source.replace("<figcaption>", `${video}<figcaption>`);
      return res.writeHead(200, { "Content-Type": "text/html;charset=utf-8" }).end(html);
    }
    if (pathname === "/sample" && sample) {
      sample.requested = true;
      if (sample.scene === "pending") {
        sample.pending = true;
        res.on("close", () => { sample.pending = false; });
        return;
      }
      if (sample.scene === "failed") return res.writeHead(503).end();
      return res.writeHead(200, { "Content-Type": "video/webm" }).end(clip);
    }
    const asset = assets.get(pathname);
    if (!asset) return res.writeHead(404).end();
    res.writeHead(200, { "Content-Type": asset[0] }).end(asset[1]);
  });
  server.listen(16354, "127.0.0.1");
  await once(server, "listening");
  let serial = 0;
  return {
    async visit(mode, scene, stall = false) {
      const trial = { id: String(serial++), scene, pending: false, requested: false };
      samples.set(trial.id, trial);
      const { page, context, errors } = await device(browser, mode);
      try {
        await page.addInitScript(expected => {
          window.copies = 0;
          Object.defineProperty(navigator, "clipboard", { value: {
            async writeText(value) {
              if (value !== expected) throw new RangeError("Not the practice text");
              window.copies++;
            },
          } });
        }, request("en"));
        await page.goto(`${origin}/docs/start/index.html?trial=${trial.id}`, { waitUntil: "domcontentloaded" });
        const group = '[data-kind="request"]';
        const source = `${group} button`;
        await page.locator(source).scrollIntoViewIfNeeded();
        const available = await page.evaluate(() => window.timing.copyReady);
        const obs = await tap(page, { source, destination: `${group} .hint:not([hidden])`, scene, stall });
        const copied = await page.evaluate(() => window.copies === 1);
        expect(copied).toBe(true);
        if (scene !== "still") {
          await expect.poll(() => trial.requested).toBe(true);
          if (scene === "pending") expect(trial.pending).toBe(true);
          if (scene === "failed") await page.waitForFunction(() => !!document.querySelector("video").error);
          if (scene === "clip") {
            await page.waitForFunction(() => document.querySelector("video").readyState >= 2);
            expect(await page.locator("video").evaluate(v => v.paused && v.videoWidth === 160)).toBe(true);
          }
        } else expect(trial.requested).toBe(false);
        expect(errors).toEqual([]);
        return { ...obs, available, copied, media: scene, requested: trial.requested, pending: trial.pending };
      } finally {
        await context.close();
        samples.delete(trial.id);
      }
    },
    close: () => new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections();
    }),
  };
}
