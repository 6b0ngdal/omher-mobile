// Settings › Providers: one compact row per provider (mark, name, slug, "in use", model count). A row opens
// inline to its models grouped by vendor, one vendor per line; only the provider in use starts open, with
// its current model first. A long list scrolls inside a ~320px box under its filter. Keys are Hermes': "Add key" opens the system terminal running
// `hermes auth add <provider> --type api-key` (BOUNDARY rule 23); omher never sees the key.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ModelOptions, ModelProvider } from "../../lib/protocol";
import { PROFILE_NAME } from "../../addbot/templates";
import { useStore, type Actions } from "../../state/store";
import { ChevronRight, Popover } from "../../ui";
import { ProviderMark } from "./ProviderMark";
import { PROVIDER_ID, authCommand, authHost, keyProviders } from "./authHost";
import { countLabel, filterGroups, groupModels } from "./group";
import { t, tx } from "../../i18n";
import { useNarrow } from "../../app/narrow";
import { phonePage, serverLabel, useServerMode } from "../../app/remote";

/** More models than this get a filter box. */
const FILTER_AT = 20;
const SETUP_CMD = "hermes auth add <provider>";

type KeyNote =
  | { provider: string; state: "opening" | "opened" | "manual" }
  | { provider: string; state: "error"; error: string };

export function ProvidersPage() {
  const s = useStore();
  const server = useServerMode();
  const narrow = useNarrow();
  const bot = s.bots.find((b) => b.name === s.selectedBot);
  const remote = server.mode === "remote";
  const machine = bot?.host?.label || serverLabel(server) || t(remote || phonePage() ? "remote.server" : "cu.thisComputer");
  const unavailable = s.conn !== "open" ? t("files.disconnected") : !bot ? t("hand.chooseAgain") : bot.status === "offline" ? t("bot.offline") : null;
  const local = !!bot && !remote && !bot.host && PROFILE_NAME.test(bot.name);
  return (
    <div className="st-page" role="region" aria-label={t("set.providers")}>
      {!narrow && <div className="st-gh st-gh0">{t("set.providers")}</div>}
      {bot && (
        <p className="st-note" style={{ overflowWrap: "anywhere" }} data-testid="providers-target">
          {machine} · {t("pn.profile", { name: bot.host ? bot.name.slice(bot.host.peer.length + 1) : bot.name })}
        </p>
      )}
      {bot?.host ? (
        <p className="st-note">{t("pv.keysOnHost", { computer: machine })}</p>
      ) : remote ? (
        <p className="st-note pv-setup" data-testid="providers-on-server">
          {tx("remote.authOnServer", { cmd: <code>{SETUP_CMD}</code> })}
        </p>
      ) : local && !unavailable && !phonePage() ? (
        <p className="st-note pv-setup" data-testid="providers-setup">
          {tx("pv.setup", { cmd: <code>{SETUP_CMD}</code> })}
        </p>
      ) : null}
      {!bot || unavailable ? (
        <div className="st-grp pv-list" data-testid="providers-list">
          <div className="pv-empty" role="status">{unavailable}</div>
        </div>
      ) : (
        <Catalog
          key={JSON.stringify([server.mode, server.host, bot.host?.peer, bot.name])}
          name={bot.name}
          options={s.models[bot.name]}
          loadModels={s.loadModels}
          canAdd={local}
        />
      )}
    </div>
  );
}

