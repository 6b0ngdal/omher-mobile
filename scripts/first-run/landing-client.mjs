export async function copy(value, clipboard, select) {
  try {
    await clipboard.writeText(value);
    return "copied";
  } catch {
    select();
    return "manual";
  }
}

function bind(group) {
  const button = group.querySelector("button");
  const status = group.querySelector("[role=status]");
  const manual = group.querySelector("details");
  const text = group.querySelector(".sample");
  const hint = group.querySelector(".hint");
  const isRequest = group.dataset.kind === "request";
  const initial = status.textContent;
  function select() {
    manual.open = true;
    text.focus();
    window.getSelection()?.selectAllChildren(text);
  }
  button.onclick = async () => {
    if (button.disabled) return;
    button.disabled = true;
    status.textContent = "Copying…";
    try {
      const state = await copy(text.textContent, navigator.clipboard, select);
      if (state === "manual") {
        status.textContent = "Copy blocked. " + initial;
      } else {
        status.textContent = isRequest
          ? "Copied. Practice below instead of sending to your PC’s AI chat."
          : "Practice address copied. Do not send it.";
        if (isRequest) hint.hidden = false;
        manual.open = false;
      }
    } finally {
      button.disabled = false;
    }
  };
  status.textContent = isRequest ? "Paste destination · AI chat on your PC" :
    "Review the text before sharing.";
  hint.hidden = true;
  manual.open = false;
  button.hidden = false;
}

if (typeof document !== "undefined") {
  document.querySelectorAll("[data-kind]").forEach(group => bind(group));
  const field = document.querySelector("#chat");
  const expected = document.querySelector('[data-kind="request"] .sample').textContent;
  field.oninput = () => {
    document.querySelector("#result").textContent = !field.value ? "" : field.value.trim() === expected
      ? "One sentence pasted. Nothing sent or installed."
      : "Paste only the complete practice sentence.";
  };
}
