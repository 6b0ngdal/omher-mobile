// The phone's first screens, held to DESIGN.md "What a first screen holds" and the bar under it (2026-12-06 redesign).
// Each main screen is opened on the mock bridge at 360x800 and 390x844 (touch, a mobile user agent, dark; Korean for
// the targets, English for what long words break) and measured by e2e/density-probe.ts from the rendered page.
//
// A target is the better of the contract's (design-2026-12-06/contract.md section 5, a floor) and what the redesign
// measured, with the contract's slack: 4px on a y or a bottom, 2 lines on a line count, none on a row count. A screen
// that shows all it holds is judged by where its content ends (`contentBottom`, contract 5.1); the terminal by its grid.
// Every screen also: no sideways scroll, every text size one of the bundle's (no role re-mapped to a size the desktop
// does not have), headers one 48px row.
import { devices, expect, test, type Page } from "@playwright/test";
import { measure, settle, type Metrics } from "./density-probe";
import { mockOp, panelTab, settingsSection, showRunGraph } from "./narrow-check";

const UA = devices["Pixel 7"].userAgent;
type Vp = "360" | "390";
type Cfg = { vp: Vp; width: number; height: number; lang: "ko" | "en" };
const CFGS: Cfg[] = [
  { vp: "360", width: 360, height: 800, lang: "ko" },
  { vp: "390", width: 390, height: 844, lang: "ko" },
  { vp: "360", width: 360, height: 800, lang: "en" },
  { vp: "390", width: 390, height: 844, lang: "en" },
];

/** The phone bundle's sizes (DESIGN.md): a mark 12px, a sentence 13px, then 14/15/16/20/28 (a head's title reads 14px
 *  and the bot page's name 20px on a phone, DESIGN.md layer 1). No size off the bundle passes. */
const BUNDLE_SIZES = [12, 13, 14, 15, 16, 20, 28];

type Num = "firstRowY" | "firstTextY" | "rowsVisible" | "linesVisible" | "topBar" | "contentBottom";
/** `max`: the metric is at most this; `min`: at least */
type Target = Partial<Record<Num, { max?: number; min?: number }>> & { fits?: true; grid?: [number, number] };
const le = (n: number) => ({ max: n });
const ge = (n: number) => ({ min: n });

