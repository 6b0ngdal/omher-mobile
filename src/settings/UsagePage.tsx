import { useEffect, useState } from "react";
import type { UsageProvider, UsageResult } from "../lib/protocol";
import { getStore, useStore } from "../state/store";
import { t } from "../i18n";
import { AgentIcon } from "../ui";
import { Toggle } from "../pages/kit";
import { Seg } from "../chat/model/Seg";
import { API_METER_ID, PROVIDER_NAME, apiSummary, formatTokens, stateText, topPercent } from "../sidebar/usageFormat";
import {
  ALL_USAGE_METER_IDS,
  moveMeterOrder,
  resetUsagePrefs,
  setMeterVisible,
  setProviderSource,
  useUsagePrefs,
  type UsageSourcePref,
} from "../sidebar/usagePrefs";

const SOURCE_PROVIDERS: readonly { id: "codex" | "claude" | "agy"; options: { id: UsageSourcePref; labelKey: "use.srcAuto" | "use.srcLocal" | "use.srcOcx" | "use.srcCli" }[] }[] = [
  {
    id: "codex",
    options: [
      { id: "auto", labelKey: "use.srcAuto" },
      { id: "local", labelKey: "use.srcLocal" },
      { id: "ocx", labelKey: "use.srcOcx" },
    ],
  },
  {
    id: "claude",
    options: [
      { id: "auto", labelKey: "use.srcAuto" },
      { id: "local", labelKey: "use.srcLocal" },
      { id: "ocx", labelKey: "use.srcOcx" },
    ],
  },
  {
    id: "agy",
    options: [
      { id: "auto", labelKey: "use.srcAuto" },
      { id: "cli", labelKey: "use.srcCli" },
      { id: "local", labelKey: "use.srcLocal" },
    ],
  },
];

