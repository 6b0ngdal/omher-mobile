// Which composer draft is active now: the key Design Mode's attached elements belong to.
import { convChatRef, termDraftKey } from "../sessions/termConv";
import { getSessions } from "../sessions/sessions";
import { getStore } from "../state/store";
import { threadKey } from "../threads/types";

/** Resolve the composer draft key for whichever chat/session is currently active, or fallback to selectedBot. */
export function activeComposerKey(): string | null {
  const st = getStore().getState();
  if (st.ui.view === "chat" && st.selectedBot) {
    return st.ui.thread ? threadKey(st.selectedBot, st.ui.thread) : st.selectedBot;
  }
  if (st.ui.view === "session" && st.ui.session) {
    const ss = getSessions();
    const rec = ss.getState().list.find((r) => r.id === st.ui.session);
    if (rec) {
      if (rec.status === "draft") return `agent:${rec.id}`;
      if (rec.termChat && convChatRef(rec)) return termDraftKey(rec);
      const chatKey = ss.chatKey(rec.id);
      if (chatKey) return chatKey;
    }
    return null;
  }
  return st.selectedBot || null;
}