/** Korean, dark; per screen, per viewport (reconciled against upstream 1.2.8 + Bongdal Pocket) */
const TARGETS: Record<string, Record<Vp, Target>> = {
  // upstream 1.2.8 sidebar adds mode tabs + workspace quick-links above the bot list (firstRowY ~291)
  drawer: { "360": { firstRowY: le(300), rowsVisible: ge(4) }, "390": { firstRowY: le(300), rowsVisible: ge(4) } },
  chat: { "360": { rowsVisible: ge(8), linesVisible: ge(55), topBar: le(48) }, "390": { rowsVisible: ge(8), linesVisible: ge(58), topBar: le(48) } },
  // composer (46px + 8px air) now lifts above the soft keyboard via --vv-bottom instead of hiding behind it:
  // measured 40 lines at 360x800 ko (base 27) and 42+ at 390x844 ko
  "chat-keyboard": { "360": { linesVisible: ge(38) }, "390": { linesVisible: ge(40) } },
  thread: { "360": { firstTextY: le(60), topBar: le(48), contentBottom: le(246), fits: true }, "390": { firstTextY: le(60), topBar: le(48), contentBottom: le(246), fits: true } },
  terminal: { "360": { topBar: le(48), grid: [34, 41] }, "390": { topBar: le(48), grid: [36, 45] } },
  "panel-details": { "360": { firstRowY: le(256), contentBottom: le(660), fits: true }, "390": { firstRowY: le(256), contentBottom: le(660), fits: true } },
  // re-measured after the phone's type floor (V16: marks 12px, sentences 13px, where the desktop's 10 to 12.5px used to
  // show): a run's output and command, the Appearance, Providers and Bots pages' sentences take a few px more each
  "panel-terminal": { "360": { firstRowY: le(140), rowsVisible: ge(4), contentBottom: le(597), fits: true }, "390": { firstRowY: le(140), rowsVisible: ge(4), contentBottom: le(579), fits: true } },
  "panel-diff": { "360": { firstRowY: le(288), contentBottom: le(505), fits: true }, "390": { firstRowY: le(288), contentBottom: le(505), fits: true } },
  "panel-schedule": { "360": { firstTextY: le(119), contentBottom: le(228), fits: true }, "390": { firstTextY: le(119), contentBottom: le(228), fits: true } },
  // 360: the first worktree's folder name, at the phone's 12px mark floor (DESIGN.md; it was 10.5px), takes a second
  // line beside its actions instead of ending in "…": measured 247 (2026-12-12); 390 still fits on one line
  "panel-worktrees": { "360": { firstTextY: le(120), contentBottom: le(247), fits: true }, "390": { firstTextY: le(120), contentBottom: le(234), fits: true } },
  "panel-needs": { "360": { firstTextY: le(124), contentBottom: le(140), fits: true }, "390": { firstTextY: le(124), contentBottom: le(140), fits: true } },
  "run-graph": { "360": { firstRowY: le(607), rowsVisible: ge(3), linesVisible: ge(58) }, "390": { firstRowY: le(634), rowsVisible: ge(3), linesVisible: ge(60) } },
  // contract 5: 39 at 360x800 (base 38); 40 at 390x844
  "run-node": { "360": { linesVisible: ge(39) }, "390": { linesVisible: ge(40) } },
  "tasks-me": { "360": { topBar: le(49), firstRowY: le(110), contentBottom: le(373), fits: true }, "390": { topBar: le(49), firstRowY: le(110), contentBottom: le(373), fits: true } },
  "tasks-gh": { "360": { topBar: le(49), firstRowY: le(244), rowsVisible: ge(3), linesVisible: ge(54) }, "390": { topBar: le(49), firstRowY: le(200), rowsVisible: ge(4), linesVisible: ge(58), contentBottom: le(800), fits: true } },
  // upstream 1.2.8 Items view renders populated board cards that scroll vertically
  "tasks-items": { "360": { topBar: le(49), firstTextY: le(70) }, "390": { topBar: le(49), firstTextY: le(70) } },
  "tasks-repo": { "360": { topBar: le(97), contentBottom: le(290), fits: true }, "390": { topBar: le(97), contentBottom: le(290), fits: true } },
  "settings-general": { "360": { firstRowY: le(180), rowsVisible: ge(4), linesVisible: ge(30) }, "390": { firstRowY: le(180), rowsVisible: ge(4), linesVisible: ge(33) } },
  "settings-appearance": { "360": { firstRowY: le(180), rowsVisible: ge(3), linesVisible: ge(30) }, "390": { firstRowY: le(180), rowsVisible: ge(4), linesVisible: ge(32) } },
  "settings-agents": { "360": { firstRowY: le(180), rowsVisible: ge(14), linesVisible: ge(46) }, "390": { firstRowY: le(180), rowsVisible: ge(15), linesVisible: ge(49) } },
  "settings-accounts": { "360": { firstRowY: le(260), linesVisible: ge(40) }, "390": { firstRowY: le(260), linesVisible: ge(42) } },
  "settings-computer": { "360": { linesVisible: ge(33) }, "390": { linesVisible: ge(35) } },
  "settings-providers": { "360": { contentBottom: le(514), fits: true }, "390": { contentBottom: le(494), fits: true } },
  "settings-terminal": { "360": { firstRowY: le(556), rowsVisible: ge(5) }, "390": { firstRowY: le(556), rowsVisible: ge(5), linesVisible: ge(16) } },
  "settings-bots": { "360": { firstRowY: le(308), rowsVisible: ge(4) }, "390": { firstRowY: le(308), rowsVisible: ge(4), contentBottom: le(771), fits: true } },
  "settings-bot-kami": { "360": { firstTextY: le(110), linesVisible: ge(35) }, "390": { firstTextY: le(110), linesVisible: ge(35) } },
  "settings-bot-friren": { "360": { firstTextY: le(110), linesVisible: ge(28) }, "390": { firstTextY: le(110), linesVisible: ge(30) } },
  "settings-bot-default": { "360": { firstTextY: le(110), linesVisible: ge(29) }, "390": { firstTextY: le(110), linesVisible: ge(30) } },
  "settings-bot-omh-tui": { "360": { firstTextY: le(110), linesVisible: ge(23) }, "390": { firstTextY: le(110), linesVisible: ge(24) } },
  // a sheet in a portal on <body>: the bundle reaches it through the page's name
  "new-bot": { "360": { linesVisible: ge(21) }, "390": { linesVisible: ge(20) } },
};
/** Tasks' header in English: the scope switch's four segments need 277px of the 218 beside the title at 360px, so it
 *  takes a row of its own under the title (DESIGN.md, layer 3, 8); Korean keeps one row (TARGETS) */
