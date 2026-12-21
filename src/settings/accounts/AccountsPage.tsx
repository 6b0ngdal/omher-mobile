// Settings › Accounts: the coding-CLI subscriptions on this computer that SESSIONS start with. One group per CLI
// found here: the CLI's own login first ("This computer"), then the ones added in omher. "+ Add account" runs the
// CLI's own sign-in with a new home folder; the browser part happens in the CLI, and omher never asks for or sees
// a token or key. Bots are not here: they are set up under Bots. Below them, the GitHub accounts Tasks › 나 reads as
// (GithubAccounts.tsx).
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import "./accounts.css";
import { useNarrow } from "../../app/narrow";
import type { AccountGroup, QuotaWatchConfig } from "../../lib/protocol";
import { getStore } from "../../state/store";
import { AgentIcon, ChevronRight, Popover } from "../../ui";
import { Ring } from "../../sidebar/Usage";
import { Seg } from "../../chat/model/Seg";
import { accountHost, type LoginStatus, type SignInEvent } from "./native";
import {
  CLI_NAME,
  SIGN_IN,
  autoSwitchOn,
  cpaUsage,
  isCpa,
  mergeRow,
  pill,
  rowSub,
  rowTitle,
  resetFirstOn,
  setAutoSwitch,
  setResetFirst as saveResetFirst,
  setSwitchAt,
  splitGroups,
  switchAt as savedSwitchAt,
  SWITCH_AT_STEPS,
  usageLines,
  type Row,
} from "./rules";
import { chooseForNewSessions, reloadAccounts, useAccounts } from "./useAccounts";
import { t, tx } from "../../i18n";
import { holdImeEnter } from "../../lib/ime";
import { GithubAccounts } from "./GithubAccounts";
import { BotPools } from "./BotPools";
import { loginLeft } from "./loginLeft";

const errText = (e: unknown) => (typeof e === "object" && e && "message" in e ? String((e as { message: unknown }).message) : String(e));
const NOTE_MS = 8000;

export function AccountsPage() {
  const narrow = useNarrow();
  const { groups, error, note, onComputer, status, versions } = useAccounts();
  const [, tick] = useState(0);
  useEffect(() => {
    void reloadAccounts();
  }, []);
  useEffect(() => {
    if (!note) return;
    const h = setTimeout(() => tick((n) => n + 1), NOTE_MS);
    return () => clearTimeout(h);
  }, [note]);
  const fresh = note && Date.now() - note.at < NOTE_MS;
  const split = groups ? splitGroups(groups, onComputer) : null;
  return (
    <div className="st-page acc" data-testid="accounts-page">
      {!narrow && <div className="st-gh st-gh0">{t("nav.accounts")}</div>}
      <p className={narrow ? "acc-lead st-gh-row" : "acc-lead"} data-testid="accounts-lead">
        {/* "Bots" opens Settings › Bots */}
        {tx(narrow ? "acc.headerShort" : "acc.headerLine", {
          bots: (
            <button
              type="button"
              className={narrow ? "acc-bots" : "acc-link"}
              onClick={() => getStore().actions.openSettings("bots")}
              data-testid="accounts-to-bots"
              aria-label={narrow ? t("acc.botLink") : undefined}
            >
              {narrow ? <><span className="acc-link">{t("set.bots")}</span><ChevronRight size={12} /></> : t("set.bots")}
            </button>
          ),
        })}
      </p>
      <ServerWatchdogSection narrow={narrow} />
      {error && <p className="st-note">{t("acc.readFailed", { error })}</p>}
      {groups === null && !error && <p className="st-note">{t("acc.loading")}</p>}
      {split?.shown.length === 0 && <p className="st-note">{t("acc.noCli")}</p>}
      {split?.shown.map((g) => (
        <CliGroup key={g.cli} g={g} status={status} version={versions[g.cli]} note={fresh && note.cli === g.cli ? note.text : null} />
      ))}
      {split && split.missing.length > 0 && (
        <p className="acc-missing" data-testid="accounts-missing">
          {t("acc.missing", { list: split.missing.join(t("list.sep")) })}
        </p>
      )}
      <BotPools groups={groups} />
      <GithubAccounts />
    </div>
  );
}

