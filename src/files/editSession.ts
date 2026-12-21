import { bridgeErrorText } from "../lib/bridge";
import type { FilesReadResult, FilesWriteResult, OpParams } from "../lib/protocol";
import { maskSecrets } from "../lib/secrets";
import { t } from "../i18n";

export type FileTarget = Pick<OpParams<"files.read">, "bot" | "cwd">;
type TextFile = Extract<FilesReadResult, { kind: "text" }>;
type Write = (params: OpParams<"files.write">) => Promise<FilesWriteResult>;

export interface Edit {
  kind: "editing";
  file: TextFile;
  original: string;
  text: string;
  status: "ready" | "saving" | "conflict" | "uncertain";
  error?: string;
}
type Screen = Edit | { kind: "view"; file: FilesReadResult | null; saved?: boolean };

export function fileError(error: unknown): string {
  const message = bridgeErrorText(error);
  return message && message !== "[object Object]" ? maskSecrets(message) : t("files.unavailable");
}

export function editable(file: FilesReadResult | null): file is TextFile {
  return file?.kind === "text" && file.quick_edit_enabled && !file.truncated;
}

function sameRevision(base: TextFile, file: FilesReadResult) {
  return editable(file) && file.sha256 === base.sha256 && file.mtime_ns === base.mtime_ns &&
    file.mtime_ns_exact === base.mtime_ns_exact && file.version === base.version;
}

function validRevision(file: FilesWriteResult, content: string): boolean {
  const { sha256, version, mtime_ns, mtime_ns_exact: exact } = file;
  return typeof sha256 === "string" && sha256.length > 0 && Number.isInteger(mtime_ns) &&
    (exact === undefined || (typeof exact === "string" && /^(?:0|-?[1-9]\d{0,18})$/.test(exact) && Number(exact) === mtime_ns)) &&
    (version === undefined || (typeof version === "string" && version.length > 0)) &&
    typeof content === "string" && file.size === new TextEncoder().encode(content).length;
}

// A textarea normalizes CRLF and CR to LF. Preserve existing line endings on disk.
function fileContent(edit: Edit): string {
  if (!edit.file.text.includes("\r")) return edit.text;
  const endings = edit.file.text.match(/\r\n?|\n/g)!;
  if (endings.every(eol => eol === endings[0])) return edit.text.replaceAll("\n", endings[0]);

  const before = edit.original.split("\n");
  const lines = edit.text.split("\n");
  let start = 0;
  let oldEnd = endings.length;
  let end = lines.length - 1;
  while (start < oldEnd && start < end && before[start] === lines[start]) start++;
  while (oldEnd > start && end > start && before[oldEnd - 1] === lines[end - 1]) {
    oldEnd--;
    end--;
  }

  // Match repeated lines between edits in order, keeping the unchanged edges anchored.
  const remaining = new Map<string, number[]>();
  for (let i = oldEnd - 1; i >= start; i--) {
    const matches = remaining.get(before[i]);
    if (matches) matches.push(i);
    else remaining.set(before[i], [i]);
  }
  let previous = -1;
  for (let i = 0; i < lines.length - 1; i++) {
    let matched: number | undefined;
    if (i < start) matched = i;
    else if (i >= end) matched = oldEnd + i - end;
    else {
      const matches = remaining.get(lines[i]);
      while (matches && matches.length > 1 && matches[matches.length - 1] <= previous) matches.pop();
      matched = matches?.pop();
    }
    if (matched !== undefined) previous = matched;
    let eol = endings[matched ?? (i < oldEnd ? i : 0)];
    // Adjacent CR and LF would read back as one break. Widen the edited side to CRLF.
    if (lines[i] === "" && eol === "\n" && lines[i - 1]?.endsWith("\r")) {
      if (matched !== undefined) lines[i - 1] += "\n";
      else eol = "\r\n";
    }
    lines[i] += eol;
  }
  return lines.join("");
}

export function needsProtection(edit: Edit): boolean {
  return edit.text !== edit.original || edit.status !== "ready";
}

function warnOnClose(event: BeforeUnloadEvent) {
  event.preventDefault();
  event.returnValue = true;
}

// The tab owns only unsaved work. Neither the resume snapshot nor the composer's draft cache sees it.
const drafts = new Map<string, FileDocument>();
const draftListeners = new Set<() => void>();
let revision = 0;

export const draftRevision = () => revision;
export function onDraftChange(fn: () => void) {
  draftListeners.add(fn);
  return () => draftListeners.delete(fn);
}

export interface DraftReview {
  readonly revision: number;
  readonly path: string;
  readonly text: string;
  current(): boolean;
  discard(): void;
}

export class FileDocument {
  private screen: Screen = { kind: "view", file: null };
  private lastChange = 0;
  private readonly subscribers = new Set<() => void>();
  selection: { start: number; end: number } | null = null;

  private constructor(
    private readonly key: string,
    private readonly owner: string,
    readonly target: FileTarget,
    readonly path: string,
    private readonly recoveryScope: string | null,
  ) {}