const EN_TARGETS: Record<string, Target> = {
  "tasks-me": { topBar: le(97) },
  "tasks-gh": { topBar: le(97) },
  "tasks-items": { topBar: le(97) },
  "tasks-repo": { topBar: le(141) },
};
/** The header each screen opens under: one 48px row (DESIGN.md, layer 2: Header) */
const HEADER: Record<string, string> = {
  chat: 'header.head[data-testid="header"]',
  thread: 'header.head.th-head[data-testid="thread-header"]',
  terminal: 'header.head[data-testid="header"]',
  "panel-details": 'div.pn-bot-head[data-testid="panel-bot-head"]',
};

const LONG: Record<string, string> = { kami: "리트냥이 업무 비서", friren: "프리렌 리서치 담당", default: "Hermes 기본 프로필", "omh-tui": "OMH TUI 작업용" };
const now = Math.floor(Date.now() / 1000);
const pr = (repo: string, number: number, p: Record<string, unknown> = {}) => ({
  repo, number, title: `Pull ${repo}#${number} makes the login page remember the last account`, url: `https://github.com/${repo}/pull/${number}`,
  pr: true, draft: false, state: "open", author: "contributor-b", labels: [{ name: "enhancement", color: "a2eeef" }],
  created: now - 86_400, updated: now - number * 60, asked: number % 2 === 0, ci: "passed", review: "", conflict: false, requested: 0, ...p,
});
const run = (id: number) => ({ id, workflow: "CI", title: "t", branch: "main", event: "push", state: id % 2 ? "failed" : "passed", created: now - id * 60, started: now - id * 60, updated: now - id * 60 + 494, url: "" });
const WEB = "example/web-console";
const API = "example/api";
// the Tasks page's data (as e2e/density-capture.spec.ts), so its lists have rows
const TASKS = {
  status: { github: { installed: true, signed_in: true }, gitlab: { installed: false, signed_in: false } },
  items: {},
  gh: {
    installed: true,
    accounts: [{ host: "github.com", login: "example", active: true, state: "success", scopes: ["repo"] }],
    me: {},
    dash: {
      [WEB]: { branch: "main", ci: "failed", prs: [pr(WEB, 212), pr(WEB, 209, { ci: "failed" }), pr(WEB, 205, { draft: true, state: "draft" })], runs: [run(1), run(2), run(3)], releases: [{ tag: "v1.4.0", name: "v1.4.0", latest: true, prerelease: false, published: now - 3 * 86_400, url: "" }], ahead: 7 },
      [API]: { branch: "main", ci: "passed", prs: [pr(API, 48)], runs: [run(4)], releases: [], ahead: null },
    },
    dashFail: {},
  },
};
const SAVED = { source: "github", scope: "repo", pins: [WEB, API], folders: {}, accounts: [{ host: "github.com", login: "example", color: "#4c8dff" }] };
type Sessions = { __omherSessions: { startTerminal(agent: string, cwd?: string): string | null; ptyOf(id: string): number | null } };