/** Wave 9: Server-resident quota watchdog toggle synced with bridge `~/.omher/quota-watch.json`. */
function ServerWatchdogSection({ narrow }: { narrow: boolean }) {
  const [cfg, setCfg] = useState<QuotaWatchConfig | null>(null);
  const [busy, setBusy] = useState(false);

  const [problem, setProblem] = useState<"read" | "write" | null>(null);
  const [attempt, retry] = useState(0);

  useEffect(() => {
    let alive = true;
    setBusy(true);
    void getStore().actions.accountsWatchGet().then(
      res => {
        if (!alive) return;
        setCfg(res);
        setProblem(null);
      },
      () => { if (alive) setProblem("read"); },
    ).finally(() => { if (alive) setBusy(false); });
    return () => { alive = false; };
  }, [attempt]);

  const update = async (patch: Partial<QuotaWatchConfig>) => {
    if (busy) return;
    setBusy(true);
    try {
      setCfg(await getStore().actions.accountsWatchSet(patch));
      void reloadAccounts();
      setProblem(null);
    } catch {
      setProblem("write");
    } finally {
      setBusy(false);
    }
  };

  const error = problem && (
    <div role="alert" className="acc-msg" data-testid="server-watchdog-error">
      {t(problem === "read" ? "acc.watchReadFailed" : "acc.watchWriteFailed")}{" "}
      <button type="button" className="st-btn" disabled={busy} onClick={() => retry(n => n + 1)}>{t("acc.reload")}</button>
    </div>
  );
  if (!cfg) return error;

  return (
    <section className="acc-watchdog" data-testid="server-watchdog-section" aria-label={t("acc.serverWatch")}>
      {error}
      <div className="acc-auto" data-testid="server-watchdog-row">
        <button
          type="button"
          role="switch"
          aria-checked={cfg.enabled}
          aria-label={t("acc.serverWatch")}
          disabled={busy}
          className="acc-switch"
          data-testid="server-watchdog-toggle"
          onClick={() => void update({ enabled: !cfg.enabled })}
        >
          <span />
        </button>
        <span className="acc-auto-t">
          <b>{t("acc.serverWatch")}</b>
          <span>{t(narrow ? "acc.serverWatchShort" : "acc.serverWatchLine")}</span>
        </span>
      </div>
      {cfg.enabled && (
        <>
          <div className="acc-auto acc-at" data-testid="server-watchdog-threshold-row">
            <span className="acc-auto-t">
              <b>{t("acc.serverWatchThreshold")}</b>
              <Seg
                small
                label={t("acc.serverWatchThreshold")}
                value={String(cfg.switch_at)}
                options={SWITCH_AT_STEPS.map((n) => ({ value: String(n), label: `${n}%` }))}
                disabled={busy}
                onChange={(v) => void update({ switch_at: Number(v) })}
                testId="server-watchdog-threshold"
              />
            </span>
          </div>
          <div className="acc-auto" data-testid="server-watchdog-notify-row">
            <button
              type="button"
              role="switch"
              aria-checked={cfg.notify_reset}
              aria-label={t("acc.serverWatchNotify")}
              disabled={busy}
              className="acc-switch"
              data-testid="server-watchdog-notify"
              onClick={() => void update({ notify_reset: !cfg.notify_reset })}
            >
              <span />
            </button>
            <span className="acc-auto-t">
              <b>{t("acc.serverWatchNotify")}</b>
            </span>
          </div>
        </>
      )}
    </section>
  );
}

/** "Login: 12 days left" under the subtitle, red within three days; nothing when the CLI did not say. */
function LoginLeftLine({ at, now }: { at: string | null; now: number }) {
  const left = loginLeft(at, now);
  if (!left) return null;
  return (
    <span className={`acc-sub acc-left${left.soon ? " soon" : ""}`} data-testid="account-login-left" data-soon={left.soon}>
      {left.text}
    </span>
  );
}

/** "This computer · Max 20x · 5-hour limit: 62% used": source, plan (its own test id), then the first usage line. */
function SubLine({ src, plan, usage }: { src: string; plan: string; usage?: string }) {
  return (
    <span className="acc-sub">
      {src}
      {plan && (
        <>
          {src && " · "}
          <span className="acc-plan" data-testid="account-plan">
            {plan}
          </span>
        </>
      )}
      {usage && (
        <>
          {(src || plan) && " · "}
          {usage}
        </>
      )}
    </span>
  );
}

function RowMenu({ items, label }: { items: { label: string; on: () => void; disabled?: boolean; danger?: boolean }[]; label: string }) {
  const [open, setOpen] = useState(false);
  return (
    <span className="acc-menu">
      <button type="button" className="acc-dots" aria-label={label} aria-expanded={open} onClick={() => setOpen((v) => !v)} data-testid="account-menu">
        ⋯
      </button>
      <Popover open={open} onClose={() => setOpen(false)} width={184} label={label} className="acc-pop">
        {items.map((it) => (
          <button
            key={it.label}
            type="button"
            className={`acc-mi${it.danger ? " danger" : ""}`}
            disabled={it.disabled}
            onClick={() => {
              setOpen(false);
              it.on();
            }}
          >
            {it.label}
          </button>
        ))}
      </Popover>
    </span>
  );
}

