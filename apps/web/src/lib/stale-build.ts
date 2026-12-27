/**
 * A tab that was open while Perch was upgraded asks for code that is no longer there, and the panel it
 * was for does not open. Loading the page again fetches the build that is there now, so that is what
 * happens, once: a chunk that is missing after that has another reason, and a page that reloads for
 * ever is worse than a panel that says it failed. Unsaved typing is still asked about (ADR-0207).
 *
 * A Perch that does not answer, because it is being upgraded for one, has no page to load either. The
 * tab stays where it is until there is one (ADR-0210), and the panel says that nobody answered.
 */
const KEY = "perch.reloaded-for-build";
const AGAIN_AFTER_MS = 60_000;
const ASK_AGAIN_MS = 3_000;

type Page = Pick<Window, "addEventListener" | "sessionStorage"> & {
  location: Pick<Location, "reload">;
};

type Options = {
  now?: () => number;
  /** Whether the page that would be loaded is there: a proxy's 502 or a stopping Perch's 503 is not it. */
  answers?: () => Promise<boolean>;
  wait?: () => Promise<unknown>;
};

const pageIsThere = () =>
  fetch("/", { method: "HEAD", cache: "no-store" }).then(
    ({ ok }) => ok,
    () => false,
  );

export function reloadOnMissingChunk(page: Page = window, options: Options = {}): void {
  const { now = Date.now, answers = pageIsThere } = options;
  const wait = options.wait ?? (() => new Promise((resolve) => setTimeout(resolve, ASK_AGAIN_MS)));
  let waiting = false;

  async function reload(): Promise<void> {
    waiting = true;
    while (!(await answers())) await wait();
    waiting = false;
    page.sessionStorage.setItem(KEY, String(now()));
    page.location.reload();
  }

  page.addEventListener("vite:preloadError", (event) => {
    if (now() - Number(page.sessionStorage.getItem(KEY) ?? 0) < AGAIN_AFTER_MS) return;
    // Left to fail, the import of a whole page has the router reload at once, whoever answers.
    event.preventDefault();
    if (!waiting) void reload();
  });
}