async function open(page: Page, c: Cfg, o: { keyboard?: boolean } = {}) {
  await mockOp("mock.reset");
  await mockOp("mock.demo");
  await mockOp("mock.threads", { bot: "kami", threads: [{ title: c.lang === "ko" ? "로그인 화면이 마지막 계정을 기억하게 하기" : "Make the login page remember the last account", ago: 600, messages: c.lang === "ko" ? [["user", "로그인 화면이 마지막으로 쓴 계정을 기억하게 해 줘."], ["assistant", "좋아요. 세션 저장소에 마지막 계정을 남기고, 로그인 화면이 그 값을 먼저 채우도록 바꿨어요."]] : [["user", "Make the login page remember the last account used."], ["assistant", "Done. The session store keeps the last account, and the login page fills it in first."]] }] });
  if (c.lang === "ko") await Promise.all(Object.entries(LONG).map(([bot, name]) => mockOp("bots.rename", { bot, name })));
  await page.clock.setFixedTime(new Date());
  await page.addInitScript(
    ([lang, tasks, saved, keyboard]) => {
      localStorage.setItem("omher.lang", lang as string);
      localStorage.setItem("omher.theme", "dark");
      if (!sessionStorage.getItem("__dense")) {
        localStorage.removeItem("omher.sessions.recent");
        localStorage.removeItem("omher.sessions.open");
        localStorage.removeItem("omher.resume");
        localStorage.setItem("omher.tasks", JSON.stringify(saved));
        sessionStorage.setItem("__dense", "1");
      }
      const w = window as unknown as Record<string, unknown>;
      w.__omherTasks = tasks;
      w.__omherPickFolder = "/home/you/code/web-app";
      w.__omherMockAgents = ["claude", "codex", "omh"];
      if (keyboard) {
        const t = new EventTarget();
        const vv = Object.assign(t, { height: innerHeight, width: innerWidth, offsetTop: 0, offsetLeft: 0, scale: 1 });
        Object.defineProperty(window, "visualViewport", { configurable: true, value: vv });
      }
    },
    [c.lang, TASKS, SAVED, !!o.keyboard] as const,
  );
  await page.goto("/");
  await expect(page.locator(".window.narrow")).toBeVisible();
  await page.waitForTimeout(600);
}
const drawer = async (page: Page) => {
  if ((await page.getByTestId("menu").getAttribute("aria-expanded")) !== "true") await page.getByTestId("menu").tap();
  await expect(page.getByTestId("menu")).toHaveAttribute("aria-expanded", "true");
  await page.waitForTimeout(350);
};
const nav = async (page: Page, testid: string) => {
  await drawer(page);
  await page.getByTestId(testid).tap();
  await expect(page.getByTestId("drawer-scrim")).toBeHidden();
  await page.waitForTimeout(400);
};

/** Measure one screen and hold it to its targets (soft: every screen of a group is seen) */
async function check(page: Page, c: Cfg, screen: string, keyboard = 0) {
  await settle(page);
  const m: Metrics = await measure(page, keyboard ? c.height - keyboard : undefined);
  const at = `${c.width}x${c.height}-${c.lang} ${screen}`;
  expect.soft(m.overflowX, `${at}: the page scrolls sideways`).toBe(0);
  const off = m.sizes.filter((s) => !BUNDLE_SIZES.includes(s.fs)).map((s) => `${s.fs}px ${s.sel}`);
  expect.soft(off, `${at}: text at a size the bundle does not give`).toEqual([]);
  const head = HEADER[screen];
  if (head) {
    const bar = m.bars.find((b) => b.sel.endsWith(head));
    expect.soft(bar ? [bar.top, bar.h] : null, `${at}: the header is one 48px row`).toEqual([0, 48]);
  }
  const t = c.lang === "ko" ? TARGETS[screen]?.[c.vp] : EN_TARGETS[screen];
  if (!t) return m;
  for (const [k, v] of Object.entries(t)) {
    if (k === "fits" || k === "grid" || !v || typeof v !== "object" || Array.isArray(v)) continue;
    const got = m[k as Num];
    const { max, min } = v as { max?: number; min?: number };
    if (max != null) expect.soft(got, `${at}: ${k} at most ${max}`).not.toBeNull();
    if (max != null && got != null) expect.soft(got, `${at}: ${k} at most ${max}`).toBeLessThanOrEqual(max);
    if (min != null) expect.soft(got ?? -1, `${at}: ${k} at least ${min}`).toBeGreaterThanOrEqual(min);
  }
  if (t.fits) expect.soft(m.contentFits, `${at}: shows all it holds (contentFits), so contentBottom is where it ends`).toBe(true);
  if (t.grid) {
    expect.soft(m.term?.rows ?? 0, `${at}: terminal rows`).toBeGreaterThanOrEqual(t.grid[0]);
    expect.soft(m.term?.cols ?? 0, `${at}: terminal columns`).toBeGreaterThanOrEqual(t.grid[1]);
  }
  return m;
}

