/**
 * The Perch desktop app (ADR-0063): laptop mode in a native window. `perch-desktop` boots api + web +
 * the in-process runner on PGlite under ~/.perch on a fixed port, so the origin, and with it the session
 * cookie and passkeys, survive restarts; attaches to a Perch already listening there; or opens a team
 * instance with --url. Closing the window stops the server. Everything native lives in window.ts and
 * arrives through `DesktopDeps`, so this file is testable without a display.
 */
import { parseArgs } from "node:util";

export const DEFAULT_PORT = 47160;
export const WINDOW_TITLE = "Perch";
export const DEFAULT_LOG_LEVEL = "warn";

export const HELP = `perch-desktop [options]

Perch on this machine, in its own window: api, web, and the in-process runner on PGlite under
~/.perch, on a fixed port so sign-ins survive restarts. Closing the window stops the server.

Options:
  --url <url>         open an existing Perch (a team instance) instead of running laptop mode
  --port <n>          laptop-mode port (default: ${DEFAULT_PORT}); a Perch already listening there is reused.
                      Previews have the port after it to themselves, or a free one when it is taken
  --data-dir <path>   PGlite, files, the master key, and the window's browsing data (default: ~/.perch)
  --log-level <lvl>   trace|debug|info|warn|error|fatal|silent (default: ${DEFAULT_LOG_LEVEL})
  --check             load the platform webview and exit (for doctor and CI)
  --smoke             open a window on a throwaway laptop mode, exit 0 once the app has loaded (CI)
  -h, --help          show this help

Internal (the app runs itself with these): --serve [--public-url <url>] [--log-to-file] runs laptop
mode until stdin closes; --close-window <hwnd> [--after <ms>] closes a window from another process.`;

export type DesktopArgs =
  | { kind: "help" }
  | { kind: "error"; message: string }
  | { kind: "check" }
  | { kind: "smoke"; dataDir?: string; logLevel: string }
  | {
      kind: "serve";
      port: number;
      dataDir?: string;
      logLevel: string;
      publicUrl?: string;
      logToFile?: true;
    }
  | { kind: "close-window"; hwnd: string; afterMs: number }
  | { kind: "open"; url: string; dataDir?: string }
  | { kind: "laptop"; port: number; dataDir?: string; logLevel: string };