  static open(owner: string, target: FileTarget, path: string, recoveryScope: string | null = null) {
    const key = JSON.stringify([owner, target.bot, target.cwd, path]);
    return drafts.get(key) ?? new FileDocument(key, owner, target, path, recoveryScope);
  }

  static previous(owner: string, target: FileTarget, recoveryScope: string | null): DraftReview[] {
    if (!recoveryScope || !target.cwd) return [];
    return this.reviews(target, recoveryScope, id => id !== owner);
  }

  static own(owner: string, target: FileTarget, recoveryScope: string | null): DraftReview[] {
    return this.reviews(target, recoveryScope, id => id === owner);
  }

  private static reviews(target: FileTarget, recoveryScope: string | null, matches: (owner: string) => boolean) {
    const reviews: DraftReview[] = [];
    for (const [key, doc] of drafts) {
      const edit = doc.screen;
      if (!matches(doc.owner) || doc.recoveryScope !== recoveryScope ||
          doc.target.bot !== target.bot || doc.target.cwd !== target.cwd ||
          edit.kind !== "editing" || edit.status === "saving") continue;
      const current = () => drafts.get(key) === doc && doc.screen === edit;
      reviews.push({
        revision: doc.lastChange, path: doc.path, text: edit.text, current,
        discard() {
          if (current()) doc.update({ kind: "view", file: null });
        },
      });
    }
    return reviews;
  }

  snapshot = () => this.screen;
  subscribe = (fn: () => void) => {
    this.subscribers.add(fn);
    return () => this.subscribers.delete(fn);
  };

  private update(next: Screen) {
    const wasEmpty = drafts.size === 0;
    this.screen = next;
    if (next.kind === "view") this.selection = null;
    if (next.kind === "editing" && needsProtection(next)) drafts.set(this.key, this);
    else if (drafts.get(this.key) === this) drafts.delete(this.key);
    if (typeof window !== "undefined") {
      if (wasEmpty && drafts.size) window.addEventListener("beforeunload", warnOnClose);
      else if (!wasEmpty && !drafts.size) window.removeEventListener("beforeunload", warnOnClose);
    }
    this.lastChange = ++revision;
    for (const fn of draftListeners) fn();
    for (const fn of this.subscribers) fn();
  }

  read(file: FilesReadResult, discard?: Screen) {
    const edit = this.screen;
    if (file.path !== this.path) throw new Error(t("files.conflict"));
    if (file.kind !== "binary" && (file.kind !== "text" || (!file.truncated && !validRevision(file, file.text)))) {
      throw new Error(t("files.unavailable"));
    }
    if (edit.kind === "view" || (edit === discard && edit.status !== "saving")) {
      this.update({ kind: "view", file });
    } else if (edit.status === "ready" && !sameRevision(edit.file, file)) {
      this.update({ ...edit, status: "conflict", error: editable(file) ? undefined : t("files.readOnly") });
    }
  }

  begin() {
    const { file, kind } = this.screen;
    if (kind !== "view" || !editable(file)) return;
    const original = file.text.replace(/\r\n?/g, "\n");
    this.update({ kind: "editing", file, original, text: original, status: "ready" });
  }

  type(text: string) {
    const edit = this.screen;
    if (edit.kind === "editing") this.update({ ...edit, text });
  }

  done() {
    const edit = this.screen;
    if (edit.kind === "editing" && !needsProtection(edit)) this.update({ kind: "view", file: edit.file });
  }

  async save(write: Write) {
    const edit = this.screen;
    if (edit.kind !== "editing" || edit.status !== "ready" || edit.text === edit.original) return;
    const { text, file } = edit;
    const content = fileContent(edit);
    this.update({ ...edit, status: "saving", error: undefined });
    try {
      const result = await write({
        ...this.target,
        path: this.path,
        content,
        expected_sha256: file.sha256,
        expected_mtime_ns: file.mtime_ns,
        expected_mtime_ns_exact: file.mtime_ns_exact,
        expected_version: file.version,
      });
      const current = this.snapshot();
      if (current.kind !== "editing" || current.status !== "saving") return;
      if (result?.path !== this.path || !validRevision(result, content) ||
          (file.version && !result.version) || (file.mtime_ns_exact && !result.mtime_ns_exact)) {
        this.update({ ...current, status: "uncertain" });
        return;
      }
      const next = { ...file, ...result, text: content };
      this.update(current.text === text
        ? { kind: "view", file: next, saved: true }
        : { ...current, file: next, original: text, status: "ready" });
    } catch (error) {
      const current = this.snapshot();
      if (current.kind !== "editing" || current.status !== "saving") return;
      const code = error && typeof error === "object" && "code" in error ? error.code : null;
      const unsent = error && typeof error === "object" && "sent" in error && error.sent === false;
      if (code === "changed" || code === "stale") this.update({ ...current, status: "conflict" });
      else if (!unsent && (!code || code === "unknown" || code === "disconnected" || code === "timeout" || code === "uncertain")) {
        this.update({ ...current, status: "uncertain" });
      } else {
        this.update({ ...current, status: "ready", error: unsent && code === "disconnected" ? t("files.notSent") : fileError(error) });
      }
    }
  }
}
