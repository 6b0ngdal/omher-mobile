import { useState } from "react";
import { t } from "../../i18n";
import { useStore } from "../../state/store";

/** Keep the composer mounted, but never show the previous conversation under a new server. */
export function PeerReadNotice({ chatKey }: { chatKey: string }) {
  const { refreshMain, chats, conn } = useStore();
  const [waiting, setWaiting] = useState(false);
  const retry = async () => {
    setWaiting(true);
    try {
      await refreshMain(chatKey);
    } catch {
      // The store publishes the read error. Keep this recovery action available.
    } finally {
      setWaiting(false);
    }
  };
  return (
    <div className="chat-moved" role="status" data-testid="chat-moved">
      <span>{t("cmp.chatMoved")}</span>
      {chats[chatKey]?.openError && <span>{chats[chatKey].openError}</span>}
      <button type="button" disabled={waiting || conn !== "open"} onClick={() => void retry()}>
        {t("peer.retry")}
      </button>
    </div>
  );
}
