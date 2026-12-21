import { expect, test } from "@playwright/test";
import { mockOp } from "./narrow-check";
import { chatFromHome } from "./phone-chat";

test.use({ storageState: { cookies: [], origins: [] }, locale: "ko-KR" });
test.beforeEach(async () => {
  await mockOp("mock.reset");
});
test.afterAll(async () => {
  await mockOp("mock.reset");
});

for (const denial of ["localStorage", "sessionStorage", "getItem", "setItem"] as const) {
  test(`a blocked ${denial} keeps chat and connection help usable`, async ({ page }) => {
    const phone = denial === "localStorage" || denial === "setItem";
    if (phone) await page.setViewportSize({ width: 390, height: 844 });
    const errors: string[] = [];
    page.on("pageerror", e => errors.push(e.message));
    await mockOp("mock.ready", { bot: "default", ok: false });
    await page.addInitScript(({ denial, phone }) => {
      if (phone) Object.assign(window, { __OMHER_RELAY__: "ws://127.0.0.1/relay" });
      const block = () => { throw new DOMException("Blocked", denial === "setItem" ? "QuotaExceededError" : "SecurityError"); };
      if (denial === "getItem" || denial === "setItem") Storage.prototype[denial] = block;
      else Object.defineProperty(window, denial, { get: block });
    }, { denial, phone });
    await page.goto("/");
    // A readable but empty store shows first-run onboarding. Keep writes blocked throughout.
    if (denial === "setItem") await page.getByTestId("phone-open").click();
    if (phone) await chatFromHome(page, "default");
    const composer = page.getByTestId("composer");
    await expect(composer).toBeVisible();
    await expect(page.getByTestId("connect-block")).toHaveAttribute("data-bot", "default");
    await expect(page.getByTestId("connect-nous")).toHaveCount(phone ? 0 : 1);
    await expect(page.getByTestId("connect-on-server")).toHaveCount(phone ? 1 : 0);
    await expect(page.locator("html")).toHaveAttribute("lang", "ko");
    const warning = page.getByTestId("storage-notice");
    await expect(warning).toBeInViewport();
    await composer.fill("초안");
    await warning.getByRole("button").click();
    await expect(warning).toHaveCount(0);
    await expect(composer).toHaveValue("초안");
    await expect(page.getByTestId("crash-title")).toHaveCount(0);
    expect(errors).toEqual([]);
  });
}

test("a failed first read never prunes sessions or replaces unread drafts and preferences, even after storage recovers", async ({ page }) => {
  const saved = {
    "omher.resume": JSON.stringify({ v: 1, bot: "default", view: "chat", drafts: { default: "old draft" }, sessions: [] }),
    "omher.roster": JSON.stringify(["kami", "default"]),
    "omher.faceSeed": JSON.stringify({ default: "ghost" }),
  };
  const held = JSON.stringify({ default: [{ text: "waiting", wire: "waiting", tsMs: 1 }] });
  await page.addInitScript(({ records, held }) => {
    const blocked = new Set([...Object.keys(records), "omher.heldQueue"]);
    for (const [k, v] of Object.entries(records)) localStorage.setItem(k, v);
    sessionStorage.setItem("omher.heldQueue", held);
    const get = Storage.prototype.getItem;
    Storage.prototype.getItem = function (key) {
      if (blocked.delete(key)) throw new DOMException("Blocked", "SecurityError");
      return get.call(this, key);
    };
  }, { records: saved, held });
  await page.goto("/");
  await expect(page.getByTestId("composer")).toBeVisible();
  await page.getByTestId("composer").fill("new draft");
  const after = await page.evaluate(keys => {
    window.dispatchEvent(new Event("pagehide"));
    const host = window as Window & { __omherSessionCalls?: { op: string }[] };
    return {
      values: Object.fromEntries(keys.map(k => [k, localStorage.getItem(k)])),
      held: sessionStorage.getItem("omher.heldQueue"),
      pruned: host.__omherSessionCalls?.filter(c => c.op === "file.prune" || c.op === "history.prune"),
    };
  }, Object.keys(saved));
  expect(after.values).toEqual(saved);
  expect(after.held).toBe(held);
  expect(after.pruned).toEqual([]);
  const { calls } = await mockOp("mock.calls") as { calls: { op: string }[] };
  expect(calls.map(call => call.op)).not.toContain("chat.send");
  await expect(page.getByTestId("storage-notice")).toBeVisible();
});

test("an unread language preference is left alone and the app uses the browser language", async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem("omher.lang", "ja");
    const get = Storage.prototype.getItem;
    let first = true;
    Storage.prototype.getItem = function (key) {
      if (first && key === "omher.lang") {
        first = false;
        throw new DOMException("Blocked", "SecurityError");
      }
      return get.call(this, key);
    };
  });
  await page.goto("/");
  await expect(page.getByTestId("storage-notice")).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("lang", "ko");
  expect(await page.evaluate(() => localStorage.getItem("omher.lang"))).toBe("ja");
});

test("on first run an unsupported setting is replaced by the detected language", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("omher.lang", "unknown"));
  await page.goto("/");
  await expect(page.getByTestId("composer")).toBeVisible();
  await expect(page.getByTestId("storage-notice")).toHaveCount(0);
  expect(await page.evaluate(() => localStorage.getItem("omher.lang"))).toBe("ko");
});
