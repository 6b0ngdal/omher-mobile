// One node's detail, shared by the panel and the full view.
// Desktop keeps the upstream layout unchanged; phones (narrow) read in natural story order with folded handoff/tech
// details, portal full-screen subagent session view, and panel auto-close on Retry prefill.
import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import type { AgentRun, CliAgent, RunNode } from "../lib/runs";
import { isCliRun, isRepaired, lengthOf } from "../lib/runs";
import { Markdown } from "../chat/parts/Markdown";
import { LinksBlock } from "../chat/parts/LinkChip";
import { linksIn } from "../chat/parts/linkKinds";
import { CloseIcon, IconButton, PrIcon } from "../ui";
import { getStore } from "../state/store";
import { t as tr } from "../i18n";
import { factsOf, titleOf } from "./boxView";
import { NARROW_QUERY, useNarrow } from "../app/narrow";
import { useBackLayer } from "../app/backLayers";
import { fillChat, statusLine, whoLine } from "./nodeStory";
import { modelName, runName, STATE_WORD } from "./format";
import { NodeMark } from "./RunGraph";
import { openPr, prLabel, prLink, prState, prText } from "./pr";
import { AgentChat } from "../harness/AgentChat";

const PREVIEW = 1200;

/** "#2746 · Merged" after GitHub's state mark; the number links to the PR's page when it is known. */
function DrawerPr({ pr }: { pr: NonNullable<RunNode["pr"]> }) {
  const url = prLink(pr);
  const state = prState(pr);
  const body = (
    <>
      <PrIcon state={state} />
      {prText(pr)}
    </>
  );
  return (
    <span className="rn-pr" data-testid="run-pr" data-state={state} data-number={pr.number}>
      {url ? (
        <a
          href={url}
          title={tr("pr.onGithub", { pr: prLabel(pr) })}
          onClick={(e) => {
            e.preventDefault();
            openPr(pr);
          }}
        >
          {body}
        </a>
      ) : (
        body
      )}
    </span>
  );
}