type SignIn = { line: string; ending: boolean };
type LoginAttempt = { cancel: () => void };

function CliGroup({ g, status, version, note }: { g: AccountGroup; status: Record<string, LoginStatus>; version?: string; note: string | null }) {
  const s = getStore().actions;
  const host = accountHost();
  const [auto, setAuto] = useState(() => autoSwitchOn(g.cli));
  const [resetFirst, setResetFirst] = useState(() => resetFirstOn(g.cli));
  const [switchAt, setSwitchAtState] = useState(() => savedSwitchAt(g.cli));
  const [adding, setAdding] = useState(false);
  const [label, setLabel] = useState("");
  const [signIn, setSignIn] = useState<SignIn | null>(null);
  const [renaming, setRenaming] = useState<Row | null>(null);
  const [confirm, setConfirm] = useState<Row | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const live = useRef<LoginAttempt | null>(null);
  useLayoutEffect(() => () => {
    const attempt = live.current;
    live.current = null;
    attempt?.cancel();
  }, []);

  const rows = g.accounts.map((a) => mergeRow(a, status[`${g.cli}:${a.id}`], g.cli));
  const cpaRows = rows.filter(isCpa).length;
  const now = Date.now() / 1000;
  const canAdd = SIGN_IN[g.cli] === "run" && host.canSignIn;

  const run = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
      setMsg(null);
      await reloadAccounts();
    } catch (e) {
      setMsg(errText(e));
    }
  };

  const start = async () => {
    if (live.current) return;
    let cancelled = false;
    let ending = false;
    let login: number | null = null;
    const active = () => live.current === attempt;
    const stop = async (handle: number) => {
      try {
        await host.cancel(handle);
        // Only Exit confirms the CLI can no longer write the new account.
      } catch {
        if (!active() || ending) return;
        cancelled = false;
        setSignIn({ line: "", ending: false });
        setMsg(t("acc.cancelFailed"));
      }
    };
    const attempt: LoginAttempt = {
      cancel() {
        if (cancelled || ending) return;
        cancelled = true;
        if (active()) setSignIn({ line: "", ending: true });
        if (login !== null) void stop(login);
      },
    };
    live.current = attempt;
    setMsg(null);
    setSignIn({ line: "", ending: false });

    const done = (message: string | null) => {
      if (!active()) return;
      live.current = null;
      setSignIn(null);
      setMsg(message);
    };
    let id: string;
    let record: string | undefined;
    try {
      const added = await s.addAccount(g.cli, label);
      id = added.id;
      record = added.record_version;
    } catch (e) {
      done(errText(e));
      return;
    }
    if (active()) {
      setAdding(false);
      setLabel("");
    }
    const finish = async (notStarted = false, failed = false) => {
      if (ending) return;
      ending = true;
      if (active()) setSignIn({ line: "", ending: true });
      try {
        const status = notStarted ? { logged_in: false } : await host.status(g.cli, id);
        if (!status || (!record && !status.logged_in)) done(t("acc.loginUnknown"));
        else if (status.logged_in) done(cancelled ? t("acc.loginCompleted") : null);
        else {
          await s.discardAccount(g.cli, id, record);
          done(t(failed ? "acc.loginUnknown" : "acc.cancelled"));
        }
      } catch {
        done(t("acc.loginUnknown"));
      } finally {
        void reloadAccounts();
      }
    };
    if (cancelled) return finish(true);
    const onEvent = (e: SignInEvent) => {
      if (e.kind === "exit") void finish();
      else if (active() && !ending && !cancelled) setSignIn({ line: e.text, ending: false });
    };
    try {
      login = await host.signIn(g.cli, id, onEvent);
      if (cancelled && !ending) void stop(login);
    } catch {
      await finish(false, true);
    }
  };

  // CLIProxyAPI's logins are listed, never switched to: they do not count towards auto-switch
  const signedIn = rows.filter((r) => r.signedIn && !isCpa(r)).length;
  return (
    <section className="acc-g" data-testid={`accounts-${g.cli}`}>
      <div className="acc-gh">
        <span className="acc-gh-i">
          <AgentIcon id={g.cli} size={16} />
        </span>
        <b>{CLI_NAME[g.cli]}</b>
        {version && (
          <span className="acc-ver" data-testid={`cli-version-${g.cli}`}>
            {version}
          </span>
        )}
      </div>
      {note && (
        <div className="acc-toast" role="status" data-testid="accounts-toast">
          {note}
        </div>
      )}
      <div className="st-grp">
        {rows.map((r, i) => {
          const cpa = isCpa(r);
          const inUse = !cpa && r.id === g.active && r.signedIn;
          const rawLines = cpa ? [cpaUsage()] : usageLines(r.usage, now);
          const p = pill(r, inUse, now, rows.length - cpaRows);
          const lines = p ? rawLines.filter((ln) => ln !== p && !ln.endsWith(`: ${p}`)) : rawLines;
          const usageText = lines.slice(0, 2).join(" · ") || undefined;
          return (
            <div className="acc-row" key={r.id} data-testid="account-row" data-id={r.id} data-state={r.state} data-in-use={inUse}
              data-source={r.source ?? (r.id === "default" ? "cli" : "omher")}>
              <span className="acc-ring" title={rawLines.join("\n") || undefined} data-testid="account-usage">
                {r.usage && <Ring p={r.usage} />}
                <AgentIcon id={g.cli} size={16} />
              </span>
              {renaming?.id === r.id && renaming.record_version === r.record_version ? (
                <RenameField
                  initial={r.label}
                  onDone={(text) => {
                    setRenaming(null);
                    if (text !== null) void run(() => s.labelAccount(g.cli, r.id, text, renaming.record_version));
                  }}
                />
              ) : (
                <span className="acc-who" data-testid="account-name">
                  <span className="acc-n">{rowTitle(r, i)}</span>
                  <SubLine src={rowSub({ ...r, plan: "" })} plan={r.plan} usage={usageText} />
                  <LoginLeftLine at={r.loginExpiresAt} now={now * 1000} />
                </span>
              )}
              {p && !cpa ? (
                <span className={`acc-pill${inUse && r.state !== "limited" ? " use" : ""}${r.signedIn ? "" : " out"}${r.state === "limited" ? " lim" : ""}`} data-testid="account-pill">
                  {p}
                </span>
              ) : (
                <span />
              )}
              {cpa ? (
                <span />
              ) : (
                <RowMenu
                  label={t("acc.actionsFor", { name: rowTitle(r, i) })}
                  items={[
                    { label: t("acc.useForNew"), on: () => void run(() => chooseForNewSessions(g, r.id)), disabled: inUse || !r.signedIn },
                    { label: r.label ? t("acc.rename") : t("acc.addName"), on: () => setRenaming(r) },
                    ...(r.id === "default" ? [] : [{ label: t("acc.remove"), on: () => setConfirm(r), danger: true }]),
                  ]}
                />
              )}
            </div>
          );
        })}
        {signIn && (
          <div className="acc-signin" role="status" data-testid="signin-panel">
            <span className="acc-spin" aria-hidden="true" />
            <span className="acc-signin-t">
              <b>{signIn.ending ? t("acc.checking") : t("acc.finishIn", { cli: CLI_NAME[g.cli] })}</b>
              <span className="acc-sub" data-testid="signin-lines">
                {signIn.line || (signIn.ending ? "" : t("acc.starting"))}
              </span>
            </span>
            <button
              type="button"
              className="st-btn"
              disabled={signIn.ending}
              onClick={() => live.current?.cancel()}
              data-testid="signin-cancel"
            >
              {t("acc.cancel")}
            </button>
          </div>
        )}
      </div>
      {signedIn > 1 && g.server_auto && (
        <p className="st-note" data-testid={`server-controls-${g.cli}`}>{t("acc.serverControls")}</p>
      )}
      {signedIn > 1 && !g.server_auto && (
        <div className="acc-auto" data-testid={`autoswitch-row-${g.cli}`}>
          <button
            type="button"
            role="switch"
            aria-checked={auto}
            aria-label={t("acc.autoSwitchOf", { cli: CLI_NAME[g.cli] })}
            className="acc-switch"
            data-testid={`autoswitch-${g.cli}`}
            onClick={() => {
              setAutoSwitch(g.cli, !auto);
              setAuto(autoSwitchOn(g.cli));
            }}
          >
            <span />
          </button>
          <span className="acc-auto-t">
            <b>{t("acc.autoSwitch")}</b>
            <span>{t("acc.autoSwitchLine")}</span>
          </span>
        </div>
      )}
      {signedIn > 1 && !g.server_auto && (
        <div className={`acc-auto acc-at${auto ? "" : " off"}`} data-testid={`switchat-row-${g.cli}`}>
          <span className="acc-auto-t">
            <b>{t("acc.switchAt")}</b>
            <span>{t("acc.switchAtLine")}</span>
            <Seg
              small
              label={t("acc.switchAtOf", { cli: CLI_NAME[g.cli] })}
              value={String(switchAt)}
              options={SWITCH_AT_STEPS.map((n) => ({ value: String(n), label: `${n}%` }))}
              disabled={!auto}
              onChange={(v) => {
                setSwitchAt(g.cli, Number(v));
                setSwitchAtState(Number(v));
              }}
              testId={`switchat-${g.cli}`}
            />
          </span>
        </div>
      )}
      {signedIn > 1 && !g.server_auto && (
        <div className={`acc-auto${auto ? "" : " off"}`} data-testid={`resetfirst-row-${g.cli}`}>
          <button
            type="button"
            role="switch"
            aria-checked={auto && resetFirst}
            aria-disabled={!auto}
            disabled={!auto}
            aria-label={t("acc.resetFirstOf", { cli: CLI_NAME[g.cli] })}
            className="acc-switch"
            data-testid={`resetfirst-${g.cli}`}
            onClick={() => {
              saveResetFirst(g.cli, !resetFirst);
              setResetFirst(!resetFirst);
            }}
          >
            <span />
          </button>
          <span className="acc-auto-t">
            <b>{t("acc.resetFirst")}</b>
            <span>{t("acc.resetFirstLine")}</span>
          </span>
        </div>
      )}
      {g.also && (
        <p className="acc-also" data-testid="accounts-also">
          {g.also.accounts === 1 ? t("acc.also1", { name: g.also.name }) : t("acc.alsoN", { n: g.also.accounts, name: g.also.name })}
          {cpaRows > 0 && t("acc.alsoCpa")}
        </p>
      )}
      {msg && (
        <p className="acc-msg" role="status" data-testid="accounts-msg">
          {msg}
        </p>
      )}
      {confirm && (
        <div className="acc-confirm" role="alertdialog" aria-label={t("acc.removeAccount")} data-testid="remove-confirm">
          <span>{tx("acc.removeConfirm", { name: <b>{rowTitle(confirm, g.accounts.findIndex((a) => a.id === confirm.id))}</b> })}</span>
          <button type="button" className="st-btn danger" onClick={() => void run(() => s.removeAccount(g.cli, confirm.id, confirm.record_version)).then(() => setConfirm(null))}>
            {t("acc.removeBtn")}
          </button>
          <button type="button" className="st-btn" onClick={() => setConfirm(null)}>
            {t("acc.cancel")}
          </button>
        </div>
      )}
      {!canAdd && SIGN_IN[g.cli] === "session" && (
        <div className="acc-foot">
          <button
            type="button"
            className="acc-addbtn"
            disabled
            title={t("acc.addSoonTip", { cli: CLI_NAME[g.cli] })}
            data-testid={`add-account-${g.cli}`}
          >
            {t("acc.add")} <span className="nav-soon">{t("acc.soon")}</span>
          </button>
        </div>
      )}
      {canAdd && !signIn && (
        <div className="acc-foot">
          {adding ? (
            <form
              className="acc-add"
              onKeyDown={holdImeEnter}
              onSubmit={(e) => {
                e.preventDefault();
                void start();
              }}
            >
              <input
                autoFocus
                placeholder={t("acc.namePh")}
                aria-label={t("acc.name")}
                maxLength={40}
                value={label}
                onChange={(e) => setLabel(e.target.value)}
                data-testid={`add-label-${g.cli}`}
              />
              <button type="submit" className="st-btn primary" data-testid={`add-confirm-${g.cli}`}>
                {t("acc.signIn")}
              </button>
              <button type="button" className="st-btn" onClick={() => setAdding(false)}>
                {t("acc.cancel")}
              </button>
            </form>
          ) : (
            <button type="button" className="acc-addbtn" onClick={() => setAdding(true)} data-testid={`add-account-${g.cli}`}>
              {t("acc.add")}
            </button>
          )}
        </div>
      )}
    </section>
  );
}

function RenameField({ initial, onDone }: { initial: string; onDone: (text: string | null) => void }) {
  const [v, setV] = useState(initial);
  return (
    <form
      className="acc-rename"
      onKeyDown={holdImeEnter}
      onSubmit={(e) => {
        e.preventDefault();
        onDone(v.trim());
      }}
    >
      <input
        autoFocus
        aria-label={t("acc.name")}
        placeholder={t("acc.renamePh")}
        maxLength={40}
        value={v}
        onChange={(e) => setV(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.stopPropagation();
            onDone(null);
          }
        }}
        data-testid="rename-input"
      />
    </form>
  );
}