export function UsagePage() {
  const conn = useStore().conn;
  const prefs = useUsagePrefs();
  const sourcesKey = JSON.stringify(prefs.sources);
  const [reading, setReading] = useState<{ sources: string; value: UsageResult | null }>();
  const [attempt, setAttempt] = useState(0);
  const current = conn === "open" && reading?.sources === sourcesKey ? reading : undefined;
  const providers = current?.value?.providers ?? [];
  const apiProviders = current?.value?.api_providers ?? [];

  useEffect(() => {
    setReading(undefined);
    if (conn !== "open") return;
    let dead = false;
    const src = Object.keys(prefs.sources).length > 0 ? prefs.sources : undefined;
    getStore()
      .actions.usage(src)
      .then(
        (value) => { if (!dead) setReading({ sources: sourcesKey, value }); },
        () => { if (!dead) setReading({ sources: sourcesKey, value: null }); },
      );
    return () => {
      dead = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conn, sourcesKey, attempt]);

  const byId = new Map(providers.map((p) => [p.id, p]));
  const orderedIds =
    prefs.order.length > 0
      ? [...prefs.order, ...ALL_USAGE_METER_IDS.filter((id) => !prefs.order.includes(id))]
      : [...ALL_USAGE_METER_IDS];
  const hiddenSet = new Set(prefs.hidden);
  const customized = prefs.hidden.length > 0 || prefs.order.length > 0 || Object.keys(prefs.sources).length > 0;

  const statusLine = (id: string): string => {
    if (!current?.value) return "—";
    if (id === API_METER_ID) {
      return apiProviders.length > 0 ? apiSummary(apiProviders).headerTotal : t("use.notDetected");
    }
    const p = byId.get(id as UsageProvider["id"]);
    if (!p) return t("use.notDetected");
    const pct = topPercent(p);
    let base: string;
    if (pct !== null) {
      base = t("acc.pctUsed", { n: Math.round(pct) });
    } else if (p.activity && (p.activity.day.tokens > 0 || p.activity.week.tokens > 0)) {
      const tok = p.activity.day.tokens > 0 ? p.activity.day.tokens : p.activity.week.tokens;
      base = t("use.tokShort", { tokens: formatTokens(tok) });
    } else {
      base = stateText(p);
    }
    return p.source === "ocx" ? `${base} · OpenCodex` : base;
  };

  return (
    <div className="st-page" data-testid="usage-settings-page">
      <div className="st-gh st-gh0 st-gh-row">
        <span>{t("use.setMeters")}</span>
        {customized && (
          <button
            type="button"
            className="st-btn"
            onClick={() => resetUsagePrefs()}
            data-testid="usage-reset-auto"
          >
            {t("use.setReset")}
          </button>
        )}
      </div>
      {conn !== "open" ? (
        <p role="status" className="st-note">{t("files.disconnected")}</p>
      ) : !current ? (
        <p role="status" className="st-note">{t("use.refreshing")}</p>
      ) : !current.value || current.value.claude_record_problem ? (
        <div className="st-row" role="status" data-testid={current.value ? "usage-record-warning" : "usage-load-error"}>
          <div className="st-k">{t(current.value ? "use.recordProblem" : "use.readFailed")}</div>
          <div className="st-v">
            <button type="button" className="st-btn" onClick={() => setAttempt((n) => n + 1)} data-testid="usage-retry">
              {t("use.refresh")}
            </button>
          </div>
        </div>
      ) : null}
      <div className="st-grp">
        {orderedIds.map((id, idx) => {
          const visible = !hiddenSet.has(id);
          const name = id === API_METER_ID ? t("use.apiTitle") : PROVIDER_NAME[id] ?? id;
          return (
            <div className="st-row" key={id} data-testid={`usage-meter-row-${id}`}>
              <div className="st-k" style={{ display: "flex", alignItems: "center", gap: 8 }}>
                {id === API_METER_ID ? (
                  <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ flex: "none", color: "var(--muted)" }}>
                    <circle cx="5.5" cy="10.5" r="3" />
                    <path d="M7.8 8.2 13.5 2.5M11.2 4.8l1.8 1.8M12.8 3.2l1.2 1.2" />
                  </svg>
                ) : (
                  <AgentIcon id={id} size={15} />
                )}
                <div>
                  <b>{name}</b>
                  <span>{statusLine(id)}</span>
                </div>
              </div>
              <div className="st-v" style={{ display: "flex", alignItems: "center", gap: 6 }}>
                <button
                  type="button"
                  className="st-btn"
                  disabled={idx === 0}
                  aria-label={t("use.moveUp", { name })}
                  onClick={() => moveMeterOrder(id, -1)}
                  data-testid={`usage-meter-up-${id}`}
                >
                  ↑
                </button>
                <button
                  type="button"
                  className="st-btn"
                  disabled={idx === orderedIds.length - 1}
                  aria-label={t("use.moveDown", { name })}
                  onClick={() => moveMeterOrder(id, 1)}
                  data-testid={`usage-meter-down-${id}`}
                >
                  ↓
                </button>
                <Toggle
                  on={visible}
                  onChange={(on) => setMeterVisible(id, on)}
                  label={name}
                  testId={`usage-meter-toggle-${id}`}
                />
              </div>
            </div>
          );
        })}
      </div>

      <div className="st-gh">{t("use.setSources")}</div>
      <div className="st-grp">
        {SOURCE_PROVIDERS.map(({ id, options }) => {
          const cur: UsageSourcePref = prefs.sources[id] ?? "auto";
          const name = PROVIDER_NAME[id] ?? id;
          return (
            <div className="st-row" key={id} data-testid={`usage-source-row-${id}`}>
              <div className="st-k">
                <b>{name}</b>
                <span>{t("use.setSourceHint")}</span>
              </div>
              <div className="st-v">
                <Seg
                  label={`${name} — ${t("use.setSources")}`}
                  value={cur}
                  options={options.map((o) => ({ value: o.id, label: t(o.labelKey) }))}
                  onChange={(v) => setProviderSource(id, v as UsageSourcePref)}
                />
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