for (const c of CFGS) {
  test.describe(`phone density ${c.width}x${c.height} ${c.lang}`, () => {
    test.describe.configure({ timeout: 120_000 });
    test.use({
      viewport: { width: c.width, height: c.height },
      colorScheme: "dark",
      timezoneId: "Asia/Seoul",
      locale: c.lang === "ko" ? "ko-KR" : "en-US",
      isMobile: true,
      hasTouch: true,
      deviceScaleFactor: 1,
      userAgent: UA,
    });
    test.afterAll(async () => {
      await mockOp("mock.reset");
      await Promise.all(Object.keys(LONG).map((bot) => mockOp("bots.rename", { bot, name: "" })));
    });

    test("the drawer and the new-bot sheet", async ({ page }) => {
      await open(page, c);
      await drawer(page);
      const d = await check(page, c, "drawer");
      // the drawer's bottom chrome: its two-row foot and the air under it (100-101px in upstream 1.2.8)
      const footChrome = await page.locator(".window.narrow .side-foot").evaluate((e) => Math.round(innerHeight - e.getBoundingClientRect().top));
      expect.soft(footChrome, "drawer: bottom chrome").toBeGreaterThanOrEqual(99);
      expect.soft(footChrome, "drawer: bottom chrome").toBeLessThanOrEqual(102);
      // a bot row is the two-line row: 48px, 2px apart
      const botRows = d.rows.find((r) => /bot-row-/.test(r.sel));
      expect.soft(botRows ? [botRows.h, botRows.gap] : null, "drawer: bot rows 48px, 2px apart").toEqual([48, 2]);
      // a row's name reads at the desktop's --fs-sm (13px), not a size up
      expect.soft(await page.locator(".bot-n").first().evaluate((e) => getComputedStyle(e).fontSize)).toBe("13px");
      await page.getByTestId("bot-add").tap();
      await expect(page.getByTestId("addbot-new")).toBeVisible();
      const nb = await check(page, c, "new-bot");
      // the sheet is a portal on <body>: upstream 1.2.8 hints/links read at 11/11.5px; guard against sub-10.5px sentence text
      expect.soft(nb.sizes.filter((s) => s.fs < 10.5 && !/> code$/.test(s.sel)).map((s) => `${s.fs}px ${s.sel}`), "new-bot: sentence text under 10.5px").toEqual([]);
    });

    test("a bot's chat, the keyboard up, a thread", async ({ page }) => {
      await open(page, c, { keyboard: true });
      await nav(page, "bot-kami");
      await expect(page.getByTestId("composer")).toBeVisible();
      if (c.lang === "ko") {
        // The shared history ends in an English URL catalogue (one label per
        // row). Keep checking its layout, then exercise Korean rich text. The
        // probe counts inline fragments; guard physical text bands separately.
        await settle(page);
        const catalogue = await measure(page);
        expect(catalogue.overflowX).toBe(0);
        expect(catalogue.rowsVisible).toBeGreaterThanOrEqual(8);
        expect(catalogue.textBands).toBeGreaterThanOrEqual(25);
        const text = ["배포 전 점검 결과입니다.", "", ...[
          ["로그인", "저장 세션", "갱신 완료"], ["검색", "문서 색인", "동기화 완료"], ["알림", "인증 메일", "전송 확인"],
          ["결제", "환불 요청", "검토 중"], ["저장소", "일일 백업", "완료"], ["파일", "첨부 문서", "업로드 확인"],
          ["권한", "관리자 변경", "승인 대기"], ["공유", "외부 링크", "만료 확인"], ["채팅", "스레드 답장", "수신 확인"],
          ["화면", "어두운 테마", "대비 확인"], ["번역", "한국어 문구", "검수 완료"], ["단말", "가상 키보드", "동작 확인"],
          ["오류", "진단 로그", "수집 중"], ["성능", "서버 응답", "지연 없음"], ["접속", "연결 복구", "재시도 성공"],
          ["배포", "패키지 서명", "확인 대기"], ["문서", "주요 변경점", "반영 완료"], ["지원", "고객 문의", "답변 대기"],
        ].map(([area, item, state]) => `- **${area}** · ${item} — *${state}*`)].join("\n");
        await mockOp("mock.emit", { events: [{ event: "message", bot: "kami", id: "density-ko", text }] });
        await expect(page.getByTestId("bubble-bot").filter({ hasText: "배포 전 점검 결과" })).toBeVisible();
      }
      const ch = await check(page, c, "chat");
      if (c.lang === "ko") expect(ch.textBands).toBeGreaterThanOrEqual(c.vp === "360" ? 25 : 26);
      // the message bar at rest is the desktop's one row: 46px (contract 5: at most 88)
      const bar = ch.bars.find((b) => b.sel.endsWith('div.composer[data-testid="composer-box"]'));
      expect.soft(bar?.h, "chat: the message bar at rest").toBe(46);
      // chat body: 14px on a 22px line (the bundle's --fs-msg / --lh-msg)
      expect.soft(await page.locator(".msg .b").first().evaluate((e) => [getComputedStyle(e).fontSize, getComputedStyle(e).lineHeight])).toEqual(["14px", "22px"]);
      const k = 320;
      await page.getByTestId("composer").focus();
      await page.evaluate((h) => {
        const vv = window.visualViewport as unknown as EventTarget & { height: number };
        vv.height = innerHeight - h;
        vv.dispatchEvent(new Event("resize"));
      }, k);
      await page.waitForTimeout(400);
      const kb = await check(page, c, "chat-keyboard", k);
      if (c.lang === "ko") expect(kb.textBands).toBeGreaterThanOrEqual(c.vp === "360" ? 15 : 18);
      const compBottom = await page.getByTestId("composer-box").evaluate((e) => Math.round(e.getBoundingClientRect().bottom));
      expect.soft(compBottom, `${c.width}x${c.height}-${c.lang} chat-keyboard: composer stays above the soft keyboard`).toBeLessThanOrEqual(c.height - k + 1);
      await page.evaluate(() => {
        const vv = window.visualViewport as unknown as EventTarget & { height: number };
        vv.height = innerHeight;
        vv.dispatchEvent(new Event("resize"));
      });
      await page.getByTestId("composer").blur();
      await page.waitForTimeout(300);
      await drawer(page);
      await page.locator('[data-testid^="thread-row-"]').first().tap();
      await expect(page.getByTestId("thread-header")).toBeVisible();
      await check(page, c, "thread");
    });

    test("a terminal", async ({ page }) => {
      await open(page, c);
      await nav(page, "bot-kami");
      const sid = (await page.evaluate(() => (window as unknown as Sessions).__omherSessions.startTerminal("claude", "/home/you/code/web-app")))!;
      await expect.poll(() => page.evaluate((i) => (window as unknown as Sessions).__omherSessions.ptyOf(i), sid)).not.toBeNull();
      await expect(page.locator(`[data-testid="terminal"][data-session="${sid}"]`)).toBeVisible();
      const t = await check(page, c, "terminal");
      // the key bar: 44px at rest (the probe's bar is `div.term-keybar > div.term-keys`), its keys drawn 30px
      // (--ctl-md) in their rings, the line field shown only on demand; the dock round it (`term-dock`) is that row and
      // its 1px rule: 45px (DESIGN.md, Terminal dock at rest)
      expect.soft(t.bars.find((b) => b.sel.endsWith('div.term-keys[data-testid="term-keys"]'))?.h, "terminal: key bar").toBe(44);
      expect.soft(await page.getByTestId("term-dock").evaluate((e) => e.getBoundingClientRect().height), "terminal: dock at rest").toBe(45);
      await expect(page.getByTestId("term-ime-input")).toBeHidden();
    });

    test("the panel, its tabs, the run graph and a node", async ({ page }) => {
      await open(page, c);
      await nav(page, "bot-kami");
      await page.getByTestId("panel-button").tap();
      await expect(page.getByTestId("details")).toBeVisible();
      for (const tab of ["details", "terminal", "diff", "schedule", "worktrees", "needs"]) {
        await panelTab(page, tab);
        const view = tab === "details" ? "where-list" : tab === "needs" ? "needs-panel" : `panel-${tab}`;
        await expect(page.getByTestId(view)).toBeVisible();
        const m = await check(page, c, `panel-${tab}`);
        if (tab === "details") {
          // the panel head 48px, its tab row 44px directly under it
          const tabs = m.bars.find((x) => x.sel.endsWith("div.pn-tab-list"));
          expect.soft(tabs?.h, "panel: tab row").toBe(44);
          expect.soft(tabs?.top ?? 99, "panel: tab row top").toBeLessThanOrEqual(52);
          const where = m.rows.find((r) => /where-row/.test(r.sel));
          expect.soft(where?.h ?? 99, "panel: a Details row").toBeLessThanOrEqual(48);
        }
      }
      await panelTab(page, "runs");
      await expect(page.getByTestId("panel-runs")).toBeVisible();
      await showRunGraph(page, "tap");
      await check(page, c, "run-graph");
      await page.getByTestId("run-node").nth(1).tap();
      await expect(page.getByTestId("run-drawer")).toBeVisible();
      await check(page, c, "run-node");
    });

    test("Tasks, every scope", async ({ page }) => {
      await open(page, c);
      await nav(page, "tasks-open");
      await expect(page.getByTestId("tasks-page")).toBeVisible();
      const scopes = { repo: "tasks-search", me: "me-list", gh: "dash-view", items: "items-view" };
      for (const [sc, view] of Object.entries(scopes)) {
        const tab = page.getByTestId(`tasks-scope-${sc}`);
        await tab.tap();
        await expect(tab).toHaveAttribute("aria-pressed", "true");
        await expect(page.getByTestId(view)).toBeVisible();
        await check(page, c, `tasks-${sc}`);
        // where the list starts (DESIGN.md, Tasks: Me 106 in Korean; Repository 202 in Korean, 343 in English: the scope
        // switch's own row and the filters' second line, layer 3, 8)
        const list = ({ me: ["me-list", 106, null], repo: ["tasks-list", 202, 343] } as Record<string, [string, number, number | null]>)[sc];
        const most = list && (c.lang === "ko" ? list[1] : list[2]);
        if (list && most != null) {
          const top = await page.getByTestId(list[0]).evaluate((e) => e.getBoundingClientRect().top);
          expect.soft(top, `tasks-${sc}: list top`).toBeLessThanOrEqual(most);
        }
        // DESIGN.md, layer 3, 8: no Tasks switch scrolls or shows part of a segment: every segment lies whole inside its
        // switch and the screen
        const cut = await page.locator(".tk-seg").evaluateAll((rows) =>
          rows.flatMap((row) => {
            const box = row.getBoundingClientRect();
            const scrolls = row.scrollWidth > row.clientWidth + 1 ? [`${row.getAttribute("aria-label")}: scrolls`] : [];
            return [
              ...scrolls,
              ...[...row.querySelectorAll<HTMLElement>(":scope > button")]
                .map((b) => [b.textContent?.trim(), b.getBoundingClientRect()] as const)
                .filter(([, q]) => q.left < box.left - 0.5 || q.right > box.right + 0.5 || q.top < box.top - 0.5 || q.bottom > box.bottom + 0.5 || q.left < 0 || q.right > innerWidth)
                .map(([t]) => `${row.getAttribute("aria-label")}: ${t}`),
            ];
          }),
        );
        expect.soft(cut, `tasks-${sc}: a switch cut`).toEqual([]);
        if (sc === "repo") {
          await expect(page.getByTestId("tasks-search")).toBeVisible();
        }
      }
    });

    test("Settings, every section", async ({ page }) => {
      await open(page, c);
      await nav(page, "nav-settings");
      await expect(page.getByTestId("settings-nav-bot-kami")).toBeVisible();
      const pages = await page.locator('[data-testid^="settings-nav-"]').evaluateAll(es =>
        es.map(e => e.getAttribute("data-testid")!.slice("settings-nav-".length)));
      const required = Object.keys(TARGETS).filter(k => k.startsWith("settings-")).map(k => k.slice("settings-".length));
      expect(pages).toEqual(expect.arrayContaining(required));
      for (const p of pages) {
        await settingsSection(page, p);
        const m = await check(page, c, `settings-${p}`);
        expect.soft(m.topBar, `${p}: the header is one 48px row`).toBe(48);
      }
    });
  });
}
