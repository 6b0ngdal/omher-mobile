import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setLang } from "../i18n";
import type { Worktree } from "../lib/protocol";
import type { AgentRun, AgentRunSummary, RunDetail } from "../lib/runs";
import type { SessionRec } from "./agents";
import { termDraftKey } from "./termConv";

const mockStore = vi.hoisted(() => ({
  panelTab: "details" as "details" | "terminal" | "schedule" | "worktrees" | "diff" | "runs",
  panelMax: false,
  runId: null as string | null,
  runsSessionList: vi.fn(async () => ({ runs: [] as AgentRunSummary[] })),
  runsSessionGet: vi.fn(async () => null as unknown as RunDetail),
  runsCli: vi.fn(async (_p?: { agent?: string; cwd?: string; since?: number }) => ({ runs: [] as AgentRunSummary[], agents: {} })),
  runsGet: vi.fn(async (_bot: string, _runId: string) => null as unknown as RunDetail),
  panelSessionTerminal: vi.fn(async () => ({ runs: [] })),
  panelSessionWorktrees: vi.fn(async () => ({ worktrees: [] as Worktree[] })),
  panelSessionDiff: vi.fn(async () => null),
  setPanelTab: vi.fn(),
  togglePanel: vi.fn(),
  openRun: vi.fn(),
}));

vi.mock("../state/store", async (orig) => {
  const real = await orig<typeof import("../state/store")>();
  const makeState = () => ({
    ...real.getStore().getSnapshot(),
    ui: {
      ...real.getStore().getSnapshot().ui,
      panelTab: mockStore.panelTab,
      panelMax: mockStore.panelMax,
      runId: mockStore.runId,
      lang: "ko" as const,
    },
    actions: {
      ...real.getStore().actions,
      runsSessionList: mockStore.runsSessionList,
      runsSessionGet: mockStore.runsSessionGet,
      runsCli: mockStore.runsCli,
      runsGet: mockStore.runsGet,
      panelSessionTerminal: mockStore.panelSessionTerminal,
      panelSessionWorktrees: mockStore.panelSessionWorktrees,
      panelSessionDiff: mockStore.panelSessionDiff,
      setPanelTab: mockStore.setPanelTab,
      togglePanel: mockStore.togglePanel,
      openRun: mockStore.openRun,
    },
    setPanelTab: mockStore.setPanelTab,
    togglePanel: mockStore.togglePanel,
    openRun: mockStore.openRun,
  });
  return {
    ...real,
    useStore: makeState,
    getStore: () => ({
      ...real.getStore(),
      getSnapshot: makeState,
      getState: makeState,
      actions: makeState().actions,
    }),
    useBridgeOpen: () => true,
  };
});

vi.mock("./sessions", async (orig) => {
  const real = await orig<typeof import("./sessions")>();
  const state = () => ({
    list: [],
    agents: [
      { id: "omh", label: "Oh My Hermes", path: "/usr/local/bin/omh", mode: "hermes" as const },
      { id: "claude", label: "Claude Code", path: "/usr/local/bin/claude", mode: "chat" as const },
    ],
    unseen: {},
    home: "/home/you",
    recent: [],
  });
  return {
    ...real,
    useSessions: state,
    getSessions: () => ({ ...real.getSessions(), getState: state }),
  };
});

const SessionPlansMod = await import("./SessionPlans");
const { SessionPlans, refreshSessionRuns } = SessionPlansMod;
const { WorktreesTab, DiffTab } = await import("../elsewhere/PanelTabs");
const { loadSessionTrees } = await import("./sessionTrees");
const { AgentChat } = await import("../harness/AgentChat");

const OMH_REC: SessionRec = {
  id: "s-omh",
  linkId: "n32pofgdmq",
  agent: "omh",
  open: "terminal",
  cwd: "/home/you/work/omher",
  startedAt: 1_800_000_000_000,
  status: "running",
  view: "terminal",
};

const DEMO_RUN: AgentRun = {
  id: "dag:sid-1/plan-a",
  kind: "dag",
  owner: { type: "session", id: "sid-1" },
  title: "통합 계획 그래프",
  goal: "터미널 우측 패널 통합 검증",
  state: "running",
  started: 1_800_000_000,
  updated: 1_800_000_010,
  nodes: [
    { id: "u1", label: "설계", deps: [], layer: 0, state: "done", attempts: [{ n: 1, outcome: "accepted", started: 1_800_000_000, ended: 1_800_000_005 }] },
    { id: "u2", label: "구현", deps: ["u1"], layer: 1, state: "running", attempts: [{ n: 1, outcome: "open", started: 1_800_000_006 }] },
  ],
};

