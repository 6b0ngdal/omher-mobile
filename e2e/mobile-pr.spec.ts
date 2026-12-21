import { expect, test, type Page, type WebSocketRoute } from "@playwright/test";
import { mockOp } from "./narrow-check";

test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, reducedMotion: "reduce" });
test.beforeEach(async () => { await mockOp("mock.reset"); });
test.afterEach(async () => { await mockOp("mock.reset"); });

type Request = { id: string; op: string };
type Reply = { id: string; ok: boolean; result: { pr?: { title: string; headRefOid: string }; merged?: boolean } };
type Wire = {
  receive?: (op: string, reply: Reply, socket: WebSocketRoute) => boolean;
  send?: (req: Request, socket: WebSocketRoute) => boolean;
};

async function openPr(page: Page) {
  const wire: Wire = {};
  const requests: Request[] = [];
  await page.routeWebSocket(/127\.0\.0\.1.*token=e2e/, socket => {
    const server = socket.connectToServer();
    const seen = new Map<string, string>();
    socket.onMessage(raw => {
      const req: Request = JSON.parse(String(raw));
      seen.set(req.id, req.op);
      requests.push(req);
      if (!wire.send?.(req, socket)) server.send(raw);
    });
    server.onMessage(raw => {
      const reply: Reply = JSON.parse(String(raw));
      const op = seen.get(reply.id);
      if (op && wire.receive?.(op, reply, socket)) return;
      socket.send(JSON.stringify(reply));
    });
  });
  const el = (id: string) => page.getByTestId(id);
  await page.addInitScript(() => localStorage.setItem("omher.lang", "en"));
  await page.goto("/");
  await expect(el("menu")).toBeVisible();
  await expect(el("bot-kami")).toHaveAttribute("aria-current", "true");
  await el("menu").tap();
  await el("bot-friren").tap();
  await el("composer").fill("기존 초안 EN keep me");
  await el("panel-button").tap();
  await el("panel-tab-pr").tap();
  await expect(el("pr-thread-item")).toBeVisible();
  return { wire, el, calls: (op: string) => requests.filter(req => req.op === op) };
}

test("refresh disarms the old confirmation and an older reply cannot overwrite the latest PR", async ({ page }) => {
  const { wire, el, calls } = await openPr(page);
  await el("pr-merge-open").tap();
  const dialog = el("pr-merge-confirm-dialog");
  await expect(dialog).toContainText("aaaaaaa");
  let release = () => {};
  let reads = 0;
  wire.receive = (op, reply, socket) => {
    if (op !== "panel.pr_view" || !reply.result.pr) return false;
    if (++reads === 1) {
      release = () => socket.send(JSON.stringify(reply));
      return true;
    }
    reply.result.pr.title = "Newer result";
    return false;
  };
  await el("pr-refresh").tap();
  await expect.poll(() => reads).toBe(1);
  await expect(dialog).toHaveCount(0);
  await expect(el("pr-merge-open").filter({ visible: true }).and(page.locator(":enabled"))).toHaveCount(0);
  await el("pr-refresh").tap();
  await expect(el("pr-title")).toContainText("Newer result");
  await el("pr-merge-open").tap();
  release();
  await el("pr-merge-cancel").tap();
  await expect(el("pr-title")).toContainText("Newer result");
  expect(calls("panel.pr_merge")).toHaveLength(0);
});

test("reviews from a different head or an unreadable thread list cannot authorize a merge", async ({ page }) => {
  const { wire, el, calls } = await openPr(page);
  wire.send = (req, socket) => {
    if (req.op !== "panel.pr_threads") return false;
    socket.send(JSON.stringify({ id: req.id, ok: false, error: { code: "unauthenticated", message: "Private" } }));
    return true;
  };
  await el("pr-refresh").tap();
  await expect(el("pr-threads")).toContainText(/unavailable/i);
  await expect(el("pr-threads")).not.toContainText("No review comments");
  await expect(el("pr-merge-open")).toBeDisabled();
  wire.send = undefined;
  wire.receive = (op, reply) => {
    if (op === "panel.pr_view" && reply.result.pr) reply.result.pr.headRefOid = "b".repeat(40);
    return false;
  };
  await el("pr-refresh").tap();
  await expect(el("pr-summary")).toContainText("bbbbbbb");
  await expect(el("pr-merge-open")).toBeDisabled();
  await expect(el("pr-thread-item")).toHaveCount(0);
  expect(calls("panel.pr_merge")).toHaveLength(0);
});

