// End-to-end check of remote web mode on this machine: the real app in remote web mode on a virtual display,
// the web server, and a phone-sized Chromium on the page. Needs a built app (pnpm build, then cargo build) and
// xvfb-run. Not part of `pnpm test`: it starts the real app, its bridge and a shell.
//
//   node remote/e2e.mjs <path to the omher binary>
//
// Exits 0 when every check passes. Leaves nothing running.
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { createRequire } from "node:module";
import net from "node:net";
import path from "node:path";
import { startServer } from "./server.mjs";

const require = createRequire(import.meta.url);
const { chromium } = require("@playwright/test");

const binary = process.argv[2];
if (!binary) { console.error("usage: node remote/e2e.mjs <omher binary>"); process.exit(2); }
const HERE = path.dirname(new URL(import.meta.url).pathname);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = "") => { results.push(ok); console.log(ok ? "PASS" : "FAIL", name, detail); };
// A free loopback port, so the page's origin is known before the server starts.
const freePort = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

const phoneToken = crypto.randomBytes(16).toString("hex");
const hostToken = crypto.randomBytes(16).toString("hex");
const hostUp = [];
let phoneUps = 0;
let server, app, browser, proxy;
// Pages reach the web server through this proxy, as phones reach it through the tunnel; `cut()` drops
// every connection through it (a phone losing signal) and leaves the host's own relay socket alone.
const carried = new Set();
const cut = () => { for (const s of carried) s.destroy(); };
try {
  const port = await freePort();
  proxy = net.createServer((c) => {
    const u = net.connect(port, "127.0.0.1");
    for (const s of [c, u]) { carried.add(s); s.on("close", () => carried.delete(s)); s.on("error", () => {}); }
    c.on("close", () => u.destroy());
    u.on("close", () => c.destroy());
    c.pipe(u);
    u.pipe(c);
  });
  await new Promise((r) => proxy.listen(0, "127.0.0.1", r));
  // The tunnel's public address is the origin in production; here it is the proxy's.
  const origin = `http://127.0.0.1:${proxy.address().port}`;
  server = await startServer({ port, dist: path.join(HERE, "..", "dist"), origin, phoneToken, hostToken, log: (what) => { if (what === "host up") hostUp.push(Date.now()); if (what === "phone up") phoneUps++; } });

  // As the service runs it: its own session bus (a stale one makes the app wait ~30 s for D-Bus) and a virtual display.
  app = spawn("dbus-run-session", ["--", "xvfb-run", "-a", "-s", "-screen 0 1280x900x24", binary], {
    env: { ...process.env, OMHER_REMOTE_RELAY: `ws://127.0.0.1:${port}/relay?token=${hostToken}` },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  let appLog = "";
  app.stdout.on("data", (d) => (appLog += d));
  app.stderr.on("data", (d) => (appLog += d));
  const t0 = Date.now();
  while (!hostUp.length && Date.now() - t0 < 60000) await sleep(250);
  check("the server's window joins the relay as host", hostUp.length > 0, `${Date.now() - t0} ms`);
  check("remote web mode was not refused", !appLog.includes("remote web mode is off"), appLog.match(/remote web mode is off.*/)?.[0] ?? "");

  // WebGL off: xterm then draws its rows as DOM text, which the checks below read.
  browser = await chromium.launch({ args: ["--disable-3d-apis"] });
  const page = await browser.newPage({ viewport: { width: 412, height: 915 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e).slice(0, 200)));
  page.on("console", (m) => { if (m.type() === "error") errors.push(m.text().slice(0, 200)); });
  const bridgeFrames = [];
  page.on("websocket", (ws) => {
    if (new URL(ws.url()).pathname === "/bridge") ws.on("framereceived", (f) => bridgeFrames.push(String(f.payload).slice(0, 80)));
  });
  await page.goto(origin + "/");
  await page.waitForTimeout(8000);
  check("the page loads without errors", errors.length === 0, JSON.stringify(errors.slice(0, 3)));
  check("the page reaches the bridge through /bridge", bridgeFrames.length > 0, `${bridgeFrames.length} frames`);
  const text = await page.evaluate(() => document.body.innerText);
  check("the sidebar shows the bridge's bots and the terminals section", text.includes("BOTS") && text.includes("TERMINALS"), JSON.stringify(text.slice(0, 120)));

  // A shell, started the way the terminal view starts one: two channels and shell_start.
  const shell = await page.evaluate(async () => {
    const T = window.__TAURI_INTERNALS__;
    let out = "";
    const onData = T.transformCallback((m) => {
      if (m && m.message instanceof ArrayBuffer) out += new TextDecoder().decode(m.message);
    });
    const onExit = T.transformCallback(() => {});
    const started = await T.invoke("shell_start", { cwd: "/tmp", shellId: null, link: null, panel: null, resume: null, integrate: false, cols: 80, rows: 24, onData: "__CHANNEL__:" + onData, onExit: "__CHANNEL__:" + onExit });
    await new Promise((r) => setTimeout(r, 1500));
    await T.invoke("session_write", { id: started.id, data: "echo E2E_$((6*7)); if [ -z \"${OMHER_REMOTE_RELAY+x}${OMHER_HOST_TOKEN+x}${OMHER_PHONE_TOKEN+x}\" ]; then echo E2E_\"CLEAN_ENV\"; fi\r" });
    await new Promise((r) => setTimeout(r, 1500));
    await T.invoke("session_close", { id: started.id }).catch(() => {});
    return out;
  });
  check("a shell's output comes back through the relay", shell.includes("E2E_42"), JSON.stringify(shell.slice(-80)));
  check("new shells inherit no host relay or phone credentials", shell.includes("E2E_CLEAN_ENV"));

  // The folder picker, as the dialog plugin's open asks for it.
  const picker = () => document.querySelector("[data-omher-picker]")?.shadowRoot;
  const picked = page.evaluate(() => window.__TAURI_INTERNALS__.invoke("plugin:dialog|open", { options: { directory: true, multiple: false, defaultPath: "/tmp" } }));
  await page.waitForTimeout(1000);
  const pickerPath = await page.evaluate(`(${picker})()?.querySelector(".path")?.textContent`);
  check("the folder picker shows the server's folder", pickerPath === "/tmp", String(pickerPath));
  const portrait = page.viewportSize();
  await page.setViewportSize({ width: 667, height: 320 });
  const choose = page.locator("[data-omher-picker] .choose");
  const up = page.locator("[data-omher-picker] .up");
  await choose.focus();
  await page.keyboard.press("Tab");
  check("Tab stays in the server folder picker", await up.evaluate(el => el.matches(":focus")));
  await page.keyboard.press("Shift+Tab");
  check("Shift+Tab returns to the last action", await choose.evaluate(el => el.matches(":focus")));
  check("the folder can be chosen on a short landscape screen", await choose.evaluate(el => {
    const rect = el.getBoundingClientRect();
    return rect.top >= 0 && rect.bottom <= innerHeight && rect.height >= 44 &&
      el.getRootNode().elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2) === el;
  }));
  await choose.tap();
  await page.setViewportSize(portrait);
  check("choosing gives the page the folder's path", (await Promise.race([picked, sleep(5000).then(() => "no answer")])) === "/tmp");

  // A restored page must reattach by link. A numeric id alone cannot authorize an input.
  const kept = await page.evaluate(async () => {
    const T = window.__TAURI_INTERNALS__;
    const onData = T.transformCallback(() => {});
    const onExit = T.transformCallback(() => {});
    const s = await T.invoke("shell_start", { cwd: "/tmp", shellId: null, link: "e2ereloada", panel: null, resume: null, integrate: false, cols: 80, rows: 24, onData: "__CHANNEL__:" + onData, onExit: "__CHANNEL__:" + onExit });
    await T.invoke("session_write", { id: s.id, data: "OMHER_E2E_MARK=$((7*9))\r" });
    return s.id;
  });
  await page.reload();
  await page.waitForTimeout(6000);
  const stillThere = await page.evaluate(async (id) => {
    const T = window.__TAURI_INTERNALS__;
    let out = "";
    const data = T.transformCallback((m) => {
      if (m?.message instanceof ArrayBuffer) out += new TextDecoder().decode(m.message);
    });
    const exit = T.transformCallback(() => {});
    const attached = await T.invoke("kept_attach", { link: "e2ereloada", onData: "__CHANNEL__:" + data, onExit: "__CHANNEL__:" + exit });
    if (attached.id !== id) return false;
    await T.invoke("session_write", { id, data: "echo RELOADED_$OMHER_E2E_MARK\r" });
    for (let i = 0; i < 50 && !out.includes("RELOADED_63"); i++) await new Promise((r) => setTimeout(r, 100));
    return out.includes("RELOADED_63");
  }, kept);
  check("a phone's reload leaves the server's terminals running", stillThere);
  await page.evaluate((id) => window.__TAURI_INTERNALS__.invoke("session_close", { id }), kept);

  // Another phone sees a terminal this one started, with its output so far, and types into it.
  const watched = await page.evaluate(async () => {
    const T = window.__TAURI_INTERNALS__;
    window.__e2eOut = "";
    const onData = T.transformCallback((m) => {
      if (m && m.message instanceof ArrayBuffer) window.__e2eOut += new TextDecoder().decode(m.message);
    });
    const onExit = T.transformCallback(() => {});
    const s = await T.invoke("shell_start", { cwd: "/tmp", shellId: null, link: "e2ewatchab", panel: null, resume: null, integrate: false, cols: 80, rows: 24, onData: "__CHANNEL__:" + onData, onExit: "__CHANNEL__:" + onExit });
    await new Promise((r) => setTimeout(r, 1500));
    await T.invoke("session_write", { id: s.id, data: "echo MARK_$((6*9))\r" });
    await new Promise((r) => setTimeout(r, 1000));
    return s.id;
  });
  const other = await browser.newContext({ viewport: { width: 412, height: 915 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const pageB = await other.newPage();
  const errorsB = [];
  pageB.on("pageerror", (e) => errorsB.push(String(e).slice(0, 200)));
  await pageB.goto(origin + "/");
  await pageB.waitForTimeout(6000);
  const rowsB = await pageB.evaluate(() => [...document.querySelectorAll('[data-testid^="session-s"]')].map((el) => el.dataset.testid));
  check("another phone lists the server's terminal in TERMINALS", rowsB.length === 1, JSON.stringify(rowsB));
  if (rowsB.length) {
    // a phone's sidebar is a drawer: open it, then the row
    await pageB.getByTestId("menu").click();
    await pageB.waitForTimeout(400);
    await pageB.locator(`[data-testid="${rowsB[0]}"] .ss-open`).first().click();
    const termB = pageB.locator(`[data-testid="terminal"][data-session="${rowsB[0].slice(8)}"]`);
    const shown = await termB.locator(".xterm-rows").filter({ hasText: "MARK_54" }).count().then(async (n) => n || (await pageB.waitForTimeout(4000), termB.locator(".xterm-rows").filter({ hasText: "MARK_54" }).count()));
    check("it shows the terminal's earlier output", shown > 0, (await termB.locator(".xterm-rows").innerText().catch(() => "no rows")).slice(-160));
    await termB.locator(".xterm-helper-textarea").focus();
    await pageB.keyboard.type("echo FROM_B_$((5*5))");
    await pageB.keyboard.press("Enter");
    await pageB.waitForTimeout(2000);
    const outA = await page.evaluate(() => window.__e2eOut);
    check("what it types runs there, and the first phone sees the output", outA.includes("FROM_B_25"), JSON.stringify(outA.slice(-120)));
    await pageB.screenshot({ path: path.join(process.env.OMHER_E2E_OUT || "/tmp", "omher-remote-e2e-b.png") });
  }
  check("the other phone's page loads without errors", errorsB.length === 0, JSON.stringify(errorsB.slice(0, 3)));
  await page.evaluate((id) => window.__TAURI_INTERNALS__.invoke("session_close", { id }).catch(() => {}), watched);

  // A phone that loses its connection gets the output that came meanwhile and after, each byte once.
  const lost = await page.evaluate(async () => {
    const T = window.__TAURI_INTERNALS__;
    window.__e2eLost = { out: "", indexes: [] };
    const onData = T.transformCallback((m) => {
      window.__e2eLost.indexes.push(m.index);
      if (m && m.message instanceof ArrayBuffer) window.__e2eLost.out += new TextDecoder().decode(m.message);
    });
    const onExit = T.transformCallback(() => {});
    const s = await T.invoke("shell_start", { cwd: "/tmp", shellId: null, link: "e2elostabc", panel: null, resume: null, integrate: false, cols: 80, rows: 24, onData: "__CHANNEL__:" + onData, onExit: "__CHANNEL__:" + onExit });
    await new Promise((r) => setTimeout(r, 1500));
    await T.invoke("session_write", { id: s.id, data: "echo BEFORE_$((3+4)); sleep 2; echo DURING_$((6*7))\r" });
    await new Promise((r) => setTimeout(r, 500));
    return s.id;
  });
  const before = await page.evaluate(() => window.__e2eLost.out.length);
  const upsBefore = phoneUps;
  cut();
  await page.waitForTimeout(5000); // DURING_42 comes out while the page is away; it is back a second after the cut
  const back = await page.evaluate((id) => window.__TAURI_INTERNALS__.invoke("session_write", { id, data: "echo AFTER_$((8*8))\r" }).then(() => "written", (e) => "refused: " + e), lost);
  await page.waitForTimeout(1500);
  const got = await page.evaluate(() => window.__e2eLost);
  const times = (w) => got.out.split(w).length - 1;
  const inOrder = got.indexes.every((x, i) => x === i);
  check(
    "a page whose connection dropped gets its terminal's output again, each byte once",
    before > 0 && phoneUps > upsBefore && back === "written" && times("BEFORE_7") === 1 && times("DURING_42") === 1 && times("AFTER_64") === 1 && inOrder,
    JSON.stringify({ rejoined: phoneUps - upsBefore, back, before: times("BEFORE_7"), during: times("DURING_42"), after: times("AFTER_64"), inOrder, indexes: got.indexes.length, tail: got.out.slice(-120) }),
  );
  await page.evaluate((id) => window.__TAURI_INTERNALS__.invoke("session_close", { id }).catch(() => {}), lost);

  await page.screenshot({ path: path.join(process.env.OMHER_E2E_OUT || "/tmp", "omher-remote-e2e.png") });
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
