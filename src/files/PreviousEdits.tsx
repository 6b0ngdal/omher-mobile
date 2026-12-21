import { useState, useSyncExternalStore } from "react";
import { t } from "../i18n";
import { draftRevision, FileDocument, onDraftChange, type DraftReview, type FileTarget } from "./editSession";
import { panelTarget, type PanelSelection } from "./panelTarget";
import { useCopy } from "./useCopy";
import { fileSelection } from "./utils";

interface Props {
  owner: string;
  recoveryScope: string | null;
  selection: PanelSelection;
  target: FileTarget;
  includeOtherSessions: boolean;
}

export function PreviousEdits({ owner, recoveryScope, selection, target, includeOtherSessions }: Props) {
  useSyncExternalStore(onDraftChange, draftRevision);
  const active = () => {
    const panel = panelTarget(selection);
    return panel?.key === owner && panel.recoveryScope === recoveryScope && !fileSelection(owner);
  };
  if (!active()) return null;
  return (
    <>
      <DraftList drafts={FileDocument.own(owner, target, recoveryScope)} active={active} />
      {includeOtherSessions && (
        <DraftList drafts={FileDocument.previous(owner, target, recoveryScope)} active={active} otherSessions />
      )}
    </>
  );
}

function DraftList({ drafts, active, otherSessions }: { drafts: DraftReview[]; active: () => boolean; otherSessions?: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const [selected, setSelected] = useState<number | null>(null);
  if (!drafts.length) return null;

  return (
    <div>
      <button
        type="button"
        className="wf-row"
        aria-expanded={expanded}
        onClick={() => {
          if (!active()) return;
          setSelected(null);
          setExpanded(!expanded);
        }}
      >
        <span aria-hidden="true">{expanded ? "▾" : "▸"}</span>
        {otherSessions ? t("files.previousEdits", { n: drafts.length }) : t("files.unsaved")}
      </button>
      {expanded && drafts.map((draft, index) => {
        const open = selected === draft.revision;
        return (
          <div key={draft.revision}>
            <button
              type="button"
              className="wf-row"
              aria-expanded={open}
              onClick={() => {
                if (active() && draft.current()) setSelected(open ? null : draft.revision);
              }}
            >
              <span className="wf-recent-label">{index + 1}</span>
              <bdi className="wf-view-path">{draft.path}</bdi>
            </button>
            {open && (
              <DraftPreview
                draft={draft}
                active={active}
                discardPrompt={otherSessions ? t("files.discardPrevious") : t("files.discardUnsaved")}
              />
            )}
          </div>
        );
      })}
    </div>
  );
}

function DraftPreview({ draft, active, discardPrompt }: { draft: DraftReview; active: () => boolean; discardPrompt: string }) {
  const [confirm, setConfirm] = useState(false);
  const { copy, result } = useCopy();
  const current = () => active() && draft.current();
  return (
    <div className="wf-editor">
      <textarea
        className="wf-editor-area"
        readOnly
        autoComplete="off"
        spellCheck={false}
        aria-label={t("files.unsaved")}
        value={draft.text}
        data-testid="file-draft-text"
      />
      {confirm ? (
        <div className="wf-conflict" role="alert">
          <span>{discardPrompt}</span>
          <div className="wf-conflict-acts">
            <button type="button" className="wf-icon-btn" onClick={() => setConfirm(false)}>{t("page.cancel")}</button>
            <button type="button" className="wf-icon-btn" onClick={() => {
              if (current()) draft.discard();
            }}>{t("files.discard")}</button>
          </div>
        </div>
      ) : (
        <div className="wf-toolbar">
          <button type="button" className="wf-icon-btn" onClick={() => {
            if (current()) void copy(draft.text);
          }}>{result?.ok ? t("files.copied") : t("files.copyMine")}</button>
          <button type="button" className="wf-icon-btn" onClick={() => {
            if (current()) setConfirm(true);
          }}>{t("files.discard")}</button>
        </div>
      )}
      {result?.ok === false && <span role="alert">{t("files.copyFailed")}</span>}
    </div>
  );
}
