// Sweep the controls that open a second surface in the phone fixture. Each tap must
// expose its own destination before measuring, including sheets portalled to body.
import { expect, test, type Locator, type Page } from "@playwright/test";
import { broken, go, longNames, mockOp, setup, settingsSection, shortNames, SHOTS, toChat } from "./narrow-check";
import { audit } from "./narrow-audit";
import { motionDone, popupReady } from "./motion";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

test.use({ viewport: { width: 412, height: 915 }, isMobile: true, hasTouch: true });
test.afterAll(shortNames);

async function inspect(page: Page, view: Locator, label: string) {
  await expect(view).toBeVisible();
  await motionDone(page);
  await popupReady(view);
  if (SHOTS) {
    mkdirSync(SHOTS, { recursive: true });
    await page.screenshot({ path: join(SHOTS, `open-${label}.png`) });
  }
  expect.soft(await broken(page), label).toEqual([]);
}

// Escape dismisses menus. Inline forms close through their own trigger.
async function open(page: Page, button: Locator, view: Locator, label: string) {
  await expect(view).toBeHidden();
  await expect(button).toBeVisible();
  const id = (await button.getAttribute("data-testid")) ?? "";
  await button.tap();
  await inspect(page, view, label);
  if (id === "who") await page.getByTestId("panel-close-head").tap();
  else if (id.startsWith("provider-row-") || ["watch-new", "auto-new", "term-colors-open", "turn-files-toggle"].includes(id)) await button.tap();
  else await page.keyboard.press("Escape");
  await expect(view).toBeHidden();
  await motionDone(page);
}

const PAGES = {
  chat: { root: "composer", triggers: { who: "details", "model-pill": "model-pop", "turn-files-toggle": "turn-files-list", attach: "attach-menu" } },
  automations: { root: "automations", triggers: { "ask-bot": "ask-bot-kami", "watch-new": "watch-form", "auto-new": "auto-form" } },
  plugins: { root: "plugins", triggers: { "plug-scope": "plug-scope-kami", "ask-bot": "ask-bot-kami" } },
  apps: { root: "apps", triggers: { "apps-scope": "apps-scope-kami", "ask-bot": "ask-bot-kami" } },
  tasks: { root: "tasks-page", triggers: { "tasks-repo": "tasks-repo-input", "tasks-repo-account": "tasks-repo-account-auto" } },
};

for (const [label, { root, triggers }] of Object.entries(PAGES)) {
  test(`${label} with everything on it opened, at a phone's width`, async ({ page }) => {
    test.setTimeout(120_000);
    await setup(page, longNames);
    if (label === "chat") await toChat(page);
    else await go(page, label === "tasks" ? "tasks-open" : `nav-${label}`);
    const main = page.getByTestId(root);
    await inspect(page, main, label);
    for (const [id, target] of Object.entries(triggers)) {
      const view = id === "who" ? page.locator("aside.details:not([inert])") : page.getByTestId(target);
      await open(page, page.getByTestId(id), view, `${label}-${id}`);
      await expect(main).toBeVisible();
    }
    if (label === "plugins") {
      const menus = main.getByTestId(/^plug-menu-/);
      await expect(menus.first()).toBeVisible();
      for (const [i, menu] of (await menus.all()).entries()) {
        await open(page, menu, page.getByTestId("plug-remove"), `plugins-menu-${i}`);
      }
    }
  });
}

