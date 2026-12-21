// End-to-end check of a Claude Code row's terminal in remote web mode, on this machine: the real app in remote web
// mode on a virtual display, the web server, a phone-sized Chromium on the page, and a real Claude Code (it only needs
// to show its input box; nothing is sent to it). Needs what remote/e2e.mjs needs, plus `claude` on PATH. Not part of
// `pnpm test`.
//
//   node remote/term-chat-e2e.mjs <path to the omher binary> [folder Claude Code trusts]
//
// It checks that after the phone's relay socket went half open while the page changed height (a size tell lost in
// flight: sessions.ts `tellSize`), the program gets the terminal's new size once the page joins again. Exits 0 when
// every check passes. Leaves nothing running.
import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import path from "node:path";
import { startServer } from "./server.mjs";

const require = createRequire(import.meta.url);
const { chromium } = require("@playwright/test");

const binary = process.argv[2];
const folder = process.argv[3] || process.cwd();
if (!binary) { console.error("usage: node remote/term-chat-e2e.mjs <omher binary> [folder]"); process.exit(2); }
const HERE = path.dirname(new URL(import.meta.url).pathname);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = "") => { results.push(ok); console.log(ok ? "PASS" : "FAIL", name, detail); };
const freePort = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

let server, app, browser, proxy;
// Pages reach the server through this proxy, as phones reach it through the tunnel. `halfOpen()` stops carrying
// bytes while the sockets stay open (a phone whose signal went: what it sends goes nowhere); `cut()` then drops them.
const carried = new Set();
let held = false;
const halfOpen = () => (held = true);
const cut = () => { held = false; for (const s of carried) s.destroy(); };
/** The size of the pty Claude Code runs on (a descendant of the app whose command is `claude`), as "rows cols". */
const ptySize = () => {
  const ps = execFileSync("ps", ["-eo", "pid=,ppid=,args="]).toString().trim().split("\n").map((l) => l.trim().match(/^(\d+)\s+(\d+)\s+(\S+)/)).filter(Boolean);
  const under = new Set([String(app.pid)]);
  for (let grew = true; grew; ) { grew = false; for (const [, p, pp] of ps) if (under.has(pp) && !under.has(p)) { under.add(p); grew = true; } }
  const claude = ps.find(([, p, , cmd]) => under.has(p) && /(^|\/)claude$/.test(cmd));
  if (!claude) return null;
  const tty = fs.readlinkSync(`/proc/${claude[1]}/fd/0`);
  return execFileSync("stty", ["-F", tty, "size"]).toString().trim();
};
try {
  const port = await freePort();
  proxy = net.createServer((c) => {
    const u = net.connect(port, "127.0.0.1");
    for (const s of [c, u]) { carried.add(s); s.on("close", () => carried.delete(s)); s.on("error", () => {}); }
    c.on("close", () => u.destroy());
    u.on("close", () => c.destroy());
    c.on("data", (b) => { if (!held) u.write(b); });
    u.on("data", (b) => { if (!held) c.write(b); });
  });
  await new Promise((r) => proxy.listen(0, "127.0.0.1", r));
  const origin = `http://127.0.0.1:${proxy.address().port}`;
  const phoneToken = crypto.randomBytes(16).toString("hex");
  const hostToken = crypto.randomBytes(16).toString("hex");
  let hostUp = false;
  // OMHER_DIST: the page to serve, as the service names it (default: this checkout's build)
  server = await startServer({ port, dist: process.env.OMHER_DIST || path.join(HERE, "..", "dist"), origin, phoneToken, hostToken, log: (what) => { if (what === "host up") hostUp = true; } });
  // a Claude Code started under another one would not save its conversation (no chat view): its markers stay out
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("CLAUDE")));
  app = spawn("dbus-run-session", ["--", "xvfb-run", "-a", "-s", "-screen 0 1280x900x24", binary], {
    // OMHER_E2E_HOME: the app's home, so a run beside a live omher keeps its own settings and rows
    env: { ...env, ...(process.env.OMHER_E2E_HOME ? { HOME: process.env.OMHER_E2E_HOME } : {}), OMHER_REMOTE_RELAY: `ws://127.0.0.1:${port}/relay?token=${hostToken}` },
    stdio: ["ignore", "ignore", "ignore"],
    detached: true,
  });
  const t0 = Date.now();
  while (!hostUp && Date.now() - t0 < 60000) await sleep(250);
  check("the server's window joins the relay as host", hostUp);

  browser = await chromium.launch({ args: ["--disable-3d-apis"] });
  const page = await browser.newPage({ viewport: { width: 372, height: 800 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  await page.goto(origin + "/");
  await page.waitForTimeout(6000);

  // A Claude Code row, as a person starts one on a phone: the drawer, +, the folder, Claude Code.
  await page.getByTestId("menu").click();
  await page.getByTestId("session-new").click();
  await page.getByTestId("session-folder").first().click();
  await page.getByTestId("session-choose").first().click();
  // the server's folder picker (remote/phone.js): up and down its list to `folder`, then Choose
  const pickerAt = () => page.evaluate(() => document.querySelector("[data-omher-picker]")?.shadowRoot?.querySelector(".path")?.textContent || null);
  await page.waitForFunction(() => !!document.querySelector("[data-omher-picker]")?.shadowRoot?.querySelector(".path")?.textContent);
  for (let i = 0; i < 40; i++) {
    const at = await pickerAt();
    if (at === folder) break;
    const inside = folder.startsWith(at.endsWith("/") ? at : at + "/");
    const next = inside ? folder.slice(at.length).split("/").filter(Boolean)[0] : null;
    await page.evaluate((name) => {
      const root = document.querySelector("[data-omher-picker]").shadowRoot;
      if (name === null) root.querySelector(".up").click();
      else [...root.querySelectorAll("li button")].find((b) => b.textContent.trim() === name)?.click();
    }, next);
    await page.waitForFunction((was) => document.querySelector("[data-omher-picker]")?.shadowRoot?.querySelector(".path")?.textContent !== was, at, { timeout: 5000 });
  }
  check("the folder picker reaches the folder", (await pickerAt()) === folder, String(await pickerAt()));
  await page.evaluate(() => document.querySelector("[data-omher-picker]").shadowRoot.querySelector(".choose").click());
  await page.getByTestId("session-agent-claude").click();
  const term = page.getByTestId("terminal");
  await term.locator(".xterm-rows").filter({ hasText: "❯" }).waitFor({ timeout: 60000 });
  check("Claude Code's input box shows in the terminal", true);

  const rows = () => page.locator('[data-testid="terminal"] .xterm-rows > div').count();

  // The phone's signal goes while the page gets shorter (its address bar comes back): the size tell is lost in flight.
  halfOpen();
  await page.setViewportSize({ width: 372, height: 744 });
  await page.waitForTimeout(3000);
  cut();
  await page.waitForTimeout(8000); // the page finds the socket dead and joins again
  const sizes = { xtermRows: await rows(), pty: ptySize() };
  check("after the drop the program has the terminal's size", sizes.pty?.split(" ")[0] === String(sizes.xtermRows), JSON.stringify(sizes));
  await page.screenshot({ path: path.join(process.env.OMHER_E2E_OUT || "/tmp", "omher-term-size-e2e.png") });
} catch (e) {
  check("the run finished", false, String(e?.stack || e));
} finally {
  await browser?.close().catch(() => {});
  if (app?.pid) { try { process.kill(-app.pid, "SIGTERM"); } catch { /* gone */ } }
  await sleep(1000);
  await server?.close().catch(() => {});
  cut();
  proxy?.close();
}
const failed = results.filter((x) => !x).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
