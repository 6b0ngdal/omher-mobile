import { expect, test, type Page } from "@playwright/test";
import { go, mockOp, setup } from "./narrow-check";

const bot = "mac-mini:mini";
const attach = (host: string) => mockOp("peers.attach", {
  peer: "mac-mini", label: "Mac mini", host, url: `ws://127.0.0.1:5999/?token=${"0".repeat(32)}`,
});

async function openPanel(page: Page) {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(bot => localStorage.setItem("omher.roster", JSON.stringify(["kami", bot])), bot);
  await setup(page, () => attach("first.example"));
  await go(page, "bot-" + bot);
  await expect(page.getByTestId("head-ssh")).toHaveAttribute("title", /first\.example/);
  await page.getByTestId("panel-button").click();
}

async function openDiff(page: Page) {
  await openPanel(page);
  await page.getByTestId("panel-tab-diff").click();
  await expect(page.getByTestId("panel-diff-patch")).toContainText("count = 5");
}

test("identical patches on a replacement SSH host have their own comments and Viewed flags", async ({ page }) => {
  await openDiff(page);
  const line = page.getByTestId("diff-line").filter({ hasText: "count = 5" });
  const viewed = page.getByTestId("diff-file-viewed").nth(1);
  await line.press("c");
  await page.getByTestId("diff-comment-input").fill("first host only");
  await page.getByTestId("diff-comment-save").click();
  await viewed.click();
  await expect(viewed).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByTestId("diff-comment")).toContainText("first host only");
  await line.press("c");
  const editor = page.getByTestId("diff-comment-input");
  await editor.fill("unfinished note");

  await attach("second.example");
  await expect(page.getByTestId("head-ssh")).toHaveAttribute("title", /second\.example/);
  await expect(line).toBeVisible();
  await expect(page.getByTestId("diff-comments-bar")).toHaveCount(0);
  await expect(viewed).toHaveAttribute("aria-pressed", "false");
  await expect(editor).toHaveCount(0);
  await line.press("c");
  await editor.fill("second host only");
  await page.getByTestId("diff-comment-save").click();

  await attach("first.example");
  await expect(page.getByTestId("head-ssh")).toHaveAttribute("title", /first\.example/);
  await expect(viewed).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByTestId("diff-comment")).toContainText("first host only");
  await expect(editor).toHaveValue("unfinished note");
  await editor.fill("revised unfinished note");
  await page.getByTestId("diff-view-toggle").click();
  await page.getByTestId("diff-view-toggle").click();
  await expect(editor).toHaveValue("revised unfinished note");
  await page.getByTestId("diff-comment-cancel").click();
  await page.getByTestId("diff-comments-send").click();
  await page.getByTestId("diff-send-bot").click();
  await page.getByTestId("panel-close-head").click();
  await expect(page.getByTestId("composer")).toHaveValue(/first host only/);
  await expect(page.getByTestId("composer")).not.toHaveValue(/second host only|unfinished note/);
  const { calls } = await mockOp<{ calls: { op: string }[] }>("mock.calls");
  expect(calls.filter(c => c.op === "chat.send")).toHaveLength(0);
});

test("replacing an SSH host reloads its worktrees and ignores a late patch from the old host", async ({ page }) => {
  let replacement = false;
  let release: (() => void) | undefined;
  const nextPaths: string[] = [];
  await page.routeWebSocket(/127\.0\.0\.1/, ws => {
    const server = ws.connectToServer();
    const requests = new Map<string, string>();
    ws.onMessage(raw => {
      const { id, op, path, bot: name } = JSON.parse(String(raw));
      if (name === bot && op === "panel.worktrees" && !replacement) requests.set(id, "old list");
      if (name === bot && op === "panel.diff_ext") {
        if (replacement) {
          requests.set(id, "new patch");
          if (path) nextPaths.push(path);
        } else if (path === "/home/demo/old") requests.set(id, "late patch");
      }
      server.send(raw);
    });
    server.onMessage(raw => {
      const msg = JSON.parse(String(raw));
      const request = requests.get(msg.id);
      requests.delete(msg.id);
      if (request === "old list") {
        msg.result.worktrees.push({ ...msg.result.worktrees[0], path: "/home/demo/old", branch: "old" });
        return ws.send(JSON.stringify(msg));
      }
      if (request === "late patch") {
        release = () => ws.send(String(raw).replaceAll("src/app.ts", "src/late.ts"));
        return;
      }
      ws.send(request === "new patch" ? String(raw).replaceAll("src/app.ts", "src/second.ts") : raw);
    });
  });
  await openDiff(page);
  const picker = page.getByTestId("panel-diff-pick");
  await picker.selectOption("/home/demo/old");
  await expect.poll(() => !!release).toBe(true);
  replacement = true;
  await attach("second.example");
  await expect(page.getByTestId("head-ssh")).toHaveAttribute("title", /second\.example/);
  await expect(picker.locator("option")).toHaveCount(1);
  const patch = page.getByTestId("panel-diff-patch");
  await expect(patch).toContainText("src/second.ts");
  release!();
  await page.getByTestId("diff-view-toggle").click();
  await expect(patch).toContainText("src/second.ts");
  await expect(patch).not.toContainText("src/late.ts");
  await page.getByTestId("panel-close-head").click();
  await page.getByTestId("turn-files-toggle").click();
  await expect(page.getByTestId("turn-files-list")).toContainText("src/second.ts");
  expect(nextPaths).toEqual(["/home/demo/build"]);

  await page.getByTestId("panel-button").click();
  await page.getByTestId("panel-tab-worktrees").click();
  await expect(page.getByTestId("panel-tree")).toHaveCount(1);
  replacement = false;
  await attach("first.example");
  await expect(page.getByTestId("panel-tree")).toHaveCount(2);
});

