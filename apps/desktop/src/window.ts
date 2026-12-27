/**
 * The native window (ADR-0063): @webviewjs/webview drives the platform webview (WebView2 on Windows,
 * WebKit on macOS, WebKitGTK on Linux) from Bun through N-API. The addon is imported lazily so
 * --help and the unit tests never touch it, and the event loop is pumped from a timer so the in-process
 * server keeps serving while the window is open.
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { ownDataDir } from "@perch/cli/laptop";
import iconRgba from "../assets/icon-128.rgba" with { type: "file" };
import type { WindowRequest } from "./desktop.ts";
import { selfCommand } from "./self.ts";

/** Without a menu, macOS gives the app neither Cmd+Q nor the Edit shortcuts inside the webview. */
const MAC_MENU = {
  items: [
    {
      label: "Perch",
      submenu: {
        items: [
          { role: "about" },
          { role: "separator" },
          { role: "hide" },
          { role: "hideothers" },
          { role: "showall" },
          { role: "separator" },
          { role: "quit" },
        ],
      },
    },
    {
      label: "Edit",
      submenu: {
        items: [
          { role: "undo" },
          { role: "redo" },
          { role: "separator" },
          { role: "cut" },
          { role: "copy" },
          { role: "paste" },
          { role: "selectall" },
        ],
      },
    },
    {
      label: "Window",
      submenu: {
        items: [
          { role: "minimize" },
          { role: "maximize" },
          { role: "fullscreen" },
          { role: "separator" },
          { role: "close" },
        ],
      },
    },
  ],
};

/**
 * Why the addon did not load. Its own sentence is about npm, for whoever installed it as a package;
 * what the system said, that a library is not there, is somewhere among the causes.
 */
export function whyNoWebview(error: unknown): string {
  const causes: Error[] = [];
  for (let one = error; one instanceof Error && causes.length < 20; one = one.cause)
    causes.push(one);
  const missing = causes.find((one) =>
    /cannot open shared object|\.so\b.*not found/.test(one.message),
  );
  if (!missing) return causes[0]?.message ?? String(error);
  return `${missing.message}. The app needs WebKitGTK and libxdo: libwebkit2gtk-4.1-0 and libxdo3 on Debian and Ubuntu, webkit2gtk4.1 and libxdo on Fedora, webkit2gtk-4.1 and xdotool on Arch`;
}

/** The addon, which is loaded when a window is wanted and not before. */
async function addon(): Promise<typeof import("@webviewjs/webview")> {
  try {
    return await import("@webviewjs/webview");
  } catch (error) {
    throw new Error(whyNoWebview(error), { cause: error });
  }
}

/**
 * Loads the addon and the system webview it links; the message names the platform and the engine
 * version for --check (on Windows an empty version means no WebView2 runtime).
 */
export async function checkWebview(): Promise<string> {
  const mod = (await addon()) as { getWebviewVersion?: () => string };
  let version = "";
  try {
    version = mod.getWebviewVersion?.() ?? "";
  } catch (error) {
    version = `unknown (${error instanceof Error ? error.message : String(error)})`;
  }
  return `${process.platform}-${process.arch} ok (@webviewjs/webview, engine ${version || "unknown"})`;
}

/** Where the window keeps cookies, storage, and cache: beside the rest of the laptop-mode data. */
export function browsingDataDir(dataDir: string): string {
  return join(dataDir, "desktop", "webview");
}

export type OpenedWindow = {
  /** The URL of the first finished page load; null where the shell cannot observe page loads. */
  loaded: string | null;
  /** Whether page-load events reach the shell on this platform (false on Windows). */
  pageEvents: boolean;
};

type Created = {
  app: import("@webviewjs/webview").Application;
  win: import("@webviewjs/webview").BrowserWindow;
  webview: import("@webviewjs/webview").Webview;
};

async function createWindow(
  options: WindowRequest,
  trace: (line: string) => void,
): Promise<Created> {
  const { Application } = await addon();
  trace("addon loaded");
  // The WebContext owns cookies, storage, and cache for every engine (on Windows it is the WebView2
  // user data folder, which must be writable, so never beside the executable).
  const dataDirectory = browsingDataDir(options.dataDir);
  ownDataDir(options.dataDir);
  mkdirSync(dataDirectory, { recursive: true });
  const app = new Application();
  trace("application created");
  if (process.platform === "darwin") app.setMenu(MAC_MENU);
  const win = app.createBrowserWindow({
    title: options.title,
    width: options.width ?? 1280,
    height: options.height ?? 800,
  });
  trace("window created");
  if (process.platform !== "darwin") {
    // The .app bundle carries the macOS icon; elsewhere the window shows the embedded pixels.
    win.setWindowIcon(await Bun.file(iconRgba).bytes(), 128, 128);
    trace("window icon set");
  }
  const context = app.createWebContext({ dataDirectory });
  trace(`web context at ${dataDirectory}`);
  const webview = win.createWebview({
    ...(options.html === undefined ? { url: options.url } : { html: options.html }),
    webContext: context,
  });
  trace(`webview created for ${options.url}`);
  return { app, win, webview };
}

