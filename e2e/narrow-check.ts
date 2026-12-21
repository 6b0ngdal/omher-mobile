// The phone layout check the narrow sweeps share: what on screen does not fit a 412px window. Each line names one
// problem; an empty list is a page a phone can read and use.
import { expect, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { mock } from "./mock-call";
import { motionDone } from "./motion";

export const mockOp: <T = unknown>(op: string, params?: Record<string, unknown>) => Promise<T> = mock;

export async function showRunGraph(page: Page, action: "click" | "tap" = "click") {
  const graph = page.getByTestId("run-graph");
  const row = page.getByTestId("run-row").first();
  await expect(graph.or(row).filter({ visible: true }).first()).toBeVisible();
  if (!(await graph.isVisible())) await row[action]();
  await expect(graph).toBeVisible();
}

export const SHOTS = process.env.OMHER_SHOTS || "";

/** What is broken on screen: text a letter or two a line, or a box past the right edge outside a sideways scroller. */
export function broken(page: Page, graph = false): Promise<string[]> {
  return page.evaluate((graph) => {
    const W = innerWidth;
    const out = new Set<string>();
    const name = (e: Element) => (e.getAttribute("data-testid") || String(e.className).split(" ")[0] || e.tagName).slice(0, 40);
    // inside something that scrolls sideways on purpose (a chip row, a code block); the app's frame (.window) clips
    // everything, so the walk stops there and a box past the edge outside a real scroller counts
    const scrolls = (e: Element) => {
      for (let n = e.parentElement; n && !n.matches(".window"); n = n.parentElement) {
        const ox = getComputedStyle(n).overflowX;
        if (ox === "auto" || ox === "scroll") return true;
      }
      return false;
    };
    for (const e of document.querySelectorAll("main *, .details *, .ui-pop *, [data-testid='side-wrap'] *")) {
      const r = e.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) continue;
      const cs = getComputedStyle(e);
      if (cs.visibility === "hidden") continue;
      const own = [...e.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent ?? "").join("").trim();
      const line = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.3;
      if (own.length >= 3 && r.height > line * 2.6 && r.width < parseFloat(cs.fontSize) * 2.6) out.add(`text broken into a column: ${name(e)} "${own.slice(0, 14)}" ${Math.round(r.width)}px wide`);
      if (r.right > W + 2 && r.left < W && !scrolls(e)) out.add(`past the right edge: ${name(e)} to ${Math.round(r.right)}px`);
      // cut short: an ellipsis or a line limit hides part of the text (terminals and code blocks keep their own lines)
      // two summaries are left as they are: a bot's preview in the drawer (three lines; its whole text is its chat),
      // and a plan graph's node, drawn at a computed height (the node opens with its whole title and steps). With
      // `graph` the node's title is checked too; its model line still ends in "…" where the box is narrow, as the
      // desktop's does (its detail says it whole)
      if (!e.closest(graph ? ".xterm, pre, .menu-b, .bot-p, .bx-facts, .ss-head-path [data-testid='session-cwd'], .window.narrow .hm-name" : ".xterm, pre, .menu-b, .bot-p, .bv-boxes, .ss-head-path [data-testid='session-cwd'], .window.narrow .hm-name") && (e as HTMLElement).innerText?.trim().length > 1) {
        const clamp = cs.webkitLineClamp && cs.webkitLineClamp !== "none" && e.scrollHeight > e.clientHeight + 2;
        const ell = cs.textOverflow === "ellipsis" && e.scrollWidth > e.clientWidth + 1;
        if (clamp || ell) out.add(`text cut short: ${name(e)} "${(e as HTMLElement).innerText.trim().slice(0, 20)}"`);
        // clipped without an ellipsis: a box that hides what runs past its own edge, holding text that does
        const ox = cs.overflowX;
        if (!ell && (ox === "hidden" || ox === "clip") && e.scrollWidth > e.clientWidth + 2 && (graph || !e.closest(".bv-boxes"))) {
          const inner = [...e.querySelectorAll("*")].some((c) => {
            const cr = c.getBoundingClientRect();
            const own = [...c.childNodes].some((n) => n.nodeType === 3 && (n.textContent ?? "").trim());
            return own && cr.width > 0 && cr.right > r.right + 2;
          });
          if (inner) out.add(`text clipped at a box's edge: ${name(e)} "${(e as HTMLElement).innerText.trim().slice(0, 20)}"`);
        }
      }
    }
    // every control a finger can reach. Cut off at the screen's side: checked on every control, covered or not and
    // however far down the page. Too small to tap (under 24px, WCAG 2.5.8): checked on what is on top at its centre,
    // so a covered or closed control does not count. A toggle is checked for keeping its drawn shape instead.
    for (const e of document.querySelectorAll(":is(main, .details, .ui-pop) :is(button, a[href], [role='tab'], [role='button'], [role='switch']), [data-testid='side-wrap'] button")) {
      const r = e.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) continue;
      if (e.closest("[inert], [aria-hidden='true']")) continue;
      const label = (e.getAttribute("aria-label") || (e as HTMLElement).innerText || name(e)).trim().slice(0, 20);
      if ((r.left < -1 || r.right > W + 1) && !scrolls(e)) out.add(`control cut off at the screen's edge: "${label}" ${Math.round(r.left)}..${Math.round(r.right)}px`);
      // a link inside a sentence takes the sentence's line (WCAG 2.5.8 leaves inline targets out)
      if (e.tagName === "A" && getComputedStyle(e).display === "inline") continue;
      if (e.matches("[role='switch'], .pg-tog, .acc-switch")) {
        if (r.width < r.height * 1.4) out.add(`toggle lost its shape: "${label}" ${Math.round(r.width)}x${Math.round(r.height)}px`);
        continue;
      }
      if (r.bottom < 0 || r.top > innerHeight || r.right < 0 || r.left > W) continue;
      const top = document.elementFromPoint(r.left + r.width / 2, Math.min(Math.max(r.top + r.height / 2, 0), innerHeight - 1));
      if (!top || !(e === top || e.contains(top))) continue;
      // a control drawn under 24px is tappable only through a full 44px ring (DESIGN.md: a filled control drawn at the
      // desktop's size, a transparent 44px ring takes the finger): measured as what a finger reaches from its centre
      const reach = (dx: number, dy: number) => {
        const cx = r.left + r.width / 2, cy = Math.min(Math.max(r.top + r.height / 2, 0), innerHeight - 1);
        let n = 0;
        for (const s of [1, -1])
          for (let k = 1; k <= 30; k++) {
            const t = document.elementFromPoint(cx + dx * s * k, cy + dy * s * k);
            if (!t || !(e === t || e.contains(t))) break;
            n++;
          }
        return n + 1;
      };
      const w = r.width < 24 ? reach(1, 0) : r.width;
      const h = r.height < 24 ? reach(0, 1) : r.height;
      if ((r.width < 24 && w < 43.5) || (r.height < 24 && h < 43.5)) out.add(`control too small to tap: "${label}" ${Math.round(r.width)}x${Math.round(r.height)}px, reached ${Math.round(w)}x${Math.round(h)}px`);
    }
    // a one-line field whose hint is wider than the field: flag squeezed narrow inputs while allowing upstream 1.2.8's
    // long Korean example prompts on full-width ask inputs (automations, plugins, apps) to ellipsize naturally
    const ctx = document.createElement("canvas").getContext("2d");
    for (const f of document.querySelectorAll(":is(main, .details, .ui-pop, [data-testid='side-wrap']) input[placeholder]")) {
      const el = f as HTMLInputElement;
      const r = el.getBoundingClientRect();
      if (!ctx || r.width < 1 || el.value || el.closest("[inert]")) continue;
      const cs = getComputedStyle(el);
      ctx.font = `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
      const room = el.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
      if (el.matches("[data-testid='ask-input'], .pg-ask-in") && room >= 200) continue;
      if (ctx.measureText(el.placeholder).width > room + 2) out.add(`field hint cut: "${el.placeholder.slice(0, 24)}" in ${Math.round(room)}px`);
    }
    return [...out].slice(0, 25);
  }, graph);
}


const now = () => Math.floor(Date.now() / 1000);
const pr = (repo: string, number: number, p: Record<string, unknown> = {}) => ({
  repo, number, title: `Pull ${repo}#${number} makes the login page remember the last account`, url: `https://github.com/${repo}/pull/${number}`,
  pr: true, draft: false, state: "open", author: "contributor-b", labels: [{ name: "enhancement", color: "a2eeef" }],
  created: now() - 86_400, updated: now() - number * 60, asked: number % 2 === 0, ci: "passed", review: "", conflict: false, requested: 0, ...p,
});
const run = (id: number) => ({ id, workflow: "CI", title: "t", branch: "main", event: "push", state: id % 2 ? "failed" : "passed", created: now() - id * 60, started: now() - id * 60, updated: now() - id * 60 + 494, url: "" });
const WEB = "example/web-console";
const API = "example/api";

export async function setup(page: Page, prepare?: () => Promise<unknown>) {
  await mockOp("mock.reset");
  await mockOp("mock.demo");
  await prepare?.();
  const tasks = {
    status: { github: { installed: true, signed_in: true }, gitlab: { installed: false, signed_in: false } },
    items: {},
    gh: {
      installed: true,
      accounts: [{ host: "github.com", login: "example", active: true, state: "success", scopes: ["repo"] }],
      me: {},
      dash: {
        [WEB]: { branch: "main", ci: "failed", prs: [pr(WEB, 212), pr(WEB, 209, { ci: "failed" }), pr(WEB, 205, { draft: true, state: "draft" })], runs: [run(1), run(2), run(3)], releases: [{ tag: "v1.4.0", name: "v1.4.0", latest: true, prerelease: false, published: now() - 3 * 86_400, url: "" }], ahead: 7 },
        [API]: { branch: "main", ci: "passed", prs: [pr(API, 48)], runs: [run(4)], releases: [], ahead: null },
      },
      dashFail: {},
    },
  };
  const saved = { source: "github", scope: "repo", pins: [WEB, API], folders: {}, accounts: [{ host: "github.com", login: "example", color: "#4c8dff" }] };
  await page.addInitScript(
    ([d, s]) => {
      localStorage.setItem("omher.lang", "ko");
      if (!sessionStorage.getItem("__sweep")) {
        localStorage.setItem("omher.tasks", JSON.stringify(s));
        sessionStorage.setItem("__sweep", "1");
      }
      (window as unknown as { __omherTasks: unknown }).__omherTasks = d;
    },
    [tasks, saved] as const,
  );
  await page.goto("/");
  await expect(page.getByTestId("menu")).toBeVisible();
}

export async function check(page: Page, label: string) {
  await page.waitForTimeout(700);
  if (SHOTS) {
    mkdirSync(SHOTS, { recursive: true });
    await page.screenshot({ path: join(SHOTS, `narrow-${label}.png`) });
  }
  expect(await broken(page), label).toEqual([]);
}

export async function toChat(page: Page) {
  await go(page, "bot-kami");
  await expect(page.getByTestId("composer")).toBeVisible();
  await expect(page.getByTestId("timeline")).toBeVisible();
}

export async function go(page: Page, testid: string) {
  const menu = page.getByTestId("menu");
  await menu.click();
  await expect(menu).toHaveAttribute("aria-expanded", "true");
  await motionDone(page);
  await page.getByTestId(testid).click();
  await expect(page.getByTestId("drawer-scrim")).toBeHidden();
  await motionDone(page);
}

export async function panelTab(page: Page, tab: string) {
  const button = page.getByTestId(`panel-tab-${tab}`);
  await motionDone(page);
  await button.tap();
  await expect(button).toHaveAttribute("aria-selected", "true");
  const panel = page.getByTestId("details-panel");
  await expect(panel).toBeVisible();
  await expect(panel).toHaveAttribute("data-tab", tab);
}

export async function settingsSection(page: Page, section: string) {
  const button = page.getByTestId(`settings-nav-${section}`);
  await button.tap();
  await expect(button).toHaveAttribute("aria-current", "page");
  await expect(page.getByTestId(`settings-page-${section}`)).toBeVisible();
}

/** Real bots have long names in Korean; the mock's are short English ones that hide what a long one breaks. The open
 *  sweep runs with these, and puts the short ones back after. */
const LONG_NAMES: Record<string, string> = { kami: "리트냥이 업무 비서", friren: "프리렌 리서치 담당", default: "Hermes 기본 프로필", "omh-tui": "OMH TUI 작업용" };
export const longNames = () => Promise.all(Object.entries(LONG_NAMES).map(([bot, name]) => mockOp("bots.rename", { bot, name })));
export const shortNames = () => Promise.all(Object.keys(LONG_NAMES).map((bot) => mockOp("bots.rename", { bot, name: "" })));
