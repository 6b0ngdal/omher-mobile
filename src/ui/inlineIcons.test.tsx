import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { BrandIcon } from "./brandIcons";
import { ModelIcon } from "./ModelIcon";
import { MARKED, SourceIcon } from "./SourceIcon";

it("draws decorative symbols in the surrounding text colour", () => {
  const icons = [
    ...MARKED.map((source) => <SourceIcon source={source} />),
    <BrandIcon service="googledocs" />,
    <BrandIcon service="github" />,
    <ModelIcon model="claude" />,
    <ModelIcon provider="ollama" />,
  ];
  for (const icon of icons) {
    const svg = renderToStaticMarkup(icon);
    expect(svg).toContain('aria-hidden="true"');
    expect(svg).toContain('viewBox="0 0 24 24"');
    expect(svg).toContain('currentColor');
    expect(svg).not.toMatch(/(?:fill|stroke)="(?!currentColor|none)/);
  }
});

it("preserves source hooks on shared chat links and brand hooks on other links", () => {
  for (const source of ["slack", "discord"]) {
    expect(renderToStaticMarkup(<BrandIcon service={source} size={18} />)).toBe(
      renderToStaticMarkup(<SourceIcon source={source} size={18} />),
    );
  }
  const link = renderToStaticMarkup(<BrandIcon service="unknown" size={18} style={{ opacity: 0.5 }} />);
  expect(link).toContain('data-brand="unknown"');
  expect(link).toContain('width="18" height="18"');
  expect(link).toContain('style="opacity:0.5"');
  expect(renderToStaticMarkup(<SourceIcon source="unknown" />)).toContain('<circle');
});
