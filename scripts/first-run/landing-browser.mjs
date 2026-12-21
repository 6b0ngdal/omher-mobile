import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import { realpathSync } from "node:fs";
import { chromium } from "@playwright/test";
import { serve } from "./landing-server.mjs";
import { address, request } from "./landing.mjs";
import { validSample } from "./cases/landing.mjs";

const out = realpathSync(process.env.TMPDIR);
for (const dir of [out, process.env.HOME, process.env.XDG_CACHE_HOME]) {
  assert(realpathSync(dir).startsWith(resolve(".omo") + "/"), "Use private directories inside .omo");
}
const sizes = [[320, 640], [390, 844], [1366, 768], [1440, 900]];
const errors = [];
let captures = 0;
const servers = [];
let browser;
async function shot(p, id) {
  await p.screenshot({ path: join(out, `${id}.png`) });
  captures++;
}

async function open(server, path, viewport, colorScheme, options = {}) {
  const p = await browser.newPage({ viewport, colorScheme, javaScriptEnabled: !options.noJS,
    reducedMotion: options.reduce ? "reduce" : "no-preference", serviceWorkers: "block",
    hasTouch: viewport.width < 700, locale: "en-US" });
  p.setDefaultTimeout(4000);
  if (!path.includes("?deny")) await p.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  p.on("pageerror", e => errors.push(e.message));
  p.on("response", response => {
    if (response.status() >= 400) errors.push(`${response.status()} ${response.url()}`);
  });
  await p.route("**/*", route => {
    const req = route.request();
    if (new URL(req.url()).origin !== server.origin || req.method() !== "GET") {
      errors.push("nonlocal request");
      return route.abort();
    }
    if (options.noImage && req.resourceType() === "image") return route.abort();
    return route.continue();
  });
  const response = await p.goto(server.origin + path);
  assert.equal(response.status(), 200);
  return p;
}

async function layout(p, id, first, readme = false) {
  const bounds = await p.evaluate(() => ({
    width: document.documentElement.scrollWidth,
    small: [...document.querySelectorAll("button,summary,a,textarea")].filter(el => {
      const { width, height } = el.getBoundingClientRect();
      return width && height && (width < 44 || height < 44);
    }).map(el => el.textContent),
  }));
  assert(bounds.width <= p.viewportSize().width, `${id} overflow ${bounds.width}`);
  if (!readme) assert.deepEqual(bounds.small, [], id);
  for (const selector of first) {
    const box = await p.locator(selector).first().boundingBox();
    assert(box && box.width > 0 && box.height > 0 && box.x >= 0 && box.y >= 0 &&
      box.x + box.width <= p.viewportSize().width && box.y + box.height <= p.viewportSize().height,
      `${id} ${selector} ${JSON.stringify(box)}`);
  }
}

