// The pull request a plan node opened: "#2746" with GitHub's state mark on the node's status line and in its
// detail. The bridge finds the number (`runs.get`) and asks GitHub for the state later (`runs.prs`); this file only
// formats, merges and opens. A PR's page opens in the browser only from a click on its number.
import type { AgentRun, NodePr, PrState } from "../lib/runs";
import { openExternal } from "../lib/openExternal";
import { t } from "../i18n";

/** A pull request's page and nothing else on GitHub (the desktop shell checks the same before it opens one). */
export const PR_URL = /^https:\/\/github\.com\/([A-Za-z0-9][A-Za-z0-9-]{0,38}\/(?!\.{1,2}\/)[A-Za-z0-9_.-]{1,100})\/pull\/([1-9]\d{0,6})$/;

/** "#2746". */
export const prLabel = (pr: Pick<NodePr, "number">) => `#${pr.number}`;
/** The state as known so far; none yet is `unknown`. */
export const prState = (pr: Pick<NodePr, "state">): PrState => pr.state ?? "unknown";
/** "Merged", "Open", "Closed", "Draft"; "" for a state not known. */
export const prWord = (state: PrState) => (state === "unknown" ? "" : t(`pr.${state}`));
/** "#2746 · Merged", or "#2746" while the state is not known. */
export const prText = (pr: NodePr) => [prLabel(pr), prWord(prState(pr))].filter(Boolean).join(" · ");

/** The PR's page when it is a GitHub pull request link for this number; null otherwise (then the number is text). */
export function prLink(pr: NodePr): string | null {
  const m = pr.url ? PR_URL.exec(pr.url) : null;
  if (!m || Number(m[2]) !== pr.number) return null;
  return !pr.repo || pr.repo.toLowerCase() === m[1].toLowerCase() ? m[0] : null;
}

function repository(pr: NodePr) {
  return (pr.repo || pr.url?.match(PR_URL)?.[1])?.toLowerCase();
}

function samePr(a?: NodePr, b?: NodePr): boolean {
  if (!a || !b || a.number !== b.number || (a.url && !prLink(a)) || (b.url && !prLink(b))) return false;
  const left = repository(a);
  const right = repository(b);
  return !left || !right || left === right;
}

/** The run with each node's PR state from `runs.prs` laid over the number `runs.get` gave (same PR only). */
export function withPrs<R extends Pick<AgentRun, "nodes">>(run: R, prs: Record<string, NodePr> | null | undefined): R {
  if (!prs) return run;
  let changed = false;
  const nodes = run.nodes.map((n) => {
    if (!samePr(n.pr, prs[n.id])) return n;
    changed = true;
    return { ...n, pr: { ...n.pr, ...prs[n.id] } };
  });
  return changed ? { ...run, nodes } : run;
}

/** Opens the PR's page in the browser (the desktop shell's opener; a new tab in a plain browser). */
export function openPr(pr: NodePr) {
  const url = prLink(pr);
  if (url) void openExternal(url);
}
