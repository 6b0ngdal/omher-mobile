// The same synthetic text passes through the issue, comment and outgoing prompt independently.
import { test, expect, type Page } from "@playwright/test";
import { mock } from "./mock-call";

const repo = "rlaope/oh-my-hermes";
const cwd = "/home/you/code/oh-my-hermes";

async function setup(page: Page, body: string) {
  await mock("mock.reset");
  await mock("mock.threads", { bot: "kami", threads: [{ title: "Verify8", ago: 60, cwd }] });
  await page.addInitScript(({ repo, cwd, body }) => {
    localStorage.setItem("omher.theme", "dark");
    localStorage.removeItem("omher.tasks");
    const row = {
      number: 1, title: "Independent neighbour", state: "open", url: `https://github.com/${repo}/issues/1`,
      labels: [], author: "tester", created: 1700000000, updated: 1700000000, checks: null,
    };
    (window as any).__omherTasks = {
      status: { github: { installed: true, signed_in: true } },
      items: { [`github:${repo}:issues`]: [row] },
      details: { [`github:${repo}:issues:1`]: { body, comments: [{ author: "tester", body, created: 1700000000 }], checks: [] } },
      remotes: { [cwd]: { source: "github", repo } },
    };
  }, { repo, cwd, body });
  await page.goto("/");
  await page.getByTestId("bot-kami").click();
  await page.locator('[role="treeitem"][aria-level="2"]', { hasText: "Verify8" }).click();
  await page.getByTestId("tasks-bar-github").click();
  await page.getByTestId("tasks-row-1").click();
}

const cases = [
  ["crlf", "before ghp_AB12\r\nZ9Z9Z9Z9Z9Z9Z9Z9Z9Z9Z9Z9Z9Z9Z9Z9 after", "before •••• after"],
  ["two-splits", "before ghp_AB12\nZ9Z9Z9Z9Z9Z9Z9Z9\nQ8Q8Q8Q8Q8Q8Q8Q8 after", "before •••• after"],
  ["end-body", "before ghp_AB12\nZ9Z9Z9Z9Z9Z9Z9Z9Z9Z9Z9Z9Z9Z9Z9Z9", "before ••••"],
  ["prose", "ghp_ is a prefix\nNext line", "ghp_ is a prefix\nNext line"],
  ["lowercase-split", "before ghp_abcd\nxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx after", "before •••• after"],
];

type Call = { op: string; params: { text: string } };
const sends = async () => (await mock<{ calls: Call[] }>("mock.calls")).calls.filter((c) => c.op === "chat.send");

for (const [label, body, want] of cases) {
  test(`v9 ${label} drawer/comments/thread`, async ({ page }) => {
    await setup(page, body);
    if (process.env.OMHER_SHOTS && label === "lowercase-split") {
      await page.screenshot({ path: process.env.OMHER_SHOTS + "/verify9-lowercase-split.png" });
    }
    const issue = page.getByTestId("tasks-drawer-body");
    const comment = page.getByTestId("tasks-drawer-comments").locator(".tk-cmt .tk-md");
    await expect(issue).toHaveText(want);
    await expect(comment).toHaveText(want);
    const markup = [await issue.innerHTML(), await comment.innerHTML()];
    await page.getByTestId("tasks-start").click();
    await expect.poll(sends).toHaveLength(1);
    const sent = (await sends())[0].params.text;
    expect(sent).toContain(want);
    if (label !== "prose") {
      for (const value of [...markup, sent]) {
        expect(value.replace(/\s/g, "")).not.toMatch(/ghp_|AB12|abcd|Z9Z9|Q8Q8|xxxx/i);
      }
    }
  });
}