async function matrix(server, rehearsal, lang, width, height, theme) {
  const desktop = width >= 700;
  const id = `${rehearsal ? "fixture" : "public"}-${lang}-${width}-${theme}`;
  for (const md of [true, false]) {
    const path = md ? "/README.md" : "/docs/start/index.html";
    const p = await open(server, path, { width, height }, theme);
    const name = `${md ? "readme" : "start"}-${id}`;
    await shot(p, name);
    const first = ["h1", "img"];
    if (!md && !rehearsal) first.push(".hold");
    if (!md && rehearsal) {
      first.push("article button", "article [role=status]");
      if (width === 320) {
        const destination = p.locator("article [role=status]").first();
        assert.match(await destination.innerText(), /AI chat on your PC/);
        const gap = await destination.evaluate(el => el.getBoundingClientRect().top -
          el.previousElementSibling.getBoundingClientRect().bottom);
        console.log(name, "destination", await destination.boundingBox(), "gap", gap);
        assert(gap >= 0 && gap <= 12, name);
      }
    }
    if (width === 390 || width === 1366) {
      first.push(md ? (rehearsal ? "pre" : 'p:has-text("Copy setup request is on hold")') : rehearsal ? "article [role=status]" : ".hold");
    }
    await layout(p, name, first, md);
    assert(await p.locator("img").first().evaluate(el => el.naturalWidth > 0));
    if (!rehearsal) {
      assert.equal(await p.locator("[data-kind],textarea,.language-text").count(), 0);
      assert(!(await p.content()).includes(".invalid"));
    } else if (md) {
      await p.locator("pre code").evaluate(el => window.getSelection().selectAllChildren(el));
      await p.keyboard.press("Control+c");
      assert.equal((await p.evaluate(() => navigator.clipboard.readText())).trim(), request(lang));
    } else {
      const button = p.locator("article button");
      const initial = await button.boundingBox();
      if (desktop) await button.click();
      else await button.tap();
      await p.locator("article .hint").waitFor();
      const value = await p.evaluate(() => navigator.clipboard.readText());
      assert(validSample(value));
      assert.equal(value, request(lang));
      const final = await button.boundingBox();
      assert.deepEqual(final, initial, name);
      if (width === 320) {
        await layout(p, `copied-${name}`, ["article button", "article [role=status]"]);
        assert.match(await p.locator("article [role=status]").first().innerText(), /PC.*AI chat/);
      }
      await p.locator("#chat").focus();
      await p.keyboard.press("Control+v");
      assert.equal(await p.locator("#chat").inputValue(), value);
      assert((await p.locator("#result").innerText()).length > 0);
      await shot(p, `paste-${id}`);
    }
    await p.close();
  }
  console.log("PASS", id);
}

async function alternatives(server, width, height, theme) {
  const id = `${width}-${theme}`;
  const path = "/docs/start/index.html";
  const visit = (query, options) => open(server, path + query, { width, height }, theme, options);
  const p = await visit("?deny");
  for (const kind of ["request", "address"]) {
    if (kind === "address") await p.locator(".help > details > summary").first().click();
    const group = p.locator(`[data-kind=${kind}]`);
    await group.locator("button").click();
    await group.locator(".sample").waitFor();
    assert.equal(await p.evaluate(() => getSelection().toString()), kind === "request" ? request("en") : address);
    await shot(p, `denied-${kind}-${id}`);
  }
  await p.close();
  for (const option of ["noJS", "noImage", "reduce"]) {
    const q = await visit("?title=b", { [option]: true });
    const sample = q.locator("article .sample");
    if (option === "noJS") {
      assert(await sample.isVisible());
      assert.equal(await sample.innerText(), request("en"));
      assert.equal(await q.locator("button:visible").count(), 0);
    } else {
      if (option === "noImage") {
        assert.equal(await q.locator("figure img").evaluate(el => el.naturalWidth), 0);
        assert(await q.locator("figure li").last().isVisible());
      }
      if (option === "reduce") {
        assert.equal(await q.locator("#play").evaluate(el => getComputedStyle(el).transitionDuration), "0s");
        assert.equal(await q.locator("[aria-current]").count(), 0);
      }
      await q.locator("article button").click();
      await q.locator("article .hint").waitFor();
    }
    await layout(q, option + id, []);
    await shot(q, `${option}-${id}`);
    await q.close();
  }
  const a = await visit("");
  const play = a.locator("#play");
  await play.focus();
  const control = () => play.evaluate(el => [el.offsetLeft, el.offsetTop, el.offsetWidth, el.offsetHeight]);
  const initialControl = await control();
  await a.keyboard.press("Enter");
  assert.deepEqual(await control(), initialControl, `pause moved ${id}`);
  await a.keyboard.press("Space");
  assert.deepEqual(await control(), initialControl, `resume moved ${id}`);
  assert.equal(await a.locator("li[aria-current]").count(), 1);
  await shot(a, `paused-${id}`);
  await play.click();
  await a.locator("li:nth-child(2)[aria-current]").waitFor();
  await a.locator("li:nth-child(3)[aria-current]").waitFor();
  await shot(a, `changed-${id}`);
  await a.locator("[aria-current]").waitFor({ state: "detached" });
  const choices = a.locator(".help > details > summary");
  await choices.first().click();
  await a.locator("[data-kind=address] button").click();
  assert.equal(await a.evaluate(() => navigator.clipboard.readText()), address);
  await a.locator(".help > details").first().locator("details > summary").last().click();
  await shot(a, `share-${id}`);
  await choices.first().click();
  await choices.nth(1).click();
  await a.locator(".help > details").nth(1).locator("details > summary").click();
  await shot(a, `tools-${id}`);
  await a.locator('a[href="#chat"]').last().click();
  assert(await a.locator("#chat").evaluate(el => el === document.activeElement));
  for (const zoom of [150, 200]) {
    await a.evaluate(z => document.documentElement.style.fontSize = z + "%", zoom);
    await layout(a, `zoom-${id}`, []);
    await a.evaluate(() => scrollTo(0, 0));
    await shot(a, `large-${zoom}-${id}`);
  }
  await a.close();
  console.log("PASS alternatives", id);
}

