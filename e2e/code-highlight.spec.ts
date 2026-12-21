// Syntax colours in a chat's code blocks (src/chat/parts/highlight.tsx), against the mock bridge: nothing of the
// highlighter loads before a code block of a known language is shown; then the block's words carry the theme's own
// colours in both themes, an alias (`py`, `sh`) reads as its language, an unknown language stays plain, and the copy
// control still copies the code as it was written. On a phone, a diff fence keeps each - or + on its code's line.
import { expect, test, type Page } from "@playwright/test";

const MOCK = Number(process.env.OMHER_MOCK_PORT || 5308);

async function mock(op: string, params: Record<string, unknown> = {}): Promise<void> {
  const ws = new WebSocket(`ws://127.0.0.1:${MOCK}/?token=e2e`);
  await new Promise<void>((res, rej) => {
    ws.onopen = () => res();
    ws.onerror = () => rej(new Error("mock websocket error"));
  });
  await new Promise<void>((res) => {
    ws.onmessage = (m) => {
      if (JSON.parse(String(m.data)).id === "hl1") res();
    };
    ws.send(JSON.stringify({ id: "hl1", op, ...params }));
  });
  ws.close();
}

test.beforeEach(async () => {
  await mock("mock.reset");
});

const TS = "export async function load(n: number): Promise<string> {\n  // one try\n  return `got ${n}`;\n}";
const TEXT = [
  "Here:",
  "",
  "```ts",
  TS,
  "```",
  "",
  "```py",
  "def main():\n    return 'ok'",
  "```",
  "",
  "```sh",
  'echo "hi" && exit 1',
  "```",
  "",
  "```kotlin",
  "fun main() = println(1)",
  "```",
].join("\n");

const token = (page: Page, name: string) =>
  page.evaluate((n) => {
    const s = document.createElement("span");
    s.style.color = `var(${n})`;
    document.body.appendChild(s);
    const c = getComputedStyle(s).color;
    s.remove();
    return c;
  }, name);

for (const theme of ["dark", "light"] as const)
  test(`a code block is coloured by its language once shown, from the theme (${theme})`, async ({ page, context }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    const loaded: string[] = [];
    page.on("request", (r) => {
      if (/refractor/.test(r.url())) loaded.push(r.url());
    });
    await page.addInitScript((t) => localStorage.setItem("omher.theme", t), theme);
    await page.goto("/");
    await expect(page.getByTestId("bot-kami")).toHaveAttribute("aria-current", "true");
    await expect(page.getByTestId("bubble-user").first()).toBeVisible();
    // the chat painted with no code block: nothing of the highlighter was asked for
    expect(loaded).toEqual([]);

    await mock("mock.emit", { events: [{ event: "message", bot: "kami", id: "hl-spec", text: TEXT }] });
    const bubble = page.getByTestId("bubble-bot").last();
    const ts = bubble.locator('code[data-hl="typescript"]');
    await expect(ts.locator(".token.keyword").first()).toHaveText("export");
    expect(loaded.length).toBeGreaterThan(0);
    expect(await ts.locator(".token.keyword").first().evaluate((el) => getComputedStyle(el).color)).toBe(await token(page, "--ansi-5"));
    expect(await ts.locator(".token.comment").evaluate((el) => getComputedStyle(el).color)).toBe(await token(page, "--ansi-8"));
    expect(await ts.locator(".token.template-string .token.string").first().evaluate((el) => getComputedStyle(el).color)).toBe(
      await token(page, "--ansi-2"),
    );
    // the text is the code as written, every character once
    expect(await ts.textContent()).toBe(`${TS}\n`);

    await expect(bubble.locator('code[data-hl="python"] .token.keyword').first()).toHaveText("def");
    await expect(bubble.locator('code[data-hl="bash"] .token.string').first()).toHaveText('"hi"');
    // an unknown language is plain text
    const kt = bubble.locator("code.language-kotlin");
    await expect(kt).toHaveText("fun main() = println(1)\n");
    await expect(kt).not.toHaveAttribute("data-hl");
    await expect(kt.locator("span")).toHaveCount(0);

    // copy still copies the code alone
    const pre = bubble.locator(".md-pre").first();
    await pre.hover();
    await pre.getByTestId("copy-code").click();
    expect((await page.evaluate(() => navigator.clipboard.readText())).replace(/\r\n/g, "\n")).toBe(TS);
  });

// Refractor draws each diff line as a `.token.prefix` (the -, + or space) beside a `.token.line` (the code). The chat
// timeline's own `.line` rows must not lay that span out as a row of its own: on a phone the prefix shares its code's
// line box, and the fence draws one line box per source line.
const DIFF = ["-  timeout: 60,", "+  timeout: 75,", "   retries: 1,"];
test.describe("on a phone", () => {
  test.use({ viewport: { width: 412, height: 915 }, isMobile: true, hasTouch: true });

  test("a diff fence keeps each - and + on its code's line once highlighted", async ({ page }) => {
    await page.goto("/");
    await page.getByTestId("menu").click();
    await page.getByTestId("bot-kami").click();
    await expect(page.getByTestId("bubble-user").first()).toBeVisible();

    await mock("mock.emit", { events: [{ event: "message", bot: "kami", id: "hl-diff", text: ["```diff", ...DIFF, "```"].join("\n") }] });
    const fence = page.getByTestId("bubble-bot").last().locator('code[data-hl="diff"]');
    await expect(fence.locator(".token.prefix")).toHaveCount(DIFF.length);
    const got = await fence.evaluate((code) => {
      const lines = [...code.querySelectorAll(".token.line")];
      const range = document.createRange();
      range.selectNodeContents(code);
      // line boxes: the tops of every drawn fragment, a new box wherever a top is more than 2px below the last
      const tops = [...range.getClientRects()].filter((r) => r.width > 0).map((r) => r.top).sort((a, b) => a - b);
      const boxes = tops.filter((t, i) => i === 0 || t - tops[i - 1] > 2).length;
      return {
        display: lines.map((l) => getComputedStyle(l).display),
        prefixOnItsLine: lines.map((l) => Math.abs(l.previousElementSibling!.getBoundingClientRect().top - l.getClientRects()[0].top) <= 1),
        boxes,
      };
    });
    expect(got).toEqual({ display: DIFF.map(() => "inline"), prefixOnItsLine: DIFF.map(() => true), boxes: DIFF.length });
    expect((await fence.textContent())?.replace(/\n$/, "")).toBe(DIFF.join("\n"));
  });
});