afterEach(() => {
  setLang("en");
  mockStore.panelTab = "details";
  mockStore.panelMax = false;
  mockStore.runId = null;
  vi.clearAllMocks();
});

describe("SessionPlans 통합 5탭 패널 및 OMH 세션 DAG 연동", () => {
  it("터미널 세션 우측 패널이 봇과 동일한 통합 5탭과 panel-max 버튼을 렌더링하고 schedule은 runs로 폴백한다", () => {
    setLang("ko");
    mockStore.panelTab = "details";
    const html = renderToStaticMarkup(<SessionPlans rec={OMH_REC} chat={undefined} onClose={() => {}} />);

    expect(html).toContain('data-testid="panel-tab-details"');
    expect(html).toContain('data-testid="panel-tab-terminal"');
    expect(html).toContain('data-testid="panel-tab-worktrees"');
    expect(html).toContain('data-testid="panel-tab-diff"');
    expect(html).toContain('data-testid="panel-tab-runs"');
    expect(html).not.toContain('data-testid="panel-tab-schedule"');
    expect(html).toContain('data-testid="panel-max"');

    // schedule 탭이 선택된 상태에서는 runs 탭으로 자동 폴백한다
    mockStore.panelTab = "schedule";
    const fallbackHtml = renderToStaticMarkup(<SessionPlans rec={OMH_REC} chat={undefined} onClose={() => {}} />);
    expect(fallbackHtml).toContain('data-tab="runs"');
    expect(fallbackHtml).toContain('data-testid="panel-runs"');
  });

  it("omh 터미널과 Shell 내 fgAgent='omh'/'hermes'에서 runs.session_list + runs.session_get으로 실행을 읽는다", async () => {
    const readOmhSessionRun = (SessionPlansMod as Record<string, unknown>).readOmhSessionRun as
      | ((a: { runsSessionList: typeof mockStore.runsSessionList; runsSessionGet: typeof mockStore.runsSessionGet }, linkId: string, preferredRunId?: string | null) => Promise<{
          runs: AgentRunSummary[];
          selected: AgentRunSummary | null;
          detail: RunDetail | null;
        }>)
      | undefined;
    expect(readOmhSessionRun).toBeTypeOf("function");

    const summary: AgentRunSummary = {
      ...DEMO_RUN,
      counts: { nodes: 2, done: 1, running: 1, failed: 0 },
    };
    mockStore.runsSessionList.mockResolvedValueOnce({ runs: [summary] });
    mockStore.runsSessionGet.mockResolvedValueOnce({ run: DEMO_RUN, handoffs: {} });

    const got = await readOmhSessionRun!(
      { runsSessionList: mockStore.runsSessionList, runsSessionGet: mockStore.runsSessionGet },
      "n32pofgdmq",
      null,
    );
    expect(mockStore.runsSessionList).toHaveBeenCalledWith("n32pofgdmq");
    expect(mockStore.runsSessionGet).toHaveBeenCalledWith("n32pofgdmq", DEMO_RUN.id);
    expect(got.selected?.id).toBe(DEMO_RUN.id);
    expect(got.detail?.run.nodes).toHaveLength(2);

    // Shell 내 fgAgent='hermes' + linkId 조합도 동일하게 omh 세션으로 인식되어 PlanHeader와 RunGraph를 렌더링한다
    mockStore.runsSessionList.mockResolvedValueOnce({ runs: [summary] });
    mockStore.runsSessionGet.mockResolvedValueOnce({ run: DEMO_RUN, handoffs: {} });
    const shellRec: SessionRec = { ...OMH_REC, id: "s-shell-omh", agent: "shell", fgAgent: "hermes", linkId: "n32pofgdmq" };
    await refreshSessionRuns(shellRec);
    mockStore.panelTab = "runs";
    const shellOmhHtml = renderToStaticMarkup(<SessionPlans rec={shellRec} chat={undefined} onClose={() => {}} />);
    expect(shellOmhHtml).toContain('data-testid="panel-tab-runs"');
    expect(shellOmhHtml).toContain('data-testid="run-graph-box"');
    expect(shellOmhHtml).toContain("통합 계획 그래프");
  });

  it("WorktreesTab이 세션 모드 소스를 수용하고 onOpenDiff 콜백으로 diff 탭 전환을 지원한다", async () => {
    expect(typeof WorktreesTab).toBe("function");
    mockStore.panelSessionWorktrees.mockResolvedValueOnce({
      worktrees: [{ path: "/home/you/work/omher", branch: "feat/auth", head: "abcdef1", repo: "omher", dirty: 2, last: 1_800_000_000 }],
    });
    await loadSessionTrees(OMH_REC.cwd, true);
    const onOpenDiff = vi.fn();
    const html = renderToStaticMarkup(
      <WorktreesTab
        session={{ id: OMH_REC.id, draftKey: termDraftKey(OMH_REC), label: "Oh My Hermes", cwd: OMH_REC.cwd, linkId: OMH_REC.linkId }}
        onOpenDiff={onOpenDiff}
      />,
    );
    expect(mockStore.panelSessionWorktrees).toHaveBeenCalledWith(OMH_REC.cwd);
    expect(html).toContain('data-testid="panel-worktrees"');
    expect(html).toContain('data-testid="panel-tree"');
    expect(html).toContain("feat/auth");
  });

  it("DiffTab을 bot 없이 session 모드로 직접 열어도 크래시하지 않고 세션 워크트리/라벨을 표시한다", async () => {
    mockStore.panelSessionWorktrees.mockResolvedValueOnce({ worktrees: [] });
    await loadSessionTrees(OMH_REC.cwd, true);
    const emptyHtml = renderToStaticMarkup(
      <DiffTab
        session={{ id: OMH_REC.id, draftKey: termDraftKey(OMH_REC), label: "Oh My Hermes", cwd: OMH_REC.cwd, linkId: OMH_REC.linkId }}
        path={null}
        onPick={() => {}}
      />,
    );
    expect(emptyHtml).toContain("Oh My Hermes");

    mockStore.panelSessionWorktrees.mockResolvedValueOnce({
      worktrees: [{ path: "/home/you/work/omher", branch: "feat/auth", head: "abcdef1", repo: "omher", dirty: 1, last: 1_800_000_000 }],
    });
    await loadSessionTrees(OMH_REC.cwd, true);
    const listHtml = renderToStaticMarkup(
      <DiffTab
        session={{ id: OMH_REC.id, draftKey: termDraftKey(OMH_REC), label: "Oh My Hermes", cwd: OMH_REC.cwd, linkId: OMH_REC.linkId }}
        path={null}
        onPick={() => {}}
      />,
    );
    expect(listHtml).toContain('data-testid="panel-diff"');
    expect(listHtml).toContain('data-testid="panel-diff-pick"');
    expect(listHtml).toContain("feat/auth");

    mockStore.panelTab = "diff";
    const panelDiffHtml = renderToStaticMarkup(<SessionPlans rec={OMH_REC} chat={undefined} onClose={() => {}} />);
    expect(panelDiffHtml).toContain('data-tab="diff"');
    expect(panelDiffHtml).toContain('data-testid="panel-diff"');
    expect(panelDiffHtml).toContain("feat/auth");

    // 런타임에서 bot과 session이 모두 누락되어도 bot!.name TypeError로 크래시하지 않는다
    const UnsafeDiff = DiffTab as unknown as (p: { path: string | null; onPick: (p: string) => void }) => ReactElement;
    expect(() => renderToStaticMarkup(<UnsafeDiff path={null} onPick={() => {}} />)).not.toThrow();
  });

  it("AgentChat에 planRun이 전달되면 채팅 상단 인라인 계획 카드(목표/이름 · 진행률 · 계획 보기)를 렌더링한다", () => {
    setLang("ko");
    const html = renderToStaticMarkup(
      <AgentChat
        own
        bot="term:s-omh"
        target={{ ref: "omh:n32pofgdmq" }}
        title="터미널"
        running
        planRun={DEMO_RUN}
        onOpenPlan={() => {
          mockStore.setPanelTab("runs");
          mockStore.togglePanel(true);
        }}
      />,
    );
    expect(html).toContain('data-testid="agent-chat-plan-card"');
    expect(html).toContain("통합 계획 그래프");
    expect(html).toContain("1/2");
    expect(html).toContain('data-testid="agent-chat-open-plan"');
  });

  it("SessionPlans가 가짜 Bot 캐스팅 없이 PlanHeader에 model을 전달하고 parentsOf가 유효한 부모 노드만 반환한다", async () => {
    const { PlanHeader } = await import("../runs/PlanHeader");
    const { parentsOf } = await import("../runs/parentsOf");
    setLang("ko");
    const summary: AgentRunSummary = {
      ...DEMO_RUN,
      counts: { nodes: 2, done: 1, running: 1, failed: 0 },
    };
    const headerHtml = renderToStaticMarkup(
      <PlanHeader summary={summary} run={DEMO_RUN} model="claude-opus-4-6" nowS={1_800_000_010} />,
    );
    expect(headerHtml).toContain('data-testid="run-plan-where"');
    expect(headerHtml).toContain("Opus 4.6");

    const withMissingParent: AgentRun = {
      ...DEMO_RUN,
      nodes: [
        ...DEMO_RUN.nodes,
        { id: "u3", label: "정리", deps: ["u2", "missing-node"], layer: 2, state: "waiting", attempts: [] },
      ],
    };
    expect(parentsOf(withMissingParent, "u3").map((n) => n.id)).toEqual(["u2"]);
  });

  it("OmO 세션에서 다중 DAG 런이 있을 때 run-list-toggle 및 실제 DAG 제목을 보존한다", async () => {
    setLang("ko");
    const omoRec: SessionRec = {
      id: "s-omo",
      agent: "omo",
      agentSession: "sid-omo-1",
      open: "terminal",
      cwd: "/home/you/work/omher",
      startedAt: 1_800_000_000_000,
      status: "running",
      view: "terminal",
    };
    const dag1: AgentRun = {
      id: "omo:sid-omo-1/dag_1",
      kind: "dag",
      agent: "omo",
      owner: { type: "session", id: "sid-omo-1" },
      title: "1단계 조사 DAG",
      cwd: "/home/you/work/omher",
      state: "done",
      started: 1_800_000_000,
      ended: 1_800_000_100,
      updated: 1_800_000_100,
      nodes: [
        { id: "a", label: "조사", deps: [], layer: 0, state: "done", attempts: [{ n: 1, outcome: "completed" }] },
      ],
    };
    const dag2: AgentRun = {
      id: "omo:sid-omo-1/dag_2",
      kind: "dag",
      agent: "omo",
      owner: { type: "session", id: "sid-omo-1" },
      title: "2단계 검증 DAG",
      cwd: "/home/you/work/omher",
      state: "running",
      started: 1_800_000_200,
      updated: 1_800_000_300,
      nodes: [
        { id: "b", label: "검증", deps: [], layer: 0, state: "running", attempts: [{ n: 1, outcome: "open" }] },
      ],
    };
    const sum1: AgentRunSummary = { ...dag1, counts: { nodes: 1, done: 1, running: 0, failed: 0 } };
    const sum2: AgentRunSummary = { ...dag2, counts: { nodes: 1, done: 0, running: 1, failed: 0 } };
    mockStore.runsCli.mockResolvedValueOnce({ runs: [sum1, sum2], agents: {} });
    mockStore.runsGet.mockImplementation(async (_bot: string, runId: string) => ({
      run: runId === dag1.id ? dag1 : dag2,
      handoffs: {},
    }));
    await refreshSessionRuns(omoRec);
    mockStore.panelTab = "runs";
    const html = renderToStaticMarkup(<SessionPlans rec={omoRec} chat={undefined} onClose={() => {}} />);
    expect(mockStore.runsCli).toHaveBeenCalledWith(expect.objectContaining({ agent: "omo", cwd: omoRec.cwd }));
    expect(html).toContain('data-testid="run-list-toggle"');
    expect(html).toContain("2단계 검증 DAG");
    expect(html).not.toContain(">omher<");
  });
});