/**
 * Windows: the native run loop on this thread (the server runs in a child process, laptop-child.ts).
 * The addon's timer-driven pump is unreliable here: tao's `run_return` only leaves its loop when a
 * message arrives after the exit flag is set, and the internal paint that carries MainEventsCleared
 * can be starved, which left a blank window and a frozen JavaScript thread in CI. `runSync()` returns
 * when the last window has been destroyed. Page events cannot reach JavaScript meanwhile; a smoke
 * closes the window from a helper thread after `closeAfterMs`.
 */
async function openWindowNative(
  options: WindowRequest,
  trace: (line: string) => void,
): Promise<OpenedWindow> {
  const { app, win } = await createWindow(options, trace);
  let closer: ReturnType<typeof Bun.spawn> | null = null;
  if (options.closeAfterLoad) {
    // Another process of this binary posts WM_CLOSE after the delay (--close-window).
    const afterMs = options.closeAfterMs ?? 8_000;
    closer = Bun.spawn(
      [
        ...selfCommand(),
        "--close-window",
        win.getNativeHandleAnyThread().toString(),
        "--after",
        String(afterMs),
      ],
      { stdout: "ignore", stderr: "ignore" },
    );
    trace(`smoke: the window closes after ${afterMs} ms`);
  }
  trace("entering the native run loop");
  app.runSync();
  trace("native run loop returned: the window closed");
  closer?.kill();
  return { loaded: null, pageEvents: false };
}

/** macOS and Linux: the addon's timer-driven pump, so the in-process server keeps serving. */
async function openWindowPumped(
  options: WindowRequest,
  trace: (line: string) => void,
): Promise<OpenedWindow> {
  const { app, win, webview } = await createWindow(options, trace);
  return new Promise<OpenedWindow>((resolve) => {
    let done = false;
    let ticks = 0;
    let loadStarted = false;
    let navigated = false;
    let loaded: string | null = null;
    const finish = (why: string) => {
      if (done) return;
      done = true;
      trace(`closing: ${why}`);
      clearInterval(pump);
      clearInterval(liveness);
      clearTimeout(retry);
      try {
        app.exit();
      } catch {
        // The loop already reported the app gone; exit after that is best effort.
      }
      resolve({ loaded, pageEvents: true });
    };
    // The documented equivalent of app.run(): pump the OS queue from a timer; false means the last
    // window closed.
    const pump = setInterval(() => {
      ticks += 1;
      if (!app.pumpEvents()) finish("the event loop reported exit");
      else if (ticks === 1) trace("event loop pumping");
    }, 16);
    // A webview that dropped the navigation requested at creation gets one more loadUrl after 1.5 s.
    const retry = setTimeout(() => {
      if (done || navigated || loadStarted || options.html !== undefined) return;
      trace(`no navigation yet: loading ${options.url} again`);
      webview.loadUrl(options.url);
    }, 1_500);
    // With a trace: a liveness line every 5 s.
    const liveness = setInterval(() => {
      if (!options.trace) return;
      trace(`alive: ${ticks} ticks, visible=${win.isVisible()}, url=${webview.url() ?? "none"}`);
    }, 5_000);
    win.on("close", () => finish("window closed"));
    webview.on("page-load-started", (event) => {
      loadStarted = true;
      trace(`page load started ${event.url ?? ""}`);
    });
    webview.on("navigation", (event) => {
      navigated = true;
      trace(`navigation ${event.url ?? ""}`);
    });
    webview.on("page-load-finished", (event) => {
      const url = event.url ?? webview.url() ?? "";
      loaded ??= url;
      trace(`page load finished ${url}`);
      options.onLoaded?.(url);
      if (options.closeAfterLoad) finish("closeAfterLoad");
    });
  });
}

/** Opens the window and resolves when it has been closed. */
export function openWindow(options: WindowRequest): Promise<OpenedWindow> {
  const trace = options.trace ?? (() => {});
  return process.platform === "win32"
    ? openWindowNative(options, trace)
    : openWindowPumped(options, trace);
}
