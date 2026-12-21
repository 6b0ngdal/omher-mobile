// Settings › Memory: 1-click memory organization (Reflect), Obsidian wiki export,
// Discord Star Codex application emoji sync, and Slack icon export.
import { useEffect, useRef, useState } from "react";
import { phonePage, serverLabel, useServerMode } from "../../app/remote";
import { t } from "../../i18n";
import { bridgeErrorText } from "../../lib/bridge";
import { errorLine } from "../../pages/kit";
import { getSessions } from "../../sessions/sessions";
import { useStore } from "../../state/store";
import { OmhBookIcon } from "../../ui";
import { createMemoryApi, type MemoryApi, type MemorySummary } from "./client";
import "./memory.css";

export type ActionNote = { ok: boolean; text: string };
type BusyKey = "reflect" | "wiki" | "discord" | "slack" | null;

export interface MemoryPageProps {
  /** Tests: inject a mock MemoryApi instead of opening a bridge WebSocket. */
  api?: MemoryApi;
  /** Tests: inject a mock folder picker instead of Tauri/sessions pickFolder. */
  pickFolder?: (defaultPath: string) => Promise<string | null>;
  /** Tests: initial summary snapshot for static render assertions. */
  initialSummary?: MemorySummary | null;
}

function actionError(e: unknown, key: "mem.reflectFailed" | "mem.wikiFailed" | "mem.discordSyncFailed" | "mem.slackFailed"): ActionNote {
  const lost = e && typeof e === "object" && "code" in e && (e.code === "disconnected" || e.code === "timeout") &&
    !("sent" in e && e.sent === false);
  return { ok: false, text: lost ? t("mem.unconfirmed") : t(key, { error: bridgeErrorText(e) }) };
}

export async function runReflectAction(api: MemoryApi, bot: string): Promise<ActionNote> {
  try {
    const res = await api.reflect(bot);
    return { ok: true, text: t("mem.reflectDone", { edges: res.edges, duplicates: res.duplicate_clusters }) };
  } catch (e) {
    return actionError(e, "mem.reflectFailed");
  }
}

export async function runWikiExportAction(api: MemoryApi, folder: string, bot: string, includeDrawers: boolean): Promise<ActionNote> {
  try {
    const res = await api.exportWiki(folder, includeDrawers, bot);
    return { ok: true, text: t("mem.wikiDone", { records: res.record_count, files: res.files_written }) };
  } catch (e) {
    return actionError(e, "mem.wikiFailed");
  }
}

export async function runDiscordSyncAction(api: MemoryApi, bot: string): Promise<ActionNote> {
  try {
    const res = await api.syncDiscordEmoji(bot);
    return { ok: true, text: t("mem.discordSyncDone", { glyph: res.glyph }) };
  } catch (e) {
    return actionError(e, "mem.discordSyncFailed");
  }
}

export async function runSlackIconsAction(api: MemoryApi, folder: string, bot: string): Promise<ActionNote> {
  try {
    const res = await api.exportIcons(folder, bot);
    return { ok: true, text: t("mem.slackDone", { dir: res.dir }) };
  } catch (e) {
    return actionError(e, "mem.slackFailed");
  }
}

/** True only when an async memory response still matches the mounted component, latest request, and selected bot. */
export function isCurrentMemoryReply(
  seq: number,
  latestSeq: number,
  targetBot: string,
  activeBot: string,
  alive: boolean,
): boolean {
  return alive && seq === latestSeq && targetBot === activeBot;
}

/** Run a folder-picker + export flow with pre-picker busy guard, try/finally cleanup, and stale-bot drop. */
export async function runGuardedFolderExport(opts: {
  kind: "wiki" | "slack";
  targetBot: string;
  getBusy: () => BusyKey;
  setBusy: (next: BusyKey) => void;
  chooseFolder: () => Promise<string | null>;
  run: (folder: string, targetBot: string) => Promise<ActionNote>;
  isStillActive: () => boolean;
  onNote: (note: ActionNote | null) => void;
  onPickError: (err: unknown) => ActionNote;
}): Promise<void> {
  if (opts.getBusy() !== null) return;
  opts.setBusy(opts.kind);
  opts.onNote(null);
  try {
    let folder: string | null;
    try {
      folder = await opts.chooseFolder();
    } catch (e) {
      if (opts.isStillActive()) opts.onNote(opts.onPickError(e));
      return;
    }
    if (!folder || !opts.isStillActive()) return;
    const note = await opts.run(folder, opts.targetBot);
    if (opts.isStillActive()) opts.onNote(note);
  } finally {
    opts.setBusy(null);
  }
}