export function parseDesktopArgs(argv: string[]): DesktopArgs {
  let values: {
    url?: string;
    port?: string;
    "data-dir"?: string;
    "log-level"?: string;
    check?: boolean;
    smoke?: boolean;
    serve?: boolean;
    "public-url"?: string;
    "log-to-file"?: boolean;
    "close-window"?: string;
    after?: string;
    help?: boolean;
  };
  try {
    values = parseArgs({
      args: argv,
      options: {
        url: { type: "string" },
        port: { type: "string" },
        "data-dir": { type: "string" },
        "log-level": { type: "string" },
        check: { type: "boolean" },
        smoke: { type: "boolean" },
        serve: { type: "boolean" },
        "public-url": { type: "string" },
        "log-to-file": { type: "boolean" },
        "close-window": { type: "string" },
        after: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
      strict: true,
    }).values;
  } catch (error) {
    return { kind: "error", message: error instanceof Error ? error.message : String(error) };
  }
  if (values.help) return { kind: "help" };
  if (values.check) return { kind: "check" };
  if (values.smoke) {
    return {
      kind: "smoke",
      dataDir: values["data-dir"],
      logLevel: values["log-level"] ?? DEFAULT_LOG_LEVEL,
    };
  }
  if (values["close-window"] !== undefined) {
    const afterMs = values.after === undefined ? 8_000 : Number(values.after);
    if (!/^\d+$/.test(values["close-window"]) || !Number.isInteger(afterMs) || afterMs < 0) {
      return {
        kind: "error",
        message: "--close-window takes a window handle; --after a delay in ms",
      };
    }
    return { kind: "close-window", hwnd: values["close-window"], afterMs };
  }
  if (values.url !== undefined) {
    if (!/^https?:\/\//.test(values.url)) {
      return { kind: "error", message: `--url must start with http:// or https://: ${values.url}` };
    }
    return { kind: "open", url: values.url.replace(/\/$/, ""), dataDir: values["data-dir"] };
  }
  const port = values.port === undefined ? DEFAULT_PORT : Number(values.port);
  // --serve may take port 0 (a throwaway server for --smoke); the window itself needs a real port.
  const lowest = values.serve ? 0 : 1;
  if (!Number.isInteger(port) || port < lowest || port > 65535) {
    return { kind: "error", message: `bad port: ${values.port}` };
  }
  if (values.serve) {
    return {
      kind: "serve",
      port,
      dataDir: values["data-dir"],
      logLevel: values["log-level"] ?? DEFAULT_LOG_LEVEL,
      publicUrl: values["public-url"],
      ...(values["log-to-file"] ? { logToFile: true } : {}),
    };
  }
  return {
    kind: "laptop",
    port,
    dataDir: values["data-dir"],
    logLevel: values["log-level"] ?? DEFAULT_LOG_LEVEL,
  };
}

/** The window's origin for laptop mode: localhost (a valid passkey RP ID, unlike 127.0.0.1). */
export function laptopUrl(port: number): string {
  return `http://localhost:${port}`;
}

/**
 * Where previews go (ADR-0197): the app's own port plus one. The app's window is one origin and what
 * it previews is another. For a random port (--smoke) it is left to the server to find one too.
 */
export function previewPortFor(port: number): number | undefined {
  if (port === 0) return undefined;
  return port === 65535 ? port - 1 : port + 1;
}

/** True when a Perch api answers at the origin (any mode); false for nothing, or something else. */
export async function probePerch(
  url: string,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 1500,
): Promise<boolean> {
  try {
    const res = await fetchImpl(`${url}/api/health`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return false;
    const body = (await res.json()) as { status?: unknown; mode?: unknown };
    return body.status === "ok" && typeof body.mode === "string";
  } catch {
    return false;
  }
}

export type WindowRequest = {
  url: string;
  /** A page to show instead of the one at `url`. */
  html?: string;
  title: string;
  dataDir: string;
  width?: number;
  height?: number;
  /** Called after every page load with the loaded URL. */
  onLoaded?: (url: string) => void;
  /** Close the window after the first page load (--smoke). */
  closeAfterLoad?: boolean;
  /** Where page loads cannot be observed (Windows), close the window after this long instead. */
  closeAfterMs?: number;
  /** One line per step and event, for --smoke and for finding out where a platform stalls. */
  trace?: (line: string) => void;
};

export type LaptopHandle = { url: string; dataDir: string; stop(): Promise<void> };

export type OpenedWindowReport = {
  /** The URL of the first finished page load; null where the shell cannot observe page loads. */
  loaded: string | null;
  /** Whether page-load events reach the shell on this platform (false on Windows). */
  pageEvents: boolean;
};

export type DesktopDeps = {
  startLaptop: (options: {
    dataDir?: string;
    port: number;
    host: string;
    publicUrl: string;
    logLevel: string;
    /** Tried first for previews; a free port when something else has it. */
    defaultPreviewPort?: number | undefined;
  }) => Promise<LaptopHandle>;
  /** Opens the window and resolves when it has been closed, with what it could observe. */
  openWindow: (request: WindowRequest) => Promise<OpenedWindowReport>;
  /** Loads the platform webview; throws when it cannot. */
  checkWebview: () => Promise<string>;
  isPerchAt: (url: string) => Promise<boolean>;
  dataDirFrom: (flag?: string) => string;
  /** A fresh throwaway directory (--smoke never touches ~/.perch). */
  tempDir: () => string;
  /** --serve: resolves when the parent closes stdin or the process is asked to stop. */
  holdUntilReleased: () => Promise<void>;
  /** Resolves when somebody asks the app to stop from outside its window: a signal. */
  askedToStop: () => Promise<void>;
  /** Shows why Perch did not start where there is no terminal to read it in; else does nothing. */
  showFailure: (text: string) => Promise<void>;
  /** --close-window: after the delay, closes the window with that native handle (Windows). */
  postWindowClose: (hwnd: string, afterMs: number) => Promise<void>;
  log: (line: string) => void;
  error: (line: string) => void;
};

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * What a start that failed for its port says, in @perch/api/server's words or the system's; matched on
 * the sentence because it arrives from the child process as text. What else can stop one (a data
 * directory another Perch holds, a database from a newer one) has a sentence that is the whole story.
 */
const ABOUT_PORT = /EADDRINUSE|\bport \d+/;

/** @perch/cli/data-lock.ts's refusal, which names the holder and, once it serves one, its address. */
const HELD = /is in use by another Perch \((?:[^)]*, at (\S+)\))?/;

/** How long a Perch that is closing is waited for. */
const CLOSING_MS = 10_000;

/**
 * Starts laptop mode, after the one that is just closing: Quit ends the app before its server has
 * closed the database, and people open an app again at once. One that still answers is not closing.
 */
async function startWhenFree(
  deps: DesktopDeps,
  options: Parameters<DesktopDeps["startLaptop"]>[0],
  givenUp: () => boolean,
): Promise<LaptopHandle> {
  const until = Date.now() + CLOSING_MS;
  for (;;) {
    try {
      return await deps.startLaptop(options);
    } catch (error) {
      const held = HELD.exec(message(error));
      if (!held || givenUp() || Date.now() > until) throw error;
      if (held[1] && (await deps.isPerchAt(held[1]))) throw error;
      await Bun.sleep(200);
    }
  }
}

/** Says what went wrong, where there is a terminal and where there is not. */
async function failed(deps: DesktopDeps, why: string): Promise<void> {
  deps.error(`perch-desktop: ${why}`);
  await deps.showFailure(why);
}

/** The app's window, until it is closed; one that cannot be opened (no webview here) is said. */
async function show(deps: DesktopDeps, at: { url: string; dataDir: string }): Promise<number> {
  try {
    await deps.openWindow({ ...at, title: WINDOW_TITLE });
    return 0;
  } catch (error) {
    await failed(deps, `the window could not be opened: ${message(error)}`);
    return 1;
  }
}

export async function runDesktop(argv: string[], deps: DesktopDeps): Promise<number> {
  const args = parseDesktopArgs(argv);
  switch (args.kind) {
    case "help":
      deps.log(HELP);
      return 0;
    case "error":
      deps.error(`${args.message}\n\n${HELP}`);
      return 2;
    case "check":
      try {
        deps.log(`webview: ${await deps.checkWebview()}`);
        return 0;
      } catch (error) {
        deps.error(`webview: ${message(error)}`);
        return 1;
      }
    case "smoke": {
      // The self-test: a throwaway laptop mode on a random port, one window, closed after the first
      // page load. Exit 0 when the app loaded; 3 when the window closed before that; 1 on a boot error.
      const trace = (line: string) =>
        deps.error(`[perch-desktop] ${new Date().toISOString()} ${line}`);
      const dataDir = args.dataDir ?? deps.tempDir();
      let laptop: LaptopHandle;
      try {
        laptop = await deps.startLaptop({
          dataDir,
          port: 0,
          host: "127.0.0.1",
          publicUrl: "http://localhost:0",
          logLevel: args.logLevel,
        });
      } catch (error) {
        deps.error(`perch-desktop: smoke could not start laptop mode: ${message(error)}`);
        return 1;
      }
      trace(`laptop mode at ${laptop.url}`);
      let report: OpenedWindowReport;
      try {
        report = await deps.openWindow({
          url: laptop.url,
          title: `${WINDOW_TITLE} smoke`,
          dataDir,
          closeAfterLoad: true,
          trace,
        });
      } catch (error) {
        deps.error(`perch-desktop: smoke could not open a window: ${message(error)}`);
        return 1;
      } finally {
        await laptop.stop();
      }
      // Where the shell sees page loads, one must have finished; elsewhere the window closing cleanly
      // is the shell's part and the caller checks the server's request log for the page.
      const ok = report.pageEvents ? report.loaded !== null : true;
      deps.log(
        JSON.stringify({
          smoke: ok ? "ok" : "closed-before-load",
          url: laptop.url,
          loaded: report.loaded,
          pageEvents: report.pageEvents,
        }),
      );
      return ok ? 0 : 3;
    }
    case "serve": {
      // The server half of the app on Windows (laptop-child.ts): one JSON line when it listens,
      // then it waits for its parent to close stdin.
      let laptop: LaptopHandle;
      try {
        laptop = await deps.startLaptop({
          dataDir: args.dataDir,
          port: args.port,
          host: "127.0.0.1",
          publicUrl: args.publicUrl ?? laptopUrl(args.port),
          logLevel: args.logLevel,
          defaultPreviewPort: previewPortFor(args.port),
        });
      } catch (error) {
        // For the parent, which says it to the person (laptop-child.ts).
        deps.log(JSON.stringify({ serve: "failed", reason: message(error) }));
        return 1;
      }
      deps.log(JSON.stringify({ serve: "ready", url: laptop.url, dataDir: laptop.dataDir }));
      await deps.holdUntilReleased();
      await laptop.stop();
      return 0;
    }
    case "close-window":
      await deps.postWindowClose(args.hwnd, args.afterMs);
      return 0;
    case "open":
      return show(deps, { url: args.url, dataDir: deps.dataDirFrom(args.dataDir) });
    case "laptop": {
      const url = laptopUrl(args.port);
      const dataDir = deps.dataDirFrom(args.dataDir);
      // A signal goes before whatever window is open: that is no reason to leave the database and the
      // dev servers as a crash would, nor to stay.
      let asked = false;
      const stopped = deps.askedToStop().then(() => {
        asked = true;
        return 0;
      });
      if (await deps.isPerchAt(url)) {
        // A second launch, or `perch dev --port` on the same port: one server, one more window.
        deps.log(`perch-desktop: attaching to the Perch already at ${url}`);
        return Promise.race([show(deps, { url, dataDir }), stopped]);
      }
      let laptop: LaptopHandle;
      try {
        const options = {
          dataDir: args.dataDir,
          port: args.port,
          host: "127.0.0.1",
          publicUrl: url,
          logLevel: args.logLevel,
          defaultPreviewPort: previewPortFor(args.port),
        };
        laptop = await startWhenFree(deps, options, () => asked);
      } catch (error) {
        const why = message(error);
        const told = failed(
          deps,
          ABOUT_PORT.test(why)
            ? `laptop mode could not start at ${url}: ${why}\n` +
                `  Is something else listening on port ${args.port}? Close it, or pass --port.`
            : why,
        );
        await Promise.race([told, stopped]);
        return 1;
      }
      deps.log(`perch-desktop: ${laptop.url}\n  data: ${laptop.dataDir}`);
      try {
        if (asked) return 0;
        return await Promise.race([
          show(deps, { url: laptop.url, dataDir: laptop.dataDir }),
          stopped,
        ]);
      } finally {
        await laptop.stop();
      }
    }
  }
}