export function NodeDrawer({
  run,
  node,
  parents = [],
  bot,
  onRequest,
  text,
  nowS,
  onClose,
}: {
  run: Pick<AgentRun, "id" | "kind"> & { agent?: CliAgent; title?: string; nodes?: RunNode[] };
  node: RunNode;
  parents?: RunNode[];
  onRequest?: (text: string) => boolean;
  bot?: { model: string; provider: string; name?: string; display_name?: string };
  text?: string;
  nowS: number;
  onClose: () => void;
}) {
  const runId = run.id;
  const [all, setAll] = useState(false);
  const [chatFull, setChatFull] = useState(false);
  const [requested, setRequested] = useState<boolean | null>(null);
  useEffect(() => {
    setAll(false);
    setChatFull(false);
    setRequested(null);
  }, [node.id, runId]);
  const sessionOf = bot?.name && !isCliRun(runId) && node.attempts.length > 0 ? bot.name : null;
  const narrow = useNarrow();
  const narrowFull = chatFull && narrow;
  useBackLayer(narrowFull && !!sessionOf, () => setChatFull(false));
  const last = node.attempts[node.attempts.length - 1];
  const took = node.started === undefined ? "" : lengthOf(node.started, node.ended, nowS);
  const ran = factsOf(node, run, bot);
  const long = (text?.length ?? 0) > PREVIEW;
  const bad = node.state === "failed" || node.state === "blocked";
  const links = useMemo(() => linksIn([text ?? "", node.summary ?? ""].join("\n")), [text, node.summary]);
  const ask = () => {
    const s = getStore();
    const isNarrow = narrow || (typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia(NARROW_QUERY).matches);
    const text = tr("rn.retryMsg", { node: `\`${node.id}\``, run: `\`${runName(runId)}\`` });
    if (onRequest) {
      setRequested(onRequest(text));
      return;
    }
    const current = s.getState();
    if (!bot?.name || current.selectedBot !== bot.name || current.ui.view === "session") {
      setRequested(false);
      return;
    }
    fillChat({ ui: current.ui, actions: s.actions }, text, isNarrow);
  };

  const renderSession = () => {
    if (!sessionOf) return null;
    const sessionEl = (
      <section className={`rn-session${chatFull ? " full" : ""}`} data-testid="run-session" aria-label={tr("harness.session")}>
        {!chatFull && <h4 className="rn-sh">{tr("harness.session")}</h4>}
        <AgentChat
          bot={sessionOf}
          botName={bot?.display_name}
          target={{ run: runId, node: node.id }}
          title={node.label}
          facts={{ executor: node.executor, model: node.model ?? node.planned?.model, provider: node.provider ?? node.planned?.provider }}
          running={node.state === "running"}
          full={chatFull}
          onFull={() => setChatFull((v) => !v)}
        />
      </section>
    );
    return narrowFull && typeof document !== "undefined" ? createPortal(sessionEl, document.body) : sessionEl;
  };

  if (narrow) {
    const who = whoLine(node, run, bot);
    const catMeta = node.category && !/^unspecified(?:-|$)/i.test(node.category) ? node.category : "";
    const effortMeta = node.effort && node.effort.toLowerCase() !== "none" ? node.effort : "";
    const tokensMeta = node.tokens !== undefined ? tr("rn.meta.tokens", { n: node.tokens.toLocaleString() }) : "";
    const hasMeta = Boolean(who || node.pr || catMeta || effortMeta || tokensMeta);
    const tech: [string, string][] = [
      [tr("rn.t.id"), node.id],
      [tr("rn.t.lane"), node.lane ?? ""],
      [tr("rn.t.route"), node.route ?? ""],
      [tr("rn.t.routeWhy"), node.routeWhy ?? ""],
      [tr("rn.t.executor"), node.executor ?? ""],
      [tr("rn.t.role"), node.role ?? ""],
      [tr("rn.t.tokens"), node.tokens === undefined ? "" : node.tokens.toLocaleString()],
      [tr("rn.t.time"), took],
      [tr("rn.t.reason"), !bad ? (last?.reason ?? "") : ""],
    ];
    return (
      <div className={`rn-drawer${bad ? " bad" : ""}`} data-testid="run-drawer" data-node={node.id}>
        <div className="rn-dh">
          <b title={node.label}>{node.label}</b>
          <IconButton label={tr("rn.close")} onClick={onClose}>
            <CloseIcon />
          </IconButton>
        </div>
        <div className={`rn-st s-${bad && isRepaired(node, run.nodes ?? [node]) ? "repaired" : node.state}`} data-testid="run-status-line">
          <span data-testid="run-state-word">{statusLine(node, parents, run.nodes ?? [node], nowS)}</span>
        </div>
        {hasMeta && (
          <div className="rn-df">
            {who && (
              <span className="rn-ran" data-testid="run-facts">
                <NodeMark mark={ran.mark} />
                {who}
              </span>
            )}
            {catMeta && (
              <span className="rn-meta" data-testid="run-meta-category">
                {catMeta}
              </span>
            )}
            {effortMeta && (
              <span className="rn-meta" data-testid="run-meta-effort">
                {effortMeta}
              </span>
            )}
            {tokensMeta && (
              <span className="rn-meta" data-testid="run-meta-tokens">
                {tokensMeta}
              </span>
            )}
            {node.pr && <DrawerPr pr={node.pr} />}
          </div>
        )}
        {parents.length > 0 && (
          <div className="rn-df rn-after" data-testid="run-after">
            {tr("graph.after", { name: parents.map(titleOf).join(", ") })}
          </div>
        )}
        {bad && last?.reason && (
          <section className="rn-sec bad" data-testid="run-reason">
            <h4>{tr(node.state === "failed" ? "rn.h.failed" : "rn.h.blocked")}</h4>
            <p>{last.reason}</p>
          </section>
        )}
        {node.summary ? (
          <section className="rn-sec">
            <h4>{tr("rn.h.result")}</h4>
            <div className="rn-md md" data-testid="run-summary">
              <Markdown text={node.summary} />
            </div>
          </section>
        ) : node.state === "running" && node.activity ? (
          <section className="rn-sec" data-testid="run-activity">
            <h4>{tr("rn.h.live")}</h4>
            <div className="rn-live-line">{node.activity}</div>
          </section>
        ) : (
          node.attempts.length > 0 && !text && <div className="rn-none">{tr("rn.noResult")}</div>
        )}
        <LinksBlock urls={links} pr={node.pr} />
        {node.prompt && (
          <details className="rn-fold" data-testid="run-prompt-fold">
            <summary>{tr("rn.h.task")}</summary>
            <div className="rn-md md" data-testid="run-prompt">
              <Markdown text={node.prompt} />
            </div>
          </details>
        )}
        {text && (
          <details className="rn-fold" data-testid="run-handoff-fold">
            <summary>{tr("rn.h.handoff")}</summary>
            <div className="rn-none">{tr("rn.handoffFrom")}</div>
            <div className="rn-md md" data-testid="run-handoff">
              <Markdown text={all || !long ? text : text.slice(0, PREVIEW) + " …"} />
            </div>
            {long && (
              <button type="button" className="pn-more" onClick={() => setAll((v) => !v)} data-testid="run-handoff-more">
                {all ? tr("pn.less") : tr("pn.showAll")}
              </button>
            )}
          </details>
        )}
        <details className="rn-fold" data-testid="run-tech">
          <summary>{tr("rn.h.tech")}</summary>
          <dl className="rn-tech">
            {tech
              .filter(([, v]) => v)
              .map(([k, v]) => (
                <div key={k}>
                  <dt>{k}</dt>
                  <dd>{v}</dd>
                </div>
              ))}
            {node.attempts.length > 0 && (
              <div>
                <dt>{tr("rn.t.attempts")}</dt>
                <dd>
                  {node.attempts.map((a) => (
                    <span className="rn-att" key={a.n}>
                      #{a.n} {a.outcome}
                      {a.model ? ` · ${modelName(a.model)}` : ""}
                      {a.lane ? ` · ${a.lane}` : ""}
                      {a.reason ? ` · ${a.reason}` : ""}
                    </span>
                  ))}
                </dd>
              </div>
            )}
          </dl>
        </details>
        {renderSession()}
        {bad && !isCliRun(runId) && (
          <div className="rn-ask">
            <button type="button" className="rn-askb" onClick={ask} data-testid="run-ask">
              {tr("rn.ask")}
            </button>
            <span role="status">{requested === null ? tr("rn.askHint") : requested ? tr("graph.drafted") : tr("graph.draftFailed")}</span>
          </div>
        )}
      </div>
    );
  }

  const facts = [node.lane, took].filter(Boolean).join(" · ");
  return (
    <div className={`rn-drawer${bad ? " bad" : ""}`} data-testid="run-drawer" data-node={node.id}>
      <div className="rn-dh">
        <b title={node.label}>{node.label}</b>
        <IconButton label={tr("rn.close")} onClick={onClose}>
          <CloseIcon />
        </IconButton>
      </div>
      <div className="rn-df">
        <span className={`rn-word s-${node.state}`} data-testid="run-state-word">
          {tr(STATE_WORD[node.state])}
        </span>
        <span data-testid="run-attempt">{node.attempts.length ? tr("rn.attempt", { n: last.n, total: node.attempts.length }) : tr("rn.notStarted")}</span>
        {ran.text && (
          <span className="rn-ran" data-testid="run-facts">
            <NodeMark mark={ran.mark} />
            {ran.text}
          </span>
        )}
        {facts && <span>{facts}</span>}
        {node.pr && <DrawerPr pr={node.pr} />}
        {node.routeWhy && <span className="rn-routeline">{tr("rn.route", { why: node.routeWhy })}</span>}
      </div>
      {parents.length > 0 && (
        <div className="rn-df rn-after" data-testid="run-after">
          {tr("graph.after", { name: parents.map(titleOf).join(", ") })}
        </div>
      )}
      {last?.reason && (
        <div className={`rn-reason${bad ? " bad" : ""}`} data-testid="run-reason">
          {bad && <b>{tr("rn.why")}</b>}
          {last.reason}
        </div>
      )}
      {node.attempts.length > 1 && (
        <ol className="rn-atts">
          {node.attempts.slice(0, -1).map((a) => (
            <li key={a.n}>
              #{a.n} {a.outcome || tr("rn.open")}
              {a.model ? ` · ${modelName(a.model)}` : ""}
              {a.reason && <span> · {a.reason}</span>}
            </li>
          ))}
        </ol>
      )}
      <LinksBlock urls={links} pr={node.pr} />
      {node.summary && !text && <div className="rn-sum" data-testid="run-summary">{node.summary}</div>}
      {text ? (
        <>
          <div className="rn-md md" data-testid="run-handoff">
            <Markdown text={all || !long ? text : text.slice(0, PREVIEW) + " …"} />
          </div>
          {long && (
            <button type="button" className="pn-more" onClick={() => setAll((v) => !v)} data-testid="run-handoff-more">
              {all ? tr("pn.less") : tr("pn.showAll")}
            </button>
          )}
        </>
      ) : (
        !node.summary && <div className="rn-none">{tr("rn.noHandoff")}</div>
      )}
      {renderSession()}
      {bad && !isCliRun(runId) && (
        <div className="rn-ask">
          <button type="button" className="rn-askb" onClick={ask} data-testid="run-ask">
            {tr("rn.ask")}
          </button>
          <span role="status">{requested === null ? tr("rn.askHint") : requested ? tr("graph.drafted") : tr("graph.draftFailed")}</span>
        </div>
      )}
    </div>
  );
}