test("the method and full target are confirmed once, and both excerpts stay in the original unsent draft", async ({ page }) => {
  const { wire, el, calls } = await openPr(page);
  await el("pr-check-log-btn").tap();
  await el("pr-add-log-draft").tap();
  await el("pr-add-thread-draft").tap();
  const dialog = el("pr-merge-confirm-dialog");
  await el("pr-merge-open").tap();
  await el("pr-merge-method").selectOption("rebase");
  await expect(dialog).toHaveCount(0);
  await el("pr-merge-open").tap();
  for (const word of ["acme/bongdal-pocket", "#108", "main", "Rebase", "a".repeat(40), "c".repeat(40)]) {
    await expect(dialog).toContainText(word);
  }
  await expect(dialog).toHaveAccessibleDescription(/acme\/bongdal-pocket #108.*Source.*feat\/wave3.*Target.*main.*Rebase/);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(el("pr-merge-open")).toBeFocused();
  await el("pr-merge-open").tap();
  let deliver = () => {};
  let accepted = false;
  wire.receive = (op, reply, socket) => {
    if (op !== "panel.pr_merge") return false;
    accepted = reply.ok;
    deliver = () => socket.send(JSON.stringify(reply));
    return true;
  };
  await el("pr-merge-confirm").evaluate(button => {
    if (!(button instanceof HTMLButtonElement)) throw new Error("Missing confirmation button");
    button.click();
    button.click();
  });
  await expect.poll(() => accepted).toBe(true);
  await expect(dialog).toHaveCount(0);
  expect(calls("panel.pr_merge")).toEqual([expect.objectContaining({
    bot: "friren", repo: "acme/bongdal-pocket", number: 108, method: "rebase", head_sha: "a".repeat(40),
    base_ref: "main", base_sha: "c".repeat(40), confirm: true,
  })]);
  deliver();
  await expect(el("pr-state")).toHaveText("Merged");
  await el("panel-close-head").tap();
  await expect(el("composer")).toHaveValue(/^기존 초안 EN keep me[\s\S]+CI failure log[\s\S]+AssertionError[\s\S]+PR review from @reviewer[\s\S]+double-check headRefOid/);
  expect(calls("chat.send")).toHaveLength(0);
  expect(calls("chat.steer")).toHaveLength(0);
});

for (const stage of ["before", "after"]) {
  test(`drop ${stage} mock merge reconciles with fresh state without replay`, async ({ page }) => {
    await page.setViewportSize({ width: 412, height: 915 });
    const { wire, el, calls } = await openPr(page);
    const reads = calls("panel.pr_view").length;
    let applied = 0;
    wire.send = (req, socket) => {
      if (stage !== "before" || req.op !== "panel.pr_merge") return false;
      void socket.close({ code: 1012 });
      return true;
    };
    wire.receive = (op, reply, socket) => {
      if (op !== "panel.pr_merge") return false;
      if (reply.ok) applied++;
      void socket.close({ code: 1012 });
      return true;
    };
    await el("pr-merge-open").tap();
    await el("pr-merge-confirm").tap();
    await expect.poll(() => calls("panel.pr_view").length).toBeGreaterThan(reads);
    await expect(el("pr-state")).toHaveText(stage === "after" ? "Merged" : "Open");
    await expect(el("pr-merge-confirm-dialog")).toHaveCount(0);
    await expect(el("panel-pr")).not.toContainText("[object Object]");
    if (stage === "before") await expect(el("panel-pr")).toContainText(/unknown|unconfirmed/i);
    else await expect(el("panel-pr")).not.toContainText(/unknown|unconfirmed/i);
    expect(applied).toBe(stage === "after" ? 1 : 0);
    expect(calls("panel.pr_merge")).toHaveLength(1);
    await el("panel-close-head").tap();
    await expect(el("composer")).toHaveValue("기존 초안 EN keep me");
  });
}

test("a stale head rejection closes the confirmation and requires a new read", async ({ page }) => {
  const { wire, el, calls } = await openPr(page);
  wire.send = (req, socket) => {
    if (req.op !== "panel.pr_merge") return false;
    socket.send(JSON.stringify({ id: req.id, ok: false, error: { code: "conflict", message: "Head changed" } }));
    return true;
  };
  await el("pr-merge-open").tap();
  await el("pr-merge-confirm").tap();
  await expect(el("pr-merge-confirm-dialog")).toHaveCount(0);
  await expect(el("panel-pr")).toContainText(/changed/i);
  await expect(el("pr-merge-open")).toBeDisabled();
  await el("pr-refresh").tap();
  await expect(el("pr-merge-open")).toBeEnabled();
  expect(calls("panel.pr_merge")).toHaveLength(1);
});

test("an accepted request may still be queued across panel navigation", async ({ page }) => {
  const { wire, el, calls } = await openPr(page);
  let accept = () => {};
  wire.send = (req, socket) => {
    if (req.op !== "panel.pr_merge") return false;
    accept = () => socket.send(JSON.stringify({ id: req.id, ok: true, result: { ...req, merged: false, output: "Queued" } }));
    return true;
  };
  await el("pr-merge-open").tap();
  await el("pr-merge-confirm").tap();
  await expect(el("pr-outcome")).toContainText("Sending");
  await el("panel-tab-files").tap();
  await el("panel-tab-pr").tap();
  await expect(el("pr-outcome")).toContainText("Sending");
  await expect(el("pr-refresh")).toBeDisabled();
  await expect(el("pr-merge-open")).toHaveCount(0);
  accept();
  await expect(el("pr-outcome")).toContainText("queued");
  await expect(el("pr-state")).toHaveText("Open");
  await expect(el("pr-merge-open")).toBeDisabled();
  await el("panel-tab-files").tap();
  await el("panel-tab-pr").tap();
  await expect(el("pr-outcome")).toContainText("queued");
  await el("pr-refresh").tap();
  await expect(el("pr-merge-open")).toBeDisabled();
  await el("pr-outcome").getByRole("button", { name: /I checked GitHub/ }).tap();
  await expect(el("pr-merge-open")).toBeEnabled();
  expect(calls("panel.pr_merge")).toHaveLength(1);
});

test("pressing confirm cannot carry over a refresh or a change of destination", async ({ page, browserName }) => {
  const { wire, el, calls } = await openPr(page);
  await el("pr-merge-open").tap();
  await expect(el("pr-merge-confirm-dialog")).toContainText("acme/bongdal-pocket");
  const button = el("pr-merge-confirm");
  await button.scrollIntoViewIfNeeded();
  const bounds = await button.boundingBox();
  if (!bounds) throw new Error("Missing confirmation");
  const cdp = browserName === "chromium" ? await page.context().newCDPSession(page) : null;
  const x = bounds.x + bounds.width / 2;
  const y = bounds.y + bounds.height / 2;
  if (cdp) {
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
  } else {
    await page.mouse.move(x, y);
    await page.mouse.down();
  }
  wire.receive = (op, reply) => {
    if (op === "panel.pr_view" && reply.result.pr) {
      Object.assign(reply.result.pr, { repo: "other/demo", url: "https://github.com/other/demo/pull/108" });
    }
    return false;
  };
  await el("pr-refresh").evaluate(button => {
    if (!(button instanceof HTMLButtonElement)) throw new Error("Missing refresh button");
    button.click();
  });
  await expect(el("pr-summary")).toContainText("other/demo");
  if (cdp) await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  else await page.mouse.up();
  await expect(el("pr-merge-confirm-dialog")).toHaveCount(0);
  await expect(el("pr-merge-open")).toBeDisabled();
  expect(calls("panel.pr_merge")).toHaveLength(0);
});

test("confirmation expires when hidden or when a desktop viewport replaces the panel", async ({ page }) => {
  const { el, calls } = await openPr(page);
  await el("pr-merge-open").tap();
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect(el("pr-merge-confirm-dialog")).toHaveCount(0);
  await page.setViewportSize({ width: 699, height: 844 });
  await el("pr-merge-open").tap();
  await page.setViewportSize({ width: 700, height: 844 });
  await expect(el("panel-tab-pr")).toHaveCount(0);
  await expect(el("pr-merge-confirm-dialog")).toHaveCount(0);
  await page.setViewportSize({ width: 699, height: 844 });
  await expect(el("panel-tab-pr")).toBeVisible();
  await expect(el("pr-merge-confirm-dialog")).toHaveCount(0);
  expect(calls("panel.pr_merge")).toHaveLength(0);
});

test("incomplete or malformed data cannot authorize a merge, including older bridge replies", async ({ page }) => {
  const { wire, el, calls } = await openPr(page);
  for (const [op, patch] of [
    ["panel.pr_threads", { target: undefined }],
    ["panel.pr_threads", { threads: [null] }],
    ["panel.pr_threads", { status: "error" }],
    ["panel.pr_view", { repo: undefined, baseRefOid: undefined }],
    ["panel.pr_view", { statusCheckRollup: [null] }],
    ["panel.pr_view", { url: "https://example.com/acme/bongdal-pocket/pull/108" }],
  ] as const) {
    wire.receive = (name, reply) => {
      if (name === op) Object.assign(reply.result.pr ?? reply.result, patch);
      return false;
    };
    await el("pr-refresh").tap();
    if (op === "panel.pr_threads") {
      await expect(el("pr-threads")).toContainText(/unavailable/i);
      await expect(el("pr-merge-open")).toBeDisabled();
    } else {
      await expect(el("pr-empty")).toContainText(/could not verify/i);
      await expect(el("pr-merge-open")).toHaveCount(0);
    }
    wire.receive = undefined;
    await el("pr-refresh").tap();
    await expect(el("pr-merge-open")).toBeEnabled();
  }
  const reads = calls("panel.pr_view").length;
  wire.send = (req, socket) => {
    if (req.op !== "panel.pr_check_log") return false;
    void socket.close({ code: 1012 });
    return true;
  };
  wire.receive = (op, reply) => {
    if (op === "panel.pr_view" && reply.result.pr) Object.assign(reply.result.pr, { repo: undefined });
    return false;
  };
  await el("pr-merge-open").tap();
  await el("pr-check-log-btn").tap();
  await expect.poll(() => calls("panel.pr_view").length).toBeGreaterThan(reads);
  await expect(el("pr-empty")).toContainText(/could not verify/i);
  await expect(el("pr-merge-confirm-dialog")).toHaveCount(0);
  await expect(el("pr-merge-open")).toHaveCount(0);
  expect(calls("panel.pr_merge")).toHaveLength(0);
});

test("a short screen shows the draft result and a refused merge beside a recovery action", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  const { wire, el } = await openPr(page);
  await el("pr-check-log-btn").tap();
  await el("pr-add-log-draft").tap();
  await expect(el("pr-notice")).toBeInViewport({ ratio: 1 });
  await el("pr-add-thread-draft").tap();
  await expect(el("pr-notice")).toHaveText("Added review thread to draft.");
  await expect(el("pr-notice")).toBeInViewport({ ratio: 1 });
  wire.send = (req, socket) => {
    if (req.op !== "panel.pr_merge") return false;
    socket.send(JSON.stringify({ id: req.id, ok: false, error: { code: "forbidden", message: "Denied" } }));
    return true;
  };
  await el("pr-merge-open").tap();
  await el("pr-merge-confirm").tap();
  await expect(el("pr-outcome")).toContainText("Check access");
  await expect(el("pr-outcome")).toBeInViewport({ ratio: 1 });
  await expect(el("pr-refresh")).toBeInViewport({ ratio: 1 });
});