export function MemoryPage(props: MemoryPageProps = {}) {
  const server = useServerMode();
  const remote = server.mode === "remote";
  const computer = serverLabel(server) || t(remote || phonePage() ? "remote.server" : "cu.thisComputer");
  return <MemorySettings key={`${server.mode}:${server.host ?? ""}`} {...props} remote={remote} computer={computer} />;
}

function MemorySettings({ api: provided, pickFolder, initialSummary = null, remote, computer }: MemoryPageProps & {
  remote: boolean;
  computer: string;
}) {
  const s = useStore();
  const [api] = useState(() => provided ?? createMemoryApi());
  const [memoryOpen, setMemoryOpen] = useState<boolean | undefined>(api.watch ? undefined : true);
  useEffect(() => api.watch?.(setMemoryOpen), [api]);
  const localBots = s.bots.filter((b) => !b.host);
  const [selected, setSelected] = useState(s.selectedBot ?? "");
  const profile = localBots.find((b) => b.name === selected);
  const connected = s.conn === "open" && memoryOpen;
  const bot = connected && profile ? profile.name : "";
  const [loaded, setSummary] = useState<MemorySummary | null>(initialSummary);
  const summary = bot && loaded?.bot === bot ? loaded : null;
  const [includeDrawers, setIncludeDrawers] = useState(false);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [busy, setBusyState] = useState<BusyKey>(null);
  const [reflectNote, setReflectNote] = useState<ActionNote | null>(null);
  const [wikiNote, setWikiNote] = useState<ActionNote | null>(null);
  const [discordNote, setDiscordNote] = useState<ActionNote | null>(null);
  const [slackNote, setSlackNote] = useState<ActionNote | null>(null);

  const alive = useRef(true);
  const reqSeq = useRef(0);
  const activeBotRef = useRef(profile?.name ?? "");
  activeBotRef.current = profile?.name ?? "";
  const busyRef = useRef<BusyKey>(null);
  const setBusy = (next: BusyKey) => {
    busyRef.current = next;
    if (alive.current) setBusyState(next);
  };

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const refresh = async (targetBot: string) => {
    const seq = ++reqSeq.current;
    setSummary(null);
    setLoadErr(null);
    if (!targetBot) return;
    try {
      const next = await api.summary(targetBot);
      if (!isCurrentMemoryReply(seq, reqSeq.current, targetBot, activeBotRef.current, alive.current)) return;
      if (next.bot !== targetBot) setLoadErr(t("mem.wrongProfile"));
      else setSummary(next);
    } catch (e) {
      if (!isCurrentMemoryReply(seq, reqSeq.current, targetBot, activeBotRef.current, alive.current)) return;
      setLoadErr(t("mem.loadFailed", { error: bridgeErrorText(e) }));
    }
  };

  useEffect(() => {
    setReflectNote(null);
    setWikiNote(null);
    setDiscordNote(null);
    setSlackNote(null);
  }, [profile?.name]);

  useEffect(() => {
    setIncludeDrawers(false);
    void refresh(bot);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bot]);

  const chooseFolder = async (): Promise<string | null> => {
    const picker = pickFolder ?? ((at: string) => getSessions().pickFolder(at));
    return picker(s.hello?.hermes.home ?? "");
  };

  const onReflect = async () => {
    if (!summary || busyRef.current !== null) return;
    const targetBot = summary.bot;
    setBusy("reflect");
    setReflectNote(null);
    try {
      const note = await runReflectAction(api, targetBot);
      if (!alive.current || targetBot !== activeBotRef.current) return;
      setReflectNote(note);
      if (note.ok) await refresh(targetBot);
    } finally {
      setBusy(null);
    }
  };

  const onExportWiki = async () => {
    if (!summary || remote) return;
    const targetBot = summary.bot;
    const seq = reqSeq.current;
    await runGuardedFolderExport({
      kind: "wiki",
      targetBot,
      getBusy: () => busyRef.current,
      setBusy,
      chooseFolder,
      run: (folder, b) => runWikiExportAction(api, folder, b, includeDrawers),
      isStillActive: () => isCurrentMemoryReply(seq, reqSeq.current, targetBot, activeBotRef.current, alive.current),
      onNote: setWikiNote,
      onPickError: (e) => ({ ok: false, text: t("mem.wikiFailed", { error: errorLine(e, "OMH") }) }),
    });
  };

  const onSyncDiscord = async () => {
    if (!summary?.discord_connected || busyRef.current !== null) return;
    const targetBot = summary.bot;
    setBusy("discord");
    setDiscordNote(null);
    try {
      const note = await runDiscordSyncAction(api, targetBot);
      if (!alive.current || targetBot !== activeBotRef.current) return;
      setDiscordNote(note);
      if (note.ok) await refresh(targetBot);
    } finally {
      setBusy(null);
    }
  };

  const onExportIcons = async () => {
    if (!summary || remote) return;
    const targetBot = summary.bot;
    const seq = reqSeq.current;
    await runGuardedFolderExport({
      kind: "slack",
      targetBot,
      getBusy: () => busyRef.current,
      setBusy,
      chooseFolder,
      run: (folder, b) => runSlackIconsAction(api, folder, b),
      isStillActive: () => isCurrentMemoryReply(seq, reqSeq.current, targetBot, activeBotRef.current, alive.current),
      onNote: setSlackNote,
      onPickError: (e) => ({ ok: false, text: t("mem.slackFailed", { error: errorLine(e, "OMH") }) }),
    });
  };

  const locked = !summary || busy !== null;

  return (
    <div className="st-page" data-testid="memory-settings">
      <div className="mem-head">
        <div className="mem-head-id">
          <span className="mem-head-ic" aria-hidden="true">
            <OmhBookIcon size={16} />
          </span>
          <div>
            <b>{t("set.memory")}</b>
            <span>{t("mem.subtitle")}</span>
          </div>
        </div>
        <label className="mem-profile">
          <span>{computer}</span>
          <select
            className="mem-bot-select"
            aria-label={t("mem.profileLabel")}
            value={profile?.name ?? ""}
            disabled={busy !== null || !localBots.length}
            onChange={(e) => setSelected(e.target.value)}
            data-testid="memory-bot-select"
          >
            {!profile && <option value="" disabled>{t("mem.profileLabel")}</option>}
            {localBots.map((b) => (
              <option key={b.name} value={b.name}>
                {b.name === b.display_name ? b.name : `${b.display_name} · ${b.name}`}
              </option>
            ))}
          </select>
        </label>
      </div>

      <div className="mem-stats" data-testid="memory-stats">
        {!bot ? (
          <div className="mem-stats-msg" role="status">
            {memoryOpen === undefined ? t("mem.loading") : !connected ? t("files.disconnected") : t(localBots.length ? "mem.chooseProfile" : "mem.noProfiles")}
          </div>
        ) : loadErr ? (
          <div className="mem-stats-msg err" role="alert" data-testid="memory-load-error">
            <span>{loadErr}</span>
            <button type="button" className="st-btn" onClick={() => void refresh(bot)} data-testid="memory-retry">
              {t("gate.tryAgain")}
            </button>
          </div>
        ) : summary === null ? (
          <div className="mem-stats-msg" data-testid="memory-loading">
            {t("mem.loading")}
          </div>
        ) : (
          <>
            <div className="mem-stat" data-testid="memory-stat-approved">
              <b>{summary.approved_count.toLocaleString()}</b>
              <span>{t("mem.statApproved")}</span>
            </div>
            <div className="mem-stat" data-testid="memory-stat-drawers">
              <b>{summary.drawer_count.toLocaleString()}</b>
              <span>{t("mem.statDrawers")}</span>
            </div>
            <div className="mem-stat" data-testid="memory-stat-links">
              <b>{summary.graph_edges.toLocaleString()}</b>
              <span>{t("mem.statLinks")}</span>
            </div>
          </>
        )}
      </div>

      <div className="st-gh">{t("mem.sectionStore")}</div>
      <div className="st-grp">
        <div className="mem-row-wrap" data-testid="memory-row-reflect">
          <div className="st-row">
            <div className="st-k">
              <b>{t("mem.reflectTitle")}</b>
              <span>{t("mem.reflectHint")}</span>
            </div>
            <div className="st-v">
              <button
                type="button"
                className="st-btn"
                disabled={locked}
                onClick={() => void onReflect()}
                data-testid="memory-reflect-btn"
              >
                {busy === "reflect" ? t("mem.reflecting") : t("mem.reflectBtn")}
              </button>
            </div>
          </div>
          {reflectNote && (
            <p className={`mem-status ${reflectNote.ok ? "ok" : "err"}`} role={reflectNote.ok ? "status" : "alert"} data-testid="memory-reflect-status">
              {reflectNote.text}
            </p>
          )}
        </div>

        <div className="mem-row-wrap" data-testid="memory-row-wiki">
          <div className="st-row">
            <div className="st-k">
              <b>{t("mem.wikiTitle")}</b>
              <span>{t(remote ? "mem.exportLocal" : "mem.wikiHint")}</span>
              {!remote && (
                <label className="mem-drawers">
                  <input type="checkbox" checked={includeDrawers} disabled={locked} onChange={(e) => setIncludeDrawers(e.target.checked)} data-testid="memory-include-drawers" />
                  {t("mem.includeDrawers")}
                </label>
              )}
            </div>
            <div className="st-v">
              <button
                type="button"
                className="st-btn"
                disabled={locked || remote}
                onClick={() => void onExportWiki()}
                data-testid="memory-wiki-btn"
              >
                {busy === "wiki" ? t("mem.wikiExporting") : t("mem.wikiBtn")}
              </button>
            </div>
          </div>
          {wikiNote && (
            <p className={`mem-status ${wikiNote.ok ? "ok" : "err"}`} role={wikiNote.ok ? "status" : "alert"} data-testid="memory-wiki-status">
              {wikiNote.text}
            </p>
          )}
        </div>
      </div>

      <div className="st-gh">{t("mem.sectionIcons")}</div>
      <div className="st-grp">
        <div className="mem-row-wrap" data-testid="memory-row-discord">
          <div className="st-row">
            <div className="st-k">
              <b>{t("mem.discordTitle")}</b>
              <span>{t("mem.discordHint")}</span>
            </div>
            <div className="st-v">
              <span className="mem-act">
                {summary?.discord_connected && summary.discord_emoji_synced ? (
                  <span className="mem-badge ok" data-testid="memory-discord-badge">
                    <i className="st-dot online" aria-hidden="true" />
                    {t("mem.discordSynced")}
                  </span>
                ) : summary?.discord_connected === false ? (
                  <span className="mem-badge" data-testid="memory-discord-badge">
                    {t("mem.discordNotConnected")}
                  </span>
                ) : null}
                <button
                  type="button"
                  className="st-btn"
                  disabled={locked || !summary?.discord_connected}
                  onClick={() => void onSyncDiscord()}
                  data-testid="memory-discord-sync-btn"
                >
                  {busy === "discord" ? t("mem.discordSyncing") : t("mem.discordSyncBtn")}
                </button>
              </span>
            </div>
          </div>
          {discordNote && (
            <p className={`mem-status ${discordNote.ok ? "ok" : "err"}`} role={discordNote.ok ? "status" : "alert"} data-testid="memory-discord-status">
              {discordNote.text}
            </p>
          )}
        </div>

        <div className="mem-row-wrap" data-testid="memory-row-slack">
          <div className="st-row">
            <div className="st-k">
              <b>{t("mem.slackTitle")}</b>
              <span>{t(remote ? "mem.exportLocal" : "mem.slackHint")}</span>
            </div>
            <div className="st-v">
              <button
                type="button"
                className="st-btn"
                disabled={locked || remote}
                onClick={() => void onExportIcons()}
                data-testid="memory-slack-export-btn"
              >
                {busy === "slack" ? t("mem.slackSaving") : t("mem.slackBtn")}
              </button>
            </div>
          </div>
          {slackNote && (
            <p className={`mem-status ${slackNote.ok ? "ok" : "err"}`} role={slackNote.ok ? "status" : "alert"} data-testid="memory-slack-status">
              {slackNote.text}
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