test("a late unsupported read cannot retry against the replacement SSH host", async ({ page }) => {
  let hold = false;
  let unsupported: (() => void) | undefined;
  const legacy: string[] = [];
  await page.routeWebSocket(/127\.0\.0\.1/, ws => {
    const server = ws.connectToServer();
    ws.onMessage(raw => {
      const { id, op, path, bot: name } = JSON.parse(String(raw));
      if (name === bot && op === "panel.diff") legacy.push(path);
      if (hold && name === bot && op === "panel.diff_ext" && path) {
        unsupported = () => ws.send(JSON.stringify({ id, ok: false, error: { code: "unknown_op", message: "Unsupported" } }));
        return;
      }
      server.send(raw);
    });
  });
  await openDiff(page);
  hold = true;
  await page.getByTestId("panel-diff").locator(".pn-ref").click();
  await expect.poll(() => !!unsupported).toBe(true);
  hold = false;
  await attach("second.example");
  await expect(page.getByTestId("head-ssh")).toHaveAttribute("title", /second\.example/);
  await expect(page.getByTestId("panel-diff-patch")).toContainText("count = 5");
  unsupported!();
  await page.getByTestId("diff-mode-staged").click();
  await expect(page.getByTestId("panel-diff-patch")).toContainText("count = 2");
  expect(legacy).toEqual([]);
});

test("Terminal and Schedule show only the current SSH host's read-only records", async ({ page }) => {
  let host = "first.example";
  await page.routeWebSocket(/127\.0\.0\.1/, ws => {
    const server = ws.connectToServer();
    ws.onMessage(raw => {
      const { id, op, bot: name } = JSON.parse(String(raw));
      if (name !== bot) return server.send(raw);
      if (op === "panel.terminal") {
        const run = {
          id: "1", session_id: "main", command: "hostname", output: host + "\n".repeat(7) + "last line",
          exit_code: 0, cwd: "/home/demo/build", source: "tui", ts: 1_800_000_000,
        };
        return ws.send(JSON.stringify({ id, ok: true, result: { runs: [run] } }));
      }
      if (op === "routines.list") {
        const routine = {
          id: "1", name: "Build on " + host, schedule: "Daily 09:00", enabled: true,
          last_run_at: null, next_run_at: null, last_status: null,
        };
        return ws.send(JSON.stringify({ id, ok: true, result: { routines: [routine] } }));
      }
      server.send(raw);
    });
  });
  await openPanel(page);
  await page.getByTestId("panel-tab-terminal").click();
  const run = page.getByTestId("panel-run");
  await expect(run).toContainText("first.example");
  await run.getByRole("button").click();
  await expect(run).toContainText("last line");
  host = "second.example";
  await attach(host);
  await expect(page.getByTestId("head-ssh")).toHaveAttribute("title", /second\.example/);
  await expect(run).toContainText("second.example");
  await expect(run).not.toContainText("last line");

  await page.getByTestId("panel-tab-schedule").click();
  const routine = page.getByTestId("panel-routine");
  await expect(routine).toContainText("Build on second.example");
  await expect(routine.getByRole("button")).toHaveCount(0);
  host = "first.example";
  await attach(host);
  await expect(page.getByTestId("head-ssh")).toHaveAttribute("title", /first\.example/);
  await expect(routine).toContainText("Build on first.example");
});
