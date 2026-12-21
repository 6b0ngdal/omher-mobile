import { useEffect, useState } from "react";
import { phonePage } from "../../app/remote";
import { writeTermSettings } from "../../sessions/term/settings";

// The opt-in belongs to the computer, not to the lifetime of the Settings page.
// A second visit reads the file only after the previous write has settled.
let saving: Promise<boolean> | undefined;
async function read() {
  await saving?.catch(() => undefined);
  const { invoke } = await import("@tauri-apps/api/core");
  const enabled = await invoke<boolean>("get_agent_cli_enabled");
  if (typeof enabled !== "boolean") throw new Error("Missing daemon state");
  return enabled;
}

type State = { value?: boolean; pending?: boolean; failed?: boolean };

export function useAgentCli(mockValue: boolean) {
  const native = !phonePage() && typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
  const [state, setState] = useState<State>({ pending: native });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!native) return;
    let live = true;
    void read().then(
      (value) => { if (live) setState({ value }); },
      () => { if (live) setState({ failed: true }); },
    );
    return () => { live = false; };
  }, [native, attempt]);

  const change = async (enabled: boolean) => {
    if (phonePage() || state.pending || state.failed || saving) return;
    if (!native) {
      writeTermSettings({ agentCli: enabled });
      return;
    }
    setState({ value: state.value, pending: true });
    try {
      saving = import("@tauri-apps/api/core")
        .then(({ invoke }) => invoke<boolean>("set_agent_cli_enabled", { enabled }));
      const saved = await saving;
      if (saved !== enabled) throw new Error("Daemon state not confirmed");
      setState({ value: saved });
    } catch {
      setState({ value: state.value, failed: true });
    } finally {
      saving = undefined;
    }
  };
  return {
    value: native ? state.value : mockValue,
    disabled: state.pending || state.failed,
    failed: state.failed,
    change,
    retry() {
      setState({ pending: true });
      setAttempt(n => n + 1);
    },
  };
}
