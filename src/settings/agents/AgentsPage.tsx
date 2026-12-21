// Settings › Agents: the agents SESSIONS offers, read-only, with their tier and whether each is installed; then the
// person's own Agent Client Protocol agents, which they add and remove here. Nothing is saved from the form: Save
// opens a confirm card that shows the exact command omher will run (the shell resolves it now), with Cancel focused.
// Only Add asks the shell to write the entry (src-tauri/src/custom_agents.rs). Removing asks once, then
// each open session of that agent ends. "Ask the bot" only puts a request in the current bot's composer; the bot's
// reply can hold a draft whose chip opens this same card (AgentConfirmCard).
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { useBackLayer } from "../../app/backLayers";
import { useNarrow } from "../../app/narrow";
import "./agents.css";
import { AgentMark } from "../../sessions/AgentMark";
import { agentLabel } from "../../sessions/agents";
import { getHost } from "../../sessions/host";
import { getSessions, useSessions } from "../../sessions/sessions";
import { agentsPageModel, cardCommand, EMPTY_FORM, whyOf, whyText, type CustomForm, type CustomList, type CustomPreview, type Tier } from "../../sessions/custom";
import { t, tx, type Key } from "../../i18n";
import { composing, holdImeEnter } from "../../lib/ime";
import { getStore } from "../../state/store";
import { AgentsCatalog } from "../AgentsCatalog";

const TIER: Record<Tier, Key> = { main: "ag.tierMain", acp: "ag.tierAcp", builtin: "ag.tierBuiltin" };

type Draft =
  | { step: "edit"; form: CustomForm; error?: string }
  | { step: "preview"; form: CustomForm }
  | { step: "confirm"; form: CustomForm; card: CustomPreview };

type Removal = { id: string; label: string; snapshot: CustomList; kind: "broken" | "duplicates" | "agent" };
const REMOVE_PROMPT: Record<Removal["kind"], Key> = {
  broken: "ag.removeBroken", duplicates: "ag.removeDuplicates", agent: "ag.removeConfirm",
};

function removalTarget(list: CustomList, id: string) {
  return JSON.stringify([list.agents.find(a => a.id === id), list.broken.filter(b => b.id === id)]);
}