async function extra(server, width, height, theme) {
  const id = `${width}-${theme}`;
  for (const lang of ["en"]) {
    const path = "/docs/start/index.html";
    const readme = "/README.md";
    const p = await open(server, path + "?title=b", {width, height}, theme, { noJS: true });
    const sample = p.locator("article .sample");
    await sample.selectText();
    await p.keyboard.press("Control+c");
    await p.locator("#chat").focus();
    await p.keyboard.press("Control+v");
    assert.equal(await p.locator("#chat").inputValue(), request(lang));
    await shot(p, `manual-${lang}-${id}`);
    await p.goto(server.origin + readme + "?title=b");
    assert.equal((await p.locator("pre code").innerText()).trim(), request(lang));
    await shot(p, `alt-readme-${lang}-${id}`);
    await p.goto(server.origin + "/docs/start" + readme);
    await layout(p, "guide-" + id, ["h1", "img"], true);
    assert(await p.locator("img").evaluate(el => el.naturalWidth > 0));
    await shot(p, `guide-${lang}-${id}`);
    await p.close();
    const q = await open(server, path, {width, height}, theme);
    const button = q.locator("article button");
    await button.focus();
    await q.keyboard.press("Enter");
    await q.locator("article .hint").waitFor();
    await shot(q, `copied-${lang}-${id}`);
    await q.locator(".help > details > summary").nth(1).click();
    await q.locator('a[href="#chat"]').first().click();
    await q.keyboard.press("Control+v");
    assert.equal(await q.locator("#chat").inputValue(), request(lang));
    await q.locator("#chat").fill("partial");
    assert.match(await q.locator("#result").innerText(), /complete/);
    await q.getByText(/Do I install it on my phone/).click();
    assert(await q.getByText(/iPhone and Android/).first().isVisible());
    await q.getByText(/Already connected/).click();
    assert(await q.getByText(/may have run/).isVisible());
    assert.equal(await q.locator("header a").count(), 0);
    await q.close();
  }
  console.log("PASS manual, guide, keyboard", id);
}

try {
  servers.push(await serve(false));
  servers.push(await serve(true));
  browser = await chromium.launch();
  console.log(browser.version());
  for (const [width, height] of sizes) {
    for (const theme of ["dark", "light"]) {
      for (const lang of ["en"]) {
        for (const [index, server] of servers.entries()) {
          await matrix(server, index === 1, lang, width, height, theme);
        }
      }
      await alternatives(servers[1], width, height, theme);
      await extra(servers[1], width, height, theme);
    }
  }
  assert.deepEqual(errors, []);
  console.log("PASS captures", captures);
} finally {
  try { await browser?.close(); }
  finally { await Promise.all(servers.map(server => server.close())); }
}
