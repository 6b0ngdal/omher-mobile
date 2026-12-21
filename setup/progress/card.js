const section = document.querySelector("section");
const historyList = document.querySelector("ol");
const details = document.querySelector("details");
const title = document.querySelector("h1");
let previous;

function paint(card) {
  const key = JSON.stringify(card);
  if (previous === key) return;
  previous = key;
  section.dataset.state = card.state;
  title.textContent = card.title;
  document.querySelector("#count").textContent = card.count;
  document.querySelector("#hint").textContent = card.hint;
  document.querySelector("#action").textContent = card.action;
  historyList.replaceChildren(...card.history.map(text => {
    const row = document.createElement("li");
    row.textContent = text;
    return row;
  }));
}

const unavailable = {
  state: "unknown", title: "Progress unavailable", count: "", hint: "",
  action: "Check the setup window", history: ["No history available"],
};

async function refresh() {
  try {
    const response = await fetch("state", { signal: AbortSignal.timeout(5000), redirect: "error" });
    if (!response.ok) throw new Error("Status unavailable");
    paint(await response.json() ?? unavailable);
  } catch {
    paint(unavailable);
  }
  // A single outstanding read prevents a slow response overtaking a newer one.
  setTimeout(refresh, 1500);
}

document.addEventListener("keydown", event => {
  if (event.key === "Escape" && details.open) {
    details.open = false;
    details.querySelector("summary").focus();
  }
});
refresh();