function Catalog({ name, options, loadModels, canAdd }: {
  name: string;
  options?: ModelOptions;
  loadModels: Actions["loadModels"];
  canAdd: boolean;
}) {
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [key, setKey] = useState<KeyNote | null>(null);
  const [load, setLoad] = useState<"loading" | Awaited<ReturnType<Actions["loadModels"]>>>("loading");
  const latest = useRef(0);
  const refresh = useCallback(async () => {
    const seq = ++latest.current;
    const result = await loadModels(name);
    if (seq === latest.current) setLoad(result);
  }, [loadModels, name]);

  useEffect(() => {
    void refresh();
    const again = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    window.addEventListener("focus", again);
    document.addEventListener("visibilitychange", again);
    return () => {
      window.removeEventListener("focus", again);
      document.removeEventListener("visibilitychange", again);
    };
  }, [refresh]);

  const opts = load === "loaded" ? options : undefined;
  const opening = key?.state === "opening";
  const addKey = async (provider: string) => {
    if (!canAdd || !opts || opening || !PROVIDER_ID.test(provider)) return;
    const host = phonePage() ? null : authHost();
    if (!host) {
      setKey({ provider, state: "manual" });
      return;
    }
    setKey({ provider, state: "opening" });
    try {
      await host.open(provider, name);
      setKey({ provider, state: "opened" });
    } catch (e) {
      setKey({ provider, state: "error", error: e instanceof Error ? e.message : String(e) });
    }
  };

  return (
    <>
      <div className="st-grp pv-list" data-testid="providers-list">
        {load === "loading" ? (
          <div className="pv-empty" role="status">{t("pv.loading")}</div>
        ) : !opts ? (
          <div className="st-row" role="alert" data-testid="providers-load-error">
            {t(load === "superseded" ? "pv.interrupted" : "pv.loadFailed")}
            <button type="button" className="st-btn" data-testid="providers-retry" onClick={() => {
              setLoad("loading");
              void refresh();
            }}>
              {t("gate.tryAgain")}
            </button>
          </div>
        ) : !opts.providers.length ? (
          <div className="pv-empty">{t("pv.empty")}</div>
        ) : (
          opts.providers.map((p) => (
            <ProviderItem
              key={p.slug}
              p={p}
              opts={opts}
              bot={name}
              open={open[p.slug] ?? p.slug === opts.current.provider}
              onToggle={(v) => setOpen((o) => ({ ...o, [p.slug]: v }))}
              onAddKey={canAdd ? addKey : undefined}
              opening={opening}
            />
          ))
        )}
      </div>
      {canAdd && opts && <AddKey slugs={opts.providers.map((p) => p.slug)} onPick={addKey} disabled={opening} />}
      {key && canAdd && opts && <CommandNote key={key.provider} note={key} bot={name} />}
    </>
  );
}

function CommandNote({ note, bot }: { note: KeyNote; bot: string }) {
  const [copy, setCopy] = useState<"idle" | "copying" | "copied" | "denied">("idle");
  const command = authCommand(note.provider, bot);
  const cmd = <code style={{ fontSize: "inherit" }}>{command}</code>;
  const copyCommand = async () => {
    setCopy("copying");
    try {
      await navigator.clipboard.writeText(command);
      setCopy("copied");
    } catch {
      setCopy("denied");
    }
  };
  return (
    <div className="st-note pv-setup pv-keynote" style={{ overflowWrap: "anywhere" }}>
      <span data-testid="providers-key-note" role={note.state === "error" ? "alert" : "status"}>
        {note.state === "opening" && t("pv.opening")}
        {note.state === "opened" && tx("pv.opened", { cmd })}
        {note.state === "manual" && tx(phonePage() ? "pv.manualServer" : "pv.manual", { cmd })}
        {note.state === "error" && tx("pv.openFailed", { error: note.error, cmd })}
      </span>
      {note.state !== "opening" && (
        <button type="button" className="pv-copy" aria-label={t(copy === "copied" ? "pv.copied" : "pv.copyCmd")}
          disabled={copy === "copying"} data-testid="providers-copy" onClick={() => void copyCommand()}>
          {copy === "copied" ? t("pv.copied") : t("pv.copy")}
        </button>
      )}
      {copy === "denied" && <span role="alert" data-testid="providers-copy-error">{t("files.copyFailed")}</span>}
    </div>
  );
}

/** The quiet "+ Add key" row under the list: a menu of Hermes provider ids. */
function AddKey({ slugs, onPick, disabled }: { slugs: string[]; disabled: boolean; onPick: (provider: string) => void }) {
  const [open, setOpen] = useState(false);
  const ids = keyProviders(slugs);
  return (
    <div className="pv-add">
      <button
        type="button"
        className="pv-add-btn"
        disabled={disabled}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        data-testid="providers-add-key"
      >
        <span aria-hidden="true">+</span> {t("pv.addKey")}
      </button>
      <Popover open={open} onClose={() => setOpen(false)} align="left" width={208} label={t("pv.addKeyFor")} className="pv-menu">
        <div className="pv-menu-h">{t("pv.addApiKeyFor")}</div>
        <div role="menu" data-testid="providers-key-menu">
          {ids.map((id) => (
            <button
              key={id}
              type="button"
              role="menuitem"
              className="pv-menu-i"
              onClick={() => {
                setOpen(false);
                onPick(id);
              }}
              data-testid={`providers-key-${id}`}
            >
              <span className="pv-mark">
                <ProviderMark names={[id]} size={12} />
              </span>
              <code>{id}</code>
            </button>
          ))}
        </div>
      </Popover>
    </div>
  );
}

