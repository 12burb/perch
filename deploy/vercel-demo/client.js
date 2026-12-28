// The demo's own strip along the top, and the pause for a tab nobody is using.
(() => {
  const IDLE_MS = Number("__IDLE_MS__");
  if (window.top !== window) return;
  // This tab's copy of the demo was paused or replaced: start over on the one that is there now.
  const again = () => {
    const before = Number(sessionStorage.getItem("perch-demo-reload") ?? 0);
    if (Date.now() - before < 15_000) return;
    sessionStorage.setItem("perch-demo-reload", String(Date.now()));
    location.assign("/");
  };
  const ask = window.fetch;
  window.fetch = async (...args) => {
    const answer = await ask(...args);
    if (answer.headers.get("x-demo") === "reload") again();
    return answer;
  };
  window.addEventListener(
    "error",
    (event) => event.target instanceof HTMLScriptElement && again(),
    true,
  );
  let last = Date.now();
  let told = Date.now();
  const alive = () => {
    last = Date.now();
    if (last - told < 60_000) return;
    told = last;
    fetch("/__demo/alive", { method: "POST" }).catch(() => {});
  };
  for (const name of ["pointerdown", "keydown", "wheel", "touchstart"])
    window.addEventListener(name, alive, { passive: true, capture: true });
  setInterval(() => {
    if (Date.now() - last > IDLE_MS) location.replace("/__demo/paused");
  }, 15_000);

  const strip = document.createElement("div");
  strip.setAttribute("role", "note");
  strip.setAttribute("aria-label", "About this demo");
  strip.style.cssText =
    "position:fixed;left:50%;bottom:10px;transform:translateX(-50%);z-index:2147483000;display:flex;gap:.75rem;align-items:center;max-width:calc(100vw - 20px);padding:.35rem .5rem .35rem .8rem;border-radius:999px;background:#1f5f4a;color:#fff;font:13px/1.4 system-ui,sans-serif;box-shadow:0 2px 10px rgb(0 0 0/.35)";
  const text = document.createElement("span");
  text.textContent = "Demo: sample data, scripted AI replies. Changes are lost when it restarts.";
  const hide = document.createElement("button");
  hide.type = "button";
  hide.textContent = "Hide";
  hide.style.cssText =
    "font:inherit;font-weight:600;color:#1f5f4a;background:#fff;border:0;border-radius:999px;padding:.2rem .7rem;cursor:pointer";
  hide.addEventListener("click", () => {
    text.textContent = "Demo";
    hide.remove();
    strip.style.padding = ".2rem .7rem";
    strip.style.pointerEvents = "none";
  });
  strip.append(text, hide);
  const add = () => document.body.append(strip);
  document.body ? add() : addEventListener("DOMContentLoaded", add);
})();
