import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { ProviderMark } from "../settings/providers/ProviderMark";
import { SourceMark } from "../tasks/marks";
import { AgentMark } from "../sessions/AgentMark";
import { BrandIcon } from "./brandIcons";

vi.mock("../sessions/sessions", () => ({ useSessions: () => ({ agents: [] }) }));

it("renders distinct monochrome provider badges and retains the monogram fallback", () => {
  const ids = ["nous", "anthropic", "minimax", "nvidia", "tencent", "stepfun", "xiaomi", "upstage", "sakana"];
  const paths = ids.map((id) => {
    const svg = renderToStaticMarkup(<ProviderMark names={[id]} />);
    expect(svg).toContain(`data-mark="${id}"`);
    expect(svg).toContain('stroke="currentColor"');
    return svg.match(/<path d="([^"]+)"/)?.[1];
  });
  expect(paths).not.toContain(undefined);
  expect(new Set(paths).size).toBe(ids.length);
  expect(renderToStaticMarkup(<ProviderMark names={["unknown"]} />)).toContain(">U</span>");
});

it("shares task glyphs with links without losing task selectors", () => {
  for (const source of ["github", "gitlab", "linear"] as const) {
    const svg = renderToStaticMarkup(<SourceMark source={source} />);
    expect(svg).toContain(`class="tk-mark" data-source="${source}" width="13"`);
    expect(svg).toContain('stroke="currentColor"');
    expect(svg.split("<path")[1]).toBe(renderToStaticMarkup(<BrandIcon service={source} />).split("<path")[1]);
  }
});

it("uses full-size monochrome session symbols for pi and dsh", () => {
  for (const agent of ["pi", "dsh"] as const) {
    const svg = renderToStaticMarkup(<AgentMark agent={agent} />);
    expect(svg).toContain(`data-mark="${agent}"`);
    expect(svg).toContain('viewBox="0 0 24 24"');
    expect(svg).toContain('fill="currentColor"');
  }
});