function ProviderItem({
  p,
  opts,
  bot,
  open,
  onToggle,
  onAddKey,
  opening,
}: {
  p: ModelProvider;
  opts: ModelOptions;
  bot: string;
  opening: boolean;
  open: boolean;
  onToggle: (open: boolean) => void;
  /** Absent on a server: no Add key on a provider row. */
  onAddKey?: (provider: string) => void;
}) {
  const inUse = p.slug === opts.current.provider;
  const bodyId = `pv-models-${p.slug}`;
  return (
    <div className={`pv-item${open ? " open" : ""}`}>
      <div className="pv-head">
        <button
          type="button"
          className="pv-row"
          aria-expanded={open}
          aria-controls={bodyId}
          onClick={() => onToggle(!open)}
          data-testid={`provider-row-${p.slug}`}
        >
          <span className="pv-mark">
            <ProviderMark names={[p.slug, p.name]} />
          </span>
          <span className="pv-name" title={p.name}>
            {p.name}
          </span>
          <code className="pv-slug" title={p.slug}>
            {p.slug}
          </code>
          {inUse && <small className="st-tag pv-use">{t("pv.inUse")}</small>}
          <span className="pv-count">{countLabel(p.models.length)}</span>
          <span className="pv-chev" aria-hidden="true">
            <ChevronRight size={9} />
          </span>
        </button>
        {onAddKey && PROVIDER_ID.test(p.slug) && (
          <button
            type="button"
            className="pv-key"
            disabled={opening}
            aria-label={t("pv.addApiKey", { name: p.name })}
            title={authCommand(p.slug, bot)}
            onClick={() => onAddKey(p.slug)}
            data-testid={`provider-key-${p.slug}`}
          >
            {t("pv.addKey")}
          </button>
        )}
      </div>
      {open && <ProviderModels id={bodyId} p={p} current={inUse ? opts.current.model : undefined} />}
    </div>
  );
}

function ProviderModels({ id, p, current }: { id: string; p: ModelProvider; current?: string }) {
  const [q, setQ] = useState("");
  const groups = useMemo(() => groupModels(p.models, current), [p.models, current]);
  const shown = filterGroups(groups, q);
  return (
    <div className="pv-body" id={id} data-testid={`provider-models-${p.slug}`}>
      {p.models.length > FILTER_AT && (
        <input
          type="search"
          className="pv-q"
          placeholder={t("pv.filter", { n: p.models.length })}
          aria-label={t("pv.filterOf", { name: p.name })}
          value={q}
          onChange={(e) => setQ(e.target.value)}
          data-testid={`provider-filter-${p.slug}`}
        />
      )}
      {p.models.length === 0 && <div className="pv-none">{t("pv.noModels")}</div>}
      {q.trim() && shown.length === 0 && <div className="pv-none">{t("pv.noMatch", { q: q.trim() })}</div>}
      <div className="pv-scroll" data-testid={`provider-scroll-${p.slug}`}>
        {shown.map((g) => (
          <div className="pv-g" key={g.vendor || "-"} data-testid="provider-group">
            {g.vendor ? (
              <span className="pv-v" title={g.vendor}>
                <span className="pv-vi">
                  <ProviderMark names={[g.vendor]} size={11} />
                </span>
                <span>{g.vendor}</span>
              </span>
            ) : null}
            <span className="pv-ms">
              {g.models.map((e) => (
                <span
                  key={e.id}
                  className={`pv-m${e.id === current ? " on" : ""}`}
                  title={e.id === current ? `${e.id} · ${t("pv.inUse")}` : e.id}
                  data-testid="provider-model"
                  data-id={e.id}
                >
                  {e.id === current && (
                    <svg className="pv-on" width="9" height="9" viewBox="0 0 12 12" aria-label={t("pv.inUse")} role="img">
                      <path d="M2.5 6.5l2.3 2.3L9.5 3.8" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
                    </svg>
                  )}
                  <span className="pv-mn">{e.name}</span>
                  {e.tag && <small className="pv-sfx">{e.tag}</small>}
                </span>
              ))}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}
