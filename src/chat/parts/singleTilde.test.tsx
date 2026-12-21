import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { Markdown } from "./Markdown";
import { MentionContext, type Mentions } from "./Mention";

const html = (md: string) => renderToStaticMarkup(<Markdown text={md} />);

const mentionCtx: Mentions = {
  resolve: (name) => (name === "kami" ? "kami" : null),
  nameOf: (bot) => bot,
  current: null,
  open: () => {},
};

describe("single-tilde numeric ranges vs double-tilde strikethrough", () => {
  it("preserves single-tilde ranges in Korean sentences without wrapping text in <del>", () => {
    const sample = "최종 심부 온도가 54~56°C면 미디엄 레어입니다. 2~3분만 쉬었다가 썰어 드세요.";
    const plain = html(sample);
    expect(plain).not.toContain("<del>");
    expect(plain).toContain("54~56°C");
    expect(plain).toContain("2~3분");

    const withMentions = renderToStaticMarkup(
      <MentionContext.Provider value={mentionCtx}>
        <Markdown text={sample} />
      </MentionContext.Provider>,
    );
    expect(withMentions).not.toContain("<del>");
    expect(withMentions).toContain("54~56°C");
    expect(withMentions).toContain("2~3분");
  });

  it("still renders standard double-tilde ~~strikethrough~~ as <del>", () => {
    const out = html("~~옛 방식~~ 대신 새 방식을 씁니다.");
    expect(out).toContain("<del>옛 방식</del>");
  });
});