it("a late plan for the previous terminal link never replaces the new run", async () => {
  const first: SessionRec = { ...OMH_REC, id: "s-switch" };
  const second = { ...first, linkId: "abcdefg234" };
  const summary = { ...DEMO_RUN, counts: { nodes: 2, done: 1, running: 1, failed: 0 } };
  const replacement = { ...DEMO_RUN, title: "Next terminal plan", id: "dag:sid-2/new" };
  let release!: () => void;
  mockStore.panelTab = "runs";
  mockStore.runsSessionList
    .mockImplementationOnce(() => new Promise(resolve => { release = () => resolve({ runs: [summary] }); }))
    .mockResolvedValueOnce({ runs: [{ ...summary, id: replacement.id, title: replacement.title }] });
  mockStore.runsSessionGet.mockResolvedValueOnce({ run: replacement, handoffs: {} }).mockResolvedValueOnce({ run: DEMO_RUN, handoffs: {} });
  const slow = refreshSessionRuns(first);
  expect(refreshSessionRuns(first)).toBe(slow);
  const fast = refreshSessionRuns(second);
  release();
  await Promise.all([slow, fast]);
  expect(mockStore.runsSessionList).toHaveBeenCalledTimes(2);
  const panel = (rec: SessionRec) => renderToStaticMarkup(<SessionPlans rec={rec} chat={undefined} onClose={() => {}} />);
  expect(panel(second)).toContain(replacement.title);
  expect(panel(second)).not.toContain(DEMO_RUN.title);
  expect(panel(first)).not.toContain(replacement.title);
  expect(panel({ ...second, cwd: "/different" })).not.toContain(replacement.title);
});
