// The phone's type scale: on a 412px window every visible sentence is 13px or larger and a mark (a time, a count, a
// badge, a status word, a caption, a chip's label: DESIGN.md, layer 1) is 12px or larger. Keep the existing
// nine-size ceiling for mixed desktop styles. The only spaced-out capitals are the desktop's group
// captions, which take no tracking in a script without case (ko, ja, zh). A field's iOS 16px floor is a rule only iOS
// matches (`@supports (-webkit-touch-callout: none)`): src/theme/phone.test.ts holds its text, so Chromium checks no
// field size here.
// (home's group titles are the grammar: sentence case, no tracking). Terminals (xterm) and code blocks keep their own
// sizes. Shots (OMHER_SHOTS=<dir>): narrow-type-<screen>.png for each.
import { expect, test, type Page } from "@playwright/test";
import { go, panelTab, settingsSection, setup, SHOTS, toChat } from "./narrow-check";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

test.use({ viewport: { width: 412, height: 915 }, isMobile: true, hasTouch: true });
test.setTimeout(60_000);

const MAX_SIZES = 9;

// Only explicitly marked metadata gets the mark floor. A short clause can be a
// complete sentence in any language, including scripts without word spaces.
const MARKS = [
  "time", "code", "kbd", ".mono", ".day", ".tk-bar-main", ".bot-t", ".side-sh", ".nav", ".tr-age", ".th-time", ".mp-l", ".eff",
  ".pn-sec", ".pn-tab", ".pn-r", ".dx-file-name", ".dx-viewed-btn", ".ew-sec", ".details-edit", ".details-id span", ".ew-ss .st", ".ew-src", ".pn-st", ".pn-cmd",
  ".pn-src", ".pn-exit", ".pn-cwd", ".pn-ts", ".pn-btn", ".wt-tap", ".df-l", ".wf-git", ".her-pick-cur",
  ".ph-meta", ".ph-who-t", ".bx-ft", ".bx-w", ".bx-prn", ".bx-t",
  ".bv-sec h3", ".bx-dim", ".bv-dep-t", ".bv-dep-on",
  ".pg-botchip-n", ".pg-chip", ".pg-n", ".pg-btn", ".au-sched", ".au-st-t", ".au-when small", "[data-testid=auto-summary]",
  ".pl-tabs small", ".pl-badge", ".pl-adds span:not(.need)", ".ap-state", ".ap-h", ".tk-repo", ".tk-src-b", ".tk-seg button", ".tk-pill",
  ".ag-tier", ".ag-state", ".be-st", ".wr-adv > summary", ".mseg button", ".st-gh", ".st-btn", ".st-count", ".st-tag", ".bc-model", ".bc-st", ".bc-list", ".bc-place", ".tm-gh",
  ".be-link", ".be-place", ".be-stat", ".pf-st", ".bt-k", ".ap-swb", ".pv-key", ".pv-count", ".pv-mn", ".pv-slug",
  ".acc-pill", ".mem-badge", ".mem-stat span",
].join(", ");

/** What breaks the scale on screen: sizes seen (own text only), overly tiny sentences, and extreme tracking. */
function typeOf(page: Page) {
  return page.evaluate(marks => {
    const sizes = new Set<number>();
    const small: string[] = [];
    const caps: string[] = [];
    const name = (e: Element) => (e.getAttribute("data-testid") || String(e.className).split(" ")[0] || e.tagName).slice(0, 40);
    for (const e of document.querySelectorAll("body *")) {
      if (e.closest(".xterm, [inert], pre")) continue;
      const r = e.getBoundingClientRect();
      if (r.width < 1 || r.height < 1 || r.bottom < 0 || r.top > innerHeight || r.right < 0 || r.left > innerWidth) continue;
      const cs = getComputedStyle(e);
      if (cs.visibility === "hidden" || cs.opacity === "0") continue;
      const own = [...e.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent ?? "").join("").trim();
      if (!own) continue;
      const fs = parseFloat(cs.fontSize);
      sizes.add(fs);
      // These glyphs are a decorative avatar and the icon on an accessible
      // diff action. They still count towards the screen's size inventory.
      const icon = e.matches('.me-i[aria-hidden="true"], .dc-add[aria-label]') || !!e.closest("svg");
      if (!icon && !e.matches(".vh") && (fs < 12 || (fs < 13 && !e.closest(marks)))) {
        small.push(`${name(e)} ${cs.fontSize} "${own.slice(0, 40)}"`);
      }
      const tracking = parseFloat(cs.letterSpacing) || 0;
      const caption = Math.abs(tracking - 0.07 * fs) < 0.15 || tracking <= 0.08 * fs + 0.1;
      if (tracking > 0.3 && !caption) caps.push(`${name(e)} ${cs.textTransform} ${cs.letterSpacing} "${own.slice(0, 16)}"`);
    }
    return { sizes: [...sizes], small, caps };
  }, MARKS);
}