test("every Settings section with everything on it opened, at a phone's width", async ({ page }) => {
  test.setTimeout(560_000);
  await setup(page, longNames);
  await go(page, "nav-settings");
  await expect(page.getByTestId("settings-nav-bot-kami")).toBeVisible();
  const sections = await page.getByTestId(/^settings-nav-/).evaluateAll(es =>
    es.map(e => e.getAttribute("data-testid")!.slice("settings-nav-".length)));
  expect(sections).toEqual(expect.arrayContaining(["accounts", "providers", "terminal", "bot-kami"]));
  for (const section of sections) {
    await settingsSection(page, section);
    const main = page.getByTestId(`settings-page-${section}`);
    const label = `settings-${section}`;
    await inspect(page, main, label);
    if (section === "accounts") {
      await expect(main.getByTestId("account-menu").first()).toBeVisible();
      const menus = main.getByTestId("account-menu");
      for (const [i, button] of (await menus.all()).entries()) {
        const name = await button.getAttribute("aria-label");
        expect(name).toBeTruthy();
        await open(page, button, page.locator(".acc-pop").and(page.getByLabel(name!, { exact: true })), `${label}-menu-${i}`);
      }
      const pools = main.getByTestId(/^pool-add-/);
      await expect(pools.first()).toBeVisible();
      for (const button of await pools.all()) {
        await open(page, button, page.getByTestId("pool-add-menu"), `${label}-${await button.getAttribute("data-testid")}`);
      }
    } else if (section === "providers") {
      await open(page, main.getByTestId("providers-add-key"), page.getByTestId("providers-key-menu"), `${label}-add`);
      const rows = main.getByTestId(/^provider-row-/);
      await expect(rows.first()).toBeVisible();
      for (const row of await rows.all()) {
        const slug = (await row.getAttribute("data-testid"))!.slice("provider-row-".length);
        if (await row.getAttribute("aria-expanded") === "true") await row.tap();
        await open(page, row, main.getByTestId(`provider-models-${slug}`), `${label}-${slug}`);
      }
    } else if (section === "terminal") {
      await open(page, main.getByTestId("term-colors-open"), main.getByTestId("term-colors"), `${label}-colors`);
      const moves = main.locator('button[data-testid^="keybar-"]:enabled').filter({ hasText: /^[←→]$/ });
      const ids = await moves.evaluateAll(es => es.filter(e => /선택|편집/.test(e.getAttribute("aria-label")!)).map(e => e.getAttribute("data-testid")!));
      expect(ids).toEqual(expect.arrayContaining(["keybar-left-select", "keybar-right-select", "keybar-left-edit"]));
      for (const id of ids) {
        const items = main.getByTestId("keybar-items");
        const before = await items.innerText();
        await main.getByTestId(id).tap();
        await expect.poll(() => items.innerText()).not.toBe(before);
        await inspect(page, items, `${label}-${id}`);
        await main.getByTestId("keybar-undo").tap();
        await expect.poll(() => items.innerText()).toBe(before);
      }
    } else if (section.startsWith("bot-")) {
      await open(page, main.getByTestId("backup-add"), page.getByTestId("backup-pop"), `${label}-backup`);
      const refresh = main.getByTestId("bp-refresh");
      await expect(refresh).toBeEnabled();
      const reads = async () => (await mockOp<{ calls: { op: string }[] }>("mock.calls")).calls.filter(c => c.op === "bots.page").length;
      const before = await reads();
      await refresh.tap();
      await expect.poll(reads).toBeGreaterThan(before);
      await inspect(page, main, `${label}-refresh`);
      const edits = main.getByTestId(/^bp-edit-/);
      await expect(edits.first()).toBeVisible();
      const ids = await edits.evaluateAll(es => es.map(e => e.getAttribute("data-testid")!));
      for (const id of ids) {
        await main.getByTestId(id).tap();
        const draft = page.getByTestId("composer");
        await expect(draft).toHaveValue(new RegExp(id.slice("bp-edit-".length).toUpperCase() + "\\.md"));
        await expect(page.getByTestId(section)).toHaveAttribute("aria-current", "true");
        await inspect(page, draft, `${label}-${id}`);
        await draft.fill("");
        await go(page, "nav-settings");
        await settingsSection(page, section);
      }
    }
  }
});

test("the accounts header has a complete touch target below the settings tabs", async ({ page }) => {
  await setup(page);
  await go(page, "nav-settings");
  await page.getByTestId("settings-nav-accounts").click();
  const link = page.getByTestId("accounts-to-bots");
  await expect(link).toBeVisible();
  for (const width of [320, 390, 412, 699]) {
    await page.setViewportSize({ width, height: 844 });
    await expect.poll(() => link.evaluate(button => {
      const r = button.getBoundingClientRect();
      if (r.width < 44 || r.height < 44 || r.left < 0 || r.right > innerWidth) return false;
      const x = r.x + r.width / 2, y = r.y + r.height / 2;
      return [[-21, 0], [21, 0], [0, -21], [0, 21]].every(([dx, dy]) =>
        button.contains(document.elementFromPoint(x + dx, y + dy)));
    })).toBe(true);
    if (SHOTS) await page.screenshot({ path: join(SHOTS, `accounts-bots-${width}.png`) });
  }
  await link.tap();
  await expect(page.getByTestId("settings-nav-bots")).toHaveAttribute("aria-current", "page");
});

test("the audit rejects edge-clipped and covered touch targets and restores scroll", async ({page}) => {
  await page.setContent(`<meta name="viewport" content="width=device-width, initial-scale=1">
    <style>button {position:absolute;width:44px;height:44px;left:40px;top:50px;border:0;padding:0}
    #edge {left:0;width:26px}
    #edge::before {content:"";position:absolute;inset:0 -9px}
    #clip {left:120px}
    #valid {left:195px;width:26px}
    #valid::before {content:"";position:absolute;inset:0 -9px}
    </style>
    <button id="edge" aria-label="edge"></button>
    <button aria-label="covered"></button>
    <button id="clip" aria-label="clipped"></button>
    <button id="valid" aria-label="ring"></button>
    <div style="position:absolute;left:55px;top:50px;width:20px;height:44px"></div>
    <div style="position:absolute;left:154px;top:50px;width:20px;height:44px"></div>
    <div style="position:relative;overflow:auto;top:100px;width:90px;height:80px">
      <button style="top:70px" aria-label="scroll"></button>
    </div>`);
  const result = await audit(page);
  expect(result.findings.filter(f => f.kind === "e").map(f => f.text).sort()).toEqual(["clipped", "covered", "edge"]);
  expect(await page.getByLabel("scroll").evaluate(el => el.parentElement!.scrollTop)).toBe(0);
});

test("narrow mocks reject refused operations", async () => {
  await expect(mockOp("bots.rename", { bot: "nonexistent", name: "" })).rejects.toThrow("Mock refused");
});
