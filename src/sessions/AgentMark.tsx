// Session rows share project-drawn model and tool symbols. ACP rows select a bundled file by name.
import { assetUrl } from "../harness/assets";
import { AgentIcon, fileMark, ModelIcon } from "../ui";
import { acpRow, agentDef, hermesOnly, isBuiltin, type AgentId } from "./agents";
import { useSessions } from "./sessions";

const IMG: Partial<Record<AgentId, string>> = { omp: assetUrl("omp.svg") };
const hermesMark = assetUrl("hermes-agent.png");
const omhMark = assetUrl("omh.png");

// Compact monochrome versions of the bundled two-tone symbols.
const silhouettes = {
  pi: "M2 14A10 10 0 0 1 22 14ZM1 16H23L20 19H4ZM7 21H17L15 23H9Z",
  dsh: "M2 3L11 1L10 17Q7 24 4 17ZM14 7L22 4L20 21H16Z",
};

export function AgentMark({ agent, size = 16 }: { agent: AgentId; size?: number }) {
  const box = { width: size, height: size };
  const hermes = hermesOnly(useSessions().agents);
  if (agent === "claude") return <ModelIcon model="claude" size={size} className="ag-mark" />;
  if (agent === "codex") return <ModelIcon model="codex" size={size} className="ag-mark ag-codex" />;
  if (agent === "grok") return <ModelIcon model="grok" size={size} className="ag-mark" />;
  if (agent === "opencode") return <AgentIcon id="opencode" size={size} className="ag-mark" />;
  if (agent === "omo") return <AgentIcon id="omo" file="omo.svg" size={size} className="ag-mark" />;
  const row = acpRow(agent);
  if (row) {
    const m = fileMark(row.mark, row.label);
    if (m.kind === "img") return <img src={m.src} alt="" className="ag-mark ag-img" style={box} data-mark={agent} />;
    return <AgentIcon id={row.label} file={row.mark} size={size} className="ag-mark" />;
  }
  // an agent the shell has not described (yet), or one omher no longer offers: a letter, never another agent's mark
  if (!isBuiltin(agent)) return <AgentIcon id={agentDef(agent).label} file="-" size={size} className="ag-mark" />;
  if (agent === "pi" || agent === "dsh")
    return (
      <svg viewBox="0 0 24 24" className="ag-mark ag-pi" style={box} data-mark={agent} aria-hidden="true">
        <path fill="currentColor" d={silhouettes[agent]} />
      </svg>
    );
  const img = IMG[agent];
  if (img) return <img src={img} alt="" className="ag-mark ag-img" style={box} data-mark={agent} />;
  if (hermes) return <img src={hermesMark} alt="" className="ag-mark ag-img ag-hermes" style={box} data-mark="hermes" />;
  return <img src={omhMark} alt="" className="ag-mark ag-img" style={box} data-mark="omh" />;
}