async function scale(page: Page, label: string) {
  await page.waitForTimeout(700);
  if (SHOTS) {
    mkdirSync(SHOTS, { recursive: true });
    await page.screenshot({ path: join(SHOTS, `narrow-type-${label}.png`) });
  }
  const t = await typeOf(page);
  expect.soft({ small: t.small, caps: t.caps }, `${label}: a sentence under 13px, a mark under 12px, or spaced-out capitals`).toEqual({ small: [], caps: [] });
  expect(t.sizes.length, `${label}: no text found`).toBeGreaterThan(0);
  expect.soft(t.sizes.length, `${label}: ${t.sizes.join(", ")}`).toBeLessThanOrEqual(MAX_SIZES);
}

test("the drawer and the chat keep to the phone's type scale", async ({ page }) => {
  await setup(page);
  await scale(page, "chat-initial");
  await page.getByTestId("menu").tap();
  await scale(page, "drawer");
  await page.getByTestId("bot-kami").tap();
  await scale(page, "chat");
});

test("the details panel: every tab keeps to the scale, and a bot's name is not capitalised", async ({ page }) => {
  await setup(page);
  await toChat(page);
  await page.getByTestId("panel-button").tap();
  await expect(page.getByTestId("details")).toBeVisible();
  const tabs = await page.locator('[data-testid^="panel-tab-"]').evaluateAll((es) => es.map((e) => e.getAttribute("data-testid") as string));
  expect(tabs.length).toBeGreaterThan(1);
  for (const tab of tabs) {
    await panelTab(page, tab.slice("panel-tab-".length));
    await scale(page, tab);
  }
  await panelTab(page, "details");
  expect(await page.locator(".pn-name").first().evaluate((e) => getComputedStyle(e).textTransform)).toBe("none");
});

for (const nav of ["automations", "plugins", "apps"] as const) {
  test(`${nav} keeps to the scale`, async ({ page }) => {
    await setup(page);
    await go(page, `nav-${nav}`);
    await scale(page, nav);
  });
}

test("every Settings section keeps to the scale", async ({ page }) => {
  test.setTimeout(90_000);
  await setup(page);
  await go(page, "nav-settings");
  const sections = await page.locator('[data-testid^="settings-nav-"]').evaluateAll((es) => es.map((e) => e.getAttribute("data-testid") as string));
  expect(sections.length).toBeGreaterThan(3);
  for (const s of sections) {
    await settingsSection(page, s.slice("settings-nav-".length));
    await scale(page, s);
  }
});

test("Tasks keeps to the scale", async ({ page }) => {
  await setup(page);
  await go(page, "tasks-open");
  await page.getByTestId("tasks-scope-repo").tap();
  await scale(page, "tasks");
});

// A chat's text on a phone reads at 14px, one Text size step above the desktop's 13px (DESIGN.md, layer 1), and
// Settings > Appearance > Text size one and two steps above it.
test("a chat's text is 14px on a phone and follows Text size from there", async ({ page }) => {
  await setup(page);
  await toChat(page);
  const bubble = page.locator(".msg .b").first();
  await expect(bubble).toBeVisible();
  const size = async (step: string | null) => {
    await page.evaluate((s) => (s ? document.documentElement.setAttribute("data-text", s) : document.documentElement.removeAttribute("data-text")), step);
    return bubble.evaluate(e => [parseFloat(getComputedStyle(e).fontSize), parseFloat(getComputedStyle(e).lineHeight)]);
  };
  expect([await size(null), await size("medium"), await size("large")]).toEqual([[14, 22], [15, 24], [16, 26]]);
});

test("a chat's text keeps its 14px whatever the terminal's font size on a phone", async ({ page }) => {
  await setup(page);
  await page.evaluate(() => localStorage.setItem("omher.term", JSON.stringify({ fontSize: 12 })));
  await page.reload();
  await toChat(page);
  const bubble = page.locator(".msg .b").first();
  await expect(bubble).toBeVisible();
  expect(await bubble.evaluate((e) => parseFloat(getComputedStyle(e).fontSize))).toBe(14);
});

test("the type audit distinguishes compact marks and CJK sentences", async ({page}) => {
  await page.setContent(`<style>body{font-size:12px}</style>
    <p>계속할까요</p><p>次に進みますか</p><p>继续操作</p>
    <time>09:30</time><time style="font-size:11.5px">09:45</time><p style="font-size:13px">继续操作</p>`);
  const { small } = await typeOf(page);
  expect(small).toHaveLength(4);
  for (const text of ["계속할까요", "次に進みますか", "继续操作", "09:45"]) expect(small.join(" ")).toContain(text);
});
