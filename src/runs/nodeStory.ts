// A node's detail in people's words: the state as one sentence and who took it on. Pure but for `fillChat`, which
// only puts text in the message box; nothing here sends.
import type { AgentRun, CliAgent, RunNode } from "../lib/runs";
import { cliName, isRepaired, nodeModel } from "../lib/runs";
import { t } from "../i18n";
import { factsOf } from "./boxView";
import { modelName } from "./format";

function unitWord(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  if (s < 60) return t("unit.s", { n: s });
  if (s < 3600) return t("unit.m", { n: Math.floor(s / 60) });
  if (s < 86400) return t("unit.h", { n: Math.floor(s / 3600) });
  return t("unit.d", { n: Math.floor(s / 86400) });
}

/** One-line status summary opening a node's detail on narrow viewports. */
export function statusLine(n: RunNode, parents: RunNode[], nodes: RunNode[], nowS: number): string {
  if (n.superseded) return t("graph.superseded");
  const tries = n.attempts.length;
  switch (n.state) {
    case "done": {
      const when =
        n.ended === undefined
          ? t("rn.s.doneBare")
          : nowS - n.ended < 10
            ? t("rn.s.doneNow")
            : t("rn.s.done", { ago: t("rn.ago", { t: unitWord(nowS - n.ended) }) });
      return [when, tries > 1 ? t("rn.s.nth", { n: tries }) : t("rn.s.first")].join(" · ");
    }
    case "running":
      return n.started === undefined ? t("rn.s.runningNew") : t("rn.s.running", { t: unitWord(nowS - n.started) });
    case "failed":
      return [t("rn.s.failed"), ...(isRepaired(n, nodes) ? [t("rn.s.fixed")] : [])].join(" · ");
    case "blocked":
      return [t("rn.s.blocked"), ...(isRepaired(n, nodes) ? [t("rn.s.fixed")] : [])].join(" · ");
    case "parked":
      return t("rn.s.parked");
    case "cancelled":
      return t("rn.s.cancelled");
    default: {
      const unmet = parents.filter((p) => p.state !== "done").length;
      return unmet ? t("rn.s.waitN", { n: unmet }) : tries ? t("rn.s.waitRetry") : t("rn.s.waitTurn");
    }
  }
}

/** "Codex(GPT-6.1, high)" or "Opus 5.5(high)": who took the node on, or "" when nothing says. */
export function whoLine(n: RunNode, run: Pick<AgentRun, "kind"> & { agent?: CliAgent }, bot?: { model: string; provider: string }): string {
  const f = factsOf(n, run, bot);
  const m = nodeModel(n, run.agent ? undefined : bot);
  const model = m && m.source !== "executor" ? modelName(m.model.trim()) : "";
  const cliId = (run.agent ?? n.executor ?? "").trim();
  const cli = cliId ? cliName(cliId as CliAgent) || cliId : "";
  if (!model && !cli) return "";
  const effort = f.core === 2 ? f.parts[1] : "";
  const detail = [cli && model && model !== cli ? model : "", effort].filter(Boolean).join(", ");
  const who = `${cli || model}${detail ? `(${detail})` : ""}`;
  return t("rn.who", { who });
}

export interface ChatStore {
  ui: { panelMax: boolean };
  actions: { prefill(text: string): void; togglePanel(open?: boolean): void; setPanelMax(open: boolean): void };
}

/** Put `text` in the message box (never sends). Closes the panel on narrow viewports so the composer is visible. */
export function fillChat(store: ChatStore, text: string, closePanel: boolean): void {
  if (store.ui.panelMax) store.actions.setPanelMax(false);
  store.actions.prefill(text);
  if (closePanel) store.actions.togglePanel(false);
}
