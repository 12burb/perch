/**
 * A tab that was open while Perch was upgraded asks for code that is no longer there, and the panel it
 * was for does not open. Loading the page again fetches the build that is there now, so that is what
 * happens, once: a chunk that is missing after that has another reason, and a page that reloads for
 * ever is worse than a panel that says it failed. Unsaved typing is still asked about (ADR-0207).
 */
const KEY = "perch.reloaded-for-build";
const AGAIN_AFTER_MS = 60_000;

type Page = Pick<Window, "addEventListener" | "sessionStorage"> & {
  location: Pick<Location, "reload">;
};

export function reloadOnMissingChunk(page: Page = window, now: () => number = Date.now): void {
  page.addEventListener("vite:preloadError", (event) => {
    if (now() - Number(page.sessionStorage.getItem(KEY) ?? 0) < AGAIN_AFTER_MS) return;
    page.sessionStorage.setItem(KEY, String(now()));
    event.preventDefault();
    page.location.reload();
  });
}
