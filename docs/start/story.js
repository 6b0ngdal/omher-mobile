{
  const play = document.querySelector("#play");
  const steps = [...document.querySelectorAll("figure li")];
  const transcript = document.querySelector("figure details");
  const scene = document.querySelector("figure img");
  function showText() {
    transcript.open = true;
  }
  scene.addEventListener("error", showText);
  if (scene.complete && !scene.naturalWidth) showText();
  const start = play.textContent;
  let current = -1;
  let timer;
  let deadline;
  let remaining;
  function pause() {
    if (timer !== undefined) remaining = Math.max(0, deadline - performance.now());
    clearTimeout(timer);
    timer = undefined;
    play.textContent = current < 0 ? start : "▷ Resume";
  }
  function advance() {
    timer = undefined;
    steps[current]?.removeAttribute("aria-current");
    current++;
    if (current === steps.length) {
      current = -1;
      pause();
      return;
    }
    steps[current].setAttribute("aria-current", "step");
    remaining = 2400;
    // Closing a details element queues toggle; the timer can fire first.
    if (!transcript.open || document.hidden) pause();
    else resume();
  }
  function resume() {
    play.textContent = "Ⅱ Pause";
    deadline = performance.now() + remaining;
    timer = setTimeout(advance, remaining);
  }
  play.addEventListener("click", () => {
    if (timer !== undefined) return pause();
    showText();
    if (current < 0) advance();
    else resume();
  });
  transcript.addEventListener("toggle", () => {
    if (!transcript.open) pause();
  });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) pause();
  });
  play.hidden = false;
}

// Keep the archive usable offline. GitHub Pages serves the guides through the repository.
if (globalThis.location?.hostname === "6b0ngdal.github.io") {
  for (const link of document.querySelectorAll('a[href$=".md"]')) {
    const path = new URL(link.href).pathname;
    if (path.startsWith("/bongdal-pocket/")) {
      link.href = "https://github.com/6b0ngdal/bongdal-pocket/blob/main/docs/" + path.slice("/bongdal-pocket/".length);
    }
  }
}
