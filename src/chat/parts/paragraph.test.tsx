import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Markdown } from "./Markdown";

const html = (text: string) => renderToStaticMarkup(<Markdown text={text} />);

describe("literal paragraphs in chat history", () => {
  it("keeps soft breaks and repeated spaces in multilingual prose", () => {
    const text = "결과:  12.5\n確認 완료!";
    expect(html(text)).toBe(`<p>${text}</p>`);
  });
  it("keeps block boundaries, indentation and explicit line breaks significant", () => {
    expect(html("a\n\nb")).toBe("<p>a</p>\n<p>b</p>");
    expect(html("a  \nb")).toContain("<br");
    expect(html("    answer")).toContain("<pre>");
    expect(html("12. answer")).toContain('<ol start="12">');
    expect(html("a\n1. b")).toContain("<li>b</li>");
    expect(html("  ")).toBe("");
  });
  it("still recognizes bare GFM addresses", () => {
    expect(html("See www.example.com")).not.toBe("<p>See www.example.com</p>");
  });
});
