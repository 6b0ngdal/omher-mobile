import type { OpMap } from "../lib/protocol";

export type RoomAttachment = NonNullable<OpMap["rooms.send"]["params"]["attachments"]>[number];
type Reply = { seq: number; sender: string; handle?: string; threadId: string };
type Draft = { text: string; attachments: RoomAttachment[]; reply: Reply | null };
type Recovery = { draft: Draft; error: string };
type Snapshot = Draft & { pending: Draft | null; failed: Recovery[]; uploading: boolean; uploadError: string };

const empty = (): Draft => ({ text: "", attachments: [], reply: null });

/** An in-memory editor survives leaving the page. Async completions belong to the editor that started them. */
export class RoomComposer {
  private snapshot: Snapshot = { ...empty(), pending: null, failed: [], uploading: false, uploadError: "" };
  private listeners = new Set<() => void>();

  read = () => this.snapshot;
  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  };

  private patch(change: Partial<Snapshot>) {
    this.snapshot = { ...this.snapshot, ...change };
    for (const fn of this.listeners) fn();
  }

  edit(update: Partial<Draft>) {
    this.patch(update);
  }

  begin(): Draft | null {
    const { pending, uploading, text, attachments, reply } = this.snapshot;
    if (pending || uploading || (!text.trim() && !attachments.length)) return null;
    const draft = { text, attachments, reply };
    this.patch({ ...empty(), pending: draft, uploadError: "" });
    return draft;
  }

  finish(draft: Draft, error?: string) {
    if (this.snapshot.pending !== draft) return;
    const { failed } = this.snapshot;
    this.patch({ pending: null, failed: error ? [...failed, { draft, error }] : failed });
  }

  recover(item: Recovery, discard: boolean) {
    const { failed, uploading, text, reply, attachments } = this.snapshot;
    if (!failed.includes(item) || (!discard && (uploading || text || reply || attachments.length))) return;
    this.patch({ ...(discard ? {} : item.draft), failed: failed.filter(row => row !== item) });
  }

  beginUpload(error = "") {
    if (this.snapshot.uploading) return false;
    this.patch({ uploading: !error, uploadError: error });
    return !error;
  }

  finishUpload(uploaded: RoomAttachment[], error = "") {
    this.patch({ uploading: false, attachments: [...this.snapshot.attachments, ...uploaded], uploadError: error });
  }
}

const byStore = new WeakMap<object, Map<string, RoomComposer>>();

export function roomComposer(store: object, host: string | null, roomId: string | null) {
  let rooms = byStore.get(store);
  if (!rooms) byStore.set(store, (rooms = new Map()));
  const key = JSON.stringify([host, roomId]);
  let editor = rooms.get(key);
  if (!editor) rooms.set(key, (editor = new RoomComposer()));
  return editor;
}

export function forgetRoom(store: object, host: string, roomId: string) {
  byStore.get(store)?.delete(JSON.stringify([host, roomId]));
}