// Writes outlive Settings. Keep the failed form in memory only, separate from a newly opened draft.
type Writes = { pending: CustomForm | null; failed: CustomForm | null; deleting: boolean; revision: number };
let writes: Writes = { pending: null, failed: null, deleting: false, revision: 0 };
const listeners = new Set<() => void>();
function subscribeWrites(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
function updateWrites(change: Partial<Writes>) {
  writes = { ...writes, ...change };
  for (const listener of listeners) listener();
}

export function AgentsPage() {
  const ss = useSessions();
  const narrow = useNarrow();
  const { pending, failed, deleting, revision } = useSyncExternalStore(subscribeWrites, () => writes, () => writes);
  const [custom, setCustom] = useState<CustomList | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [issue, setIssue] = useState("");
  const [removing, setRemoving] = useState<Removal | null>(null);
  const saveButton = useRef<HTMLButtonElement>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  const form = draft?.form;
  const card = draft && "card" in draft ? draft.card : null;
  const busy = deleting || draft?.step === "preview" || !!pending;
  const err = (draft?.step === "edit" && draft.error) || issue;

  useEffect(() => {
    if (ss.agents === null) void getSessions().loadAgents();
  }, [ss.agents]);

  // A confirmed change must reach a reopened page even if the session picker fails to refresh.
  useEffect(() => {
    let current = true;
    void getHost().customList().then(
      list => { if (current) setCustom(list); },
      error => { if (current) setIssue(whyText(error)); },
    );
    return () => { current = false; };
  }, [revision]);

  const reviewing = useRef(false);
  useLayoutEffect(() => {
    if (reviewing.current && !card) (form ? saveButton : addButton).current?.focus();
    reviewing.current = !!card;
  }, [card, form]);

  const m = agentsPageModel(ss.agents, custom);

  const preview = async () => {
    if (draft?.step !== "edit" || busy) return;
    const { form } = draft;
    const request: Draft = { step: "preview", form };
    setDraft(request);
    try {
      const result = await getHost().customPreview(form.label, form.program, form.args, form.install);
      setDraft(current => current === request ? { step: "confirm", form, card: result } : current);
    } catch (e) {
      setDraft(current => current === request ? { step: "edit", form, error: whyText(e) } : current);
    }
  };

  const add = async () => {
    if (draft?.step !== "confirm" || !card || writes.pending || writes.deleting) return;
    updateWrites({ pending: draft.form });
    try {
      await getHost().customConfirm(card);
    } catch (e) {
      updateWrites({ pending: null, failed: saveButton.current ? writes.failed : draft.form });
      setDraft({ step: "edit", form: draft.form, error: whyText(e) });
      return;
    }
    updateWrites({ pending: null, revision: writes.revision + 1 });
    setDraft(null);
    setIssue("");
    await getSessions().loadAgents();
  };

  const askRemove = (id: string, label: string) => {
    if (!custom) return;
    const valid = custom.agents.some(a => a.id === id && a.acp?.custom);
    const duplicate = custom.broken.some(b => b.id === id);
    const kind = !valid ? "broken" : duplicate ? "duplicates" : "agent";
    setRemoving({ id, label, snapshot: custom, kind });
  };

  const remove = async () => {
    if (!removing || busy || writes.deleting || writes.pending) return;
    updateWrites({ deleting: true });
    setIssue("");
    try {
      const fresh = await getHost().customList();
      const shown = removing.snapshot;
      if (!shown.revision || fresh.revision !== shown.revision ||
          removalTarget(fresh, removing.id) !== removalTarget(shown, removing.id)) {
        throw new Error("why:changed");
      }
      await getHost().customRemove(removing.id, shown.revision);
      updateWrites({ revision: writes.revision + 1 });
      setRemoving(null);
      if (removing.kind === "broken") await getSessions().loadAgents();
      else await getSessions().endAgent(removing.id);
    } catch (e) {
      if (whyOf(e) === "changed") {
        setRemoving(null);
        setIssue(t("ag.removeChanged"));
        updateWrites({ revision: writes.revision + 1 });
        await getSessions().loadAgents();
      } else {
        setIssue(whyText(e));
      }
    } finally {
      updateWrites({ deleting: false });
    }
  };

  const field = (k: keyof CustomForm, label: Key, hint: Key, placeholder: string, mono = false) => (
    <div className="st-row">
      <label className="st-k" htmlFor={`ag-${k}`}>
        <b>{t(label)}</b>
        <span>{t(hint)}</span>
      </label>
      <div className="st-v">
        <input
          id={`ag-${k}`}
          className={`ag-in${mono ? " mono" : ""}`}
          value={form?.[k] ?? ""}
          placeholder={placeholder}
          spellCheck={false}
          autoComplete="off"
          autoCapitalize="off"
          onChange={e => form && !card && setDraft({ step: "edit", form: { ...form, [k]: e.target.value } })}
          data-testid={`agent-form-${k}`}
        />
      </div>
    </div>
  );

  return (
    <div className="st-page" data-testid="agents-page">
      <div className="st-gh st-gh0">{t("ag.offered")}</div>
      <div className="st-grp" data-testid="agents-builtins">
        {m.builtins.map((a) => (
          <div key={a.id} className="st-row ag-row" data-testid={`agents-row-${a.id}`}>
            <div className="st-k st-kt">
              <b className="st-kt">
                <AgentMark agent={a.id} size={16} />
                {narrow ? agentLabel(a.id, ss.agents, true) : a.label}
              </b>
            </div>
            <div className="st-v ag-meta">
              <span className={`ag-tier ${a.tier}`} data-testid={`agents-tier-${a.id}`}>
                {t(TIER[a.tier])}
              </span>
              <span className={`ag-state${a.installed ? " on" : ""}`}>{a.installed ? t("ag.installed") : t("ag.notInstalled")}</span>
            </div>
          </div>
        ))}
        {ss.agents === null && <div className="st-row ag-empty">{t("ss.lookingAgents")}</div>}
      </div>

      <div className="st-gh">{t("ag.catalog")}</div>
      <p className="st-note">{t("ag.catalogHint")}</p>
      <div className="st-grp">
        <AgentsCatalog hostAgents={ss.agents} />
      </div>

      <div className="st-gh">{t("ag.yours")}</div>
      <p className="st-note">{t("ag.yoursHint")}</p>
      <div className="st-grp" data-testid="agents-mine">
        {m.mine.map((a) => (
          <div key={a.id} className="st-row ag-row" data-testid={`agents-mine-${a.id}`}>
            <div className="st-k">
              <b className="st-kt">
                <AgentMark agent={a.id} size={16} />
                {a.label}
              </b>
              <span className="ag-cmd" title={a.command}>
                {a.command}
              </span>
              {!a.found && <span className="ag-quiet">{t("ag.notFound", { program: a.program })}</span>}
            </div>
            <div className="st-v">
              <button type="button" className="st-btn" disabled={busy} onClick={() => askRemove(a.id, a.label)} data-testid={`agents-remove-${a.id}`}>
                {t("ag.remove")}
              </button>
            </div>
          </div>
        ))}
        {m.broken.map((b, i) => (
          <div key={`broken-${i}`} className="st-row ag-row" data-testid={`agents-broken-${b.id || i}`}>
            <div className="st-k">
              <b>{b.id ? t("ag.brokenNamed", { id: b.id }) : t("ag.broken")}</b>
              <span>{whyText(`why:${b.why}`)}</span>
            </div>
            {b.id && !m.mine.some(a => a.id === b.id) && m.broken.findIndex(row => row.id === b.id) === i && (
              <div className="st-v">
                <button type="button" className="st-btn" disabled={busy} onClick={() => askRemove(b.id, b.id)} data-testid={`agents-remove-${b.id}`}>
                  {t("ag.remove")}
                </button>
              </div>
            )}
          </div>
        ))}
        {custom && m.mine.length === 0 && m.broken.length === 0 && !form && <div className="st-row ag-empty">{t("ag.none")}</div>}
        {!form && (
          <div className="st-row ag-addrow">
            <button type="button" className="st-btn" ref={addButton} disabled={deleting} onClick={() => setDraft({ step: "edit", form: EMPTY_FORM })} data-testid="agents-add">
              {t("ag.add")}
            </button>
            {/* the bot drafts one: the request lands in the current bot's composer, nothing is sent */}
            <button type="button" className="st-btn" title={t("graph.prefill")} onClick={() => getStore().actions.prefill(t("ag.askText"))} data-testid="agents-ask-bot">
              {t("ag.ask")}
            </button>
          </div>
        )}
      </div>

      {pending && !card && <p className="st-note" role="status">{t("ag.saving", { name: pending.label })}</p>}
      {failed && (
        <div className="ag-confirm" role="alert">
          <span>{t("ag.addUnconfirmed", { name: failed.label })}</span>
          {!form && <button type="button" className="st-btn" onClick={() => {
            setDraft({ step: "edit", form: failed });
            updateWrites({ failed: null });
          }} data-testid="agents-restore">{t("ag.restoreDraft")}</button>}
          <button type="button" className="st-btn" onClick={() => updateWrites({ failed: null })}>{t("tshare.dismiss")}</button>
        </div>
      )}

      {removing && (
        <div className="ag-confirm" role="alertdialog" aria-label={t("ag.removeTitle")} data-testid="agents-remove-confirm">
          <span>{tx(REMOVE_PROMPT[removing.kind], { name: <b>{removing.label}</b> })}</span>
          <button type="button" className="st-btn ag-danger" disabled={busy} onClick={() => void remove()} data-testid="agents-remove-yes">
            {t("ag.remove")}
          </button>
          <button type="button" className="st-btn" disabled={deleting} onClick={() => setRemoving(null)} data-testid="agents-remove-cancel">
            {t("ag.cancel")}
          </button>
        </div>
      )}

      {form && (
        <>
          <div className="st-gh">{t("ag.addTitle")}</div>
          <form
            className="st-grp ag-form"
            data-testid="agent-form"
            onKeyDown={holdImeEnter}
            onSubmit={(e) => {
              e.preventDefault();
              void preview();
            }}
          >
            {field("label", "ag.name", "ag.nameHint", "Cursor Agent")}
            {field("program", "ag.program", "ag.programHint", "cursor-agent", true)}
            {field("args", "ag.args", "ag.argsHint", "acp", true)}
            {field("install", "ag.install", "ag.installHint", "npm install -g …", true)}
            <div className="st-row ag-formfoot">
              <span className="ag-quiet" data-testid="agent-form-nokeys">
                {t("ag.noKeys")}
              </span>
              <span className="ag-acts">
                <button ref={saveButton} type="submit" className="st-btn ag-primary" disabled={busy || !form.label.trim() || !form.program.trim()} data-testid="agent-form-save">
                  {t(draft?.step === "preview" ? "cu.checking" : "ag.save")}
                </button>
                <button type="button" className="st-btn" onClick={() => setDraft(null)} data-testid="agent-form-cancel">
                  {t("ag.cancel")}
                </button>
              </span>
            </div>
          </form>
        </>
      )}
      {err && (
        <p className="ag-err" role="status" data-testid="agents-error">
          {err}
        </p>
      )}

      {card && form && <AgentConfirmCard card={card} busy={busy} onCancel={() => setDraft({ step: "edit", form })} onAdd={() => void add()} />}
    </div>
  );
}

/** The confirm card: the exact command omher will run, Add first and Cancel second (every confirm on omher's pages puts
 *  its action first; Cancel keeps the focus, so Enter never adds by accident). The same card opens from the Add
 *  agent form and from a bot's draft in the chat (chat/parts/AgentChip.tsx); a draft's card names the bot that
 *  proposed it. The card writes nothing itself: its Add is the caller's one call to `customConfirm`. */
export function AgentConfirmCard({ card, busy, onCancel, onAdd }: { card: CustomPreview; busy: boolean; onCancel: () => void; onAdd: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const dismiss = () => {
    if (!busy) onCancel();
  };
  useBackLayer(useNarrow(), dismiss);
  useLayoutEffect(() => {
    const modal = dialog.current;
    if (!modal) return;
    modal.showModal();
    cancel.current?.focus({ preventScroll: true });
    return () => modal.close();
  }, []);
  useLayoutEffect(() => {
    if (busy) dialog.current?.focus();
  }, [busy]);

  return (
    <dialog
      className="ag-scrim"
      ref={dialog}
      role="alertdialog"
      aria-modal="true"
      aria-busy={busy}
      aria-labelledby="ag-card-t"
      aria-describedby="ag-card-command"
      onClick={e => { if (e.target === e.currentTarget) dismiss(); }}
      onCancel={e => { e.preventDefault(); dismiss(); }}
      onKeyDown={e => {
        e.stopPropagation();
        if (e.key === "Escape") {
          e.preventDefault();
          if (!composing(e)) dismiss();
        }
        if (e.key === "Tab") {
          e.preventDefault();
          const stops = [...e.currentTarget.querySelectorAll<HTMLElement>("[tabindex], button:enabled")]
            .filter(el => el instanceof HTMLButtonElement || el.scrollHeight > el.clientHeight);
          if (!stops.length) return;
          const index = stops.findIndex(el => el === document.activeElement);
          stops[(index + (e.shiftKey ? -1 : 1) + stops.length) % stops.length]?.focus();
        }
      }}
    >
      <div className="ag-card" tabIndex={-1} data-testid="agent-confirm">
        <div className="ag-read">
          <b id="ag-card-t">{t("ag.cardTitle", { name: card.entry.label })}</b>
          {card.by && (
            <p className="ag-quiet" data-testid="agent-confirm-by">
              {t("ag.cardBy", { bot: card.by })}
            </p>
          )}
          <p>{t("ag.cardRuns")}</p>
          <code className={`ag-card-cmd${card.command ? "" : " missing"}`} id="ag-card-command" tabIndex={-1} data-testid="agent-confirm-command">
            {cardCommand(card)}
          </code>
          {!card.command && (
            <p className="ag-quiet" data-testid="agent-confirm-missing">
              {t("ag.notFound", { program: card.entry.program })}
            </p>
          )}
          <p className="ag-quiet">{t("ag.cardFolder")}</p>
          <p className="ag-quiet">{t("ag.cardApprovals")}</p>
        </div>
        <div className="ag-acts">
          <button type="button" className="st-btn ag-primary" disabled={busy} onClick={onAdd} data-testid="agent-confirm-add">
            {t(busy ? "id.saving" : "ag.addBtn")}
          </button>
          <button type="button" className="st-btn" ref={cancel} disabled={busy} onClick={dismiss} data-testid="agent-confirm-cancel">
            {t("ag.cancel")}
          </button>
        </div>
      </div>
    </dialog>
  );
}