test("an unknown result still links to the original PR after the current branch changes", async ({ page }) => {
  const { wire, el, calls } = await openPr(page);
  wire.send = (req, socket) => {
    if (req.op !== "panel.pr_merge") return false;
    socket.send(JSON.stringify({ id: req.id, ok: false, error: { code: "merge_unknown", message: "No reply" } }));
    return true;
  };
  wire.receive = (op, reply) => {
    if (op === "panel.pr_view" && reply.result.pr) {
      Object.assign(reply.result.pr, { repo: "other/demo", url: "https://github.com/other/demo/pull/108" });
    }
    return false;
  };
  await el("pr-merge-open").tap();
  await el("pr-merge-confirm").tap();
  await expect(el("pr-summary")).toContainText("other/demo");
  await expect(el("pr-outcome")).toContainText("acme/bongdal-pocket #108");
  await page.evaluate(() => {
    window.open = url => { document.body.dataset.link = String(url); return null; };
  });
  await el("pr-outcome").getByRole("button", { name: "Open on GitHub" }).tap();
  await expect(page.locator("body")).toHaveAttribute("data-link", "https://github.com/acme/bongdal-pocket/pull/108");
  expect(calls("panel.pr_merge")).toHaveLength(1);
});

test("quoting into a full draft preserves every character without sending", async ({ page }) => {
  const { el, calls } = await openPr(page);
  await el("panel-close-head").tap();
  const draft = "한글".repeat(10_000);
  await el("composer").fill(draft);
  await el("panel-button").tap();
  await el("panel-tab-pr").tap();
  await el("pr-add-thread-draft").tap();
  await expect(el("pr-notice")).toContainText("Could not add");
  await el("panel-close-head").tap();
  await expect(el("composer")).toHaveValue(draft);
  expect(calls("chat.send")).toHaveLength(0);
});
