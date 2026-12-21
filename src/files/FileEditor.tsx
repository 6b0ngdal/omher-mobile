import { useLayoutEffect, useRef, useState } from "react";
import { t } from "../i18n";
import { needsProtection, type Edit, type FileDocument } from "./editSession";
import { useCopy } from "./useCopy";

interface FileEditorProps {
  doc: FileDocument;
  edit: Edit;
  online: boolean;
  loading: boolean;
  readError: string | null;
  onSave: () => void;
  onReload: (discard?: Edit) => void;
}

export function FileEditor({ doc, edit, online, loading, readError, onSave, onReload }: FileEditorProps) {
  const [discard, setDiscard] = useState<Edit | null>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const { copy, result } = useCopy();
  const dirty = needsProtection(edit);
  const busy = edit.status === "saving";
  const blocked = edit.status === "conflict" || edit.status === "uncertain";
  const copied = result?.text === edit.text ? result.ok : undefined;
  const error = readError ?? edit.error;

  useLayoutEffect(() => {
    if (doc.selection) field.current?.setSelectionRange(doc.selection.start, doc.selection.end);
  }, [doc]);

  return (
    <div className="wf-editor" data-testid="file-editor">
      <div className="wf-toolbar">
        <button
          type="button"
          className="wf-icon-btn on"
          disabled={!online || loading || !!readError || busy || blocked || !dirty || discard === edit}
          onClick={onSave}
          data-testid="file-editor-save"
        >
          {busy ? t("files.saving") : t("files.save")}
        </button>
        {!blocked && (
          <button
            type="button"
            className="wf-icon-btn"
            disabled={busy || loading || (!online && dirty)}
            onClick={() => dirty ? setDiscard(edit) : doc.done()}
            data-testid="file-editor-cancel"
          >
            {dirty ? t("files.discard") : t("files.editCancel")}
          </button>
        )}
        {dirty && <span className="wf-recent-label">{t("files.unsaved")}</span>}
      </div>
      {!online && <div role="status">{t("files.disconnected")}</div>}
      {loading && online && <div role="status">{t("files.loadingFile")}</div>}
      {error && (
        <div className="wf-err" role="alert" data-testid="file-editor-error">
          {error}
          {readError && online && !loading && (
            <button type="button" className="wf-icon-btn" onClick={() => onReload()}>{t("files.retry")}</button>
          )}
        </div>
      )}
      {discard === edit ? (
        <div className="wf-conflict" role="alert">
          <span>{t("files.discardConfirm")}</span>
          <div className="wf-conflict-acts">
            <button type="button" className="wf-icon-btn" onClick={() => setDiscard(null)} data-testid="file-keep-edits">
              {t("files.keep")}
            </button>
            <button
              type="button"
              className="wf-icon-btn"
              disabled={loading || !online}
              onClick={() => {
                setDiscard(null);
                onReload(edit);
              }}
              data-testid="file-confirm-discard"
            >
              {t("files.discard")}
            </button>
          </div>
        </div>
      ) : (blocked || error || !online) && (
        <div className="wf-conflict" data-testid="file-conflict-banner">
          {blocked && !edit.error && <span role="alert">{edit.status === "uncertain" ? t("files.uncertain") : t("files.conflict")}</span>}
          <div className="wf-conflict-acts">
            <button type="button" className="wf-icon-btn" onClick={() => void copy(edit.text)} data-testid="file-conflict-copy">
              {copied ? t("files.copied") : t("files.copyMine")}
            </button>
            {blocked && (
              <button
                type="button"
                className="wf-icon-btn"
                disabled={!online || loading}
                onClick={() => setDiscard(edit)}
                data-testid="file-conflict-reload"
              >
                {t("files.reload")}
              </button>
            )}
          </div>
          {copied === false && <span role="alert" data-testid="file-copy-error">{t("files.copyFailed")}</span>}
        </div>
      )}
      <textarea
        ref={field}
        className="wf-editor-area"
        value={edit.text}
        onChange={(e) => doc.type(e.target.value)}
        onSelect={(e) => {
          doc.selection = { start: e.currentTarget.selectionStart, end: e.currentTarget.selectionEnd };
        }}
        aria-label={t("files.editMode")}
        autoCapitalize="off"
        autoComplete="off"
        autoCorrect="off"
        spellCheck={false}
        data-testid="file-editor-textarea"
      />
      {dirty && <span className="wf-recent-label">{t("files.localOnly")}</span>}
    </div>
  );
}
