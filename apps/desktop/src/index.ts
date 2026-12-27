#!/usr/bin/env bun
/**
 * The perch-desktop binary (ADR-0063): Perch on this machine in its own window. Arguments and the flow
 * live in desktop.ts (testable with fakes); the native window in window.ts; laptop mode itself comes
 * from @perch/cli.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dataDirFrom, errorText, startLaptop } from "@perch/cli/laptop";
import { parseDesktopArgs, probePerch, runDesktop } from "./desktop.ts";
import { showFailure } from "./failure.ts";
import { childLaptopStarter } from "./laptop-child.ts";
import { terminalPath } from "./shell-path.ts";
import { chooseSink, fileSink } from "./sink.ts";
import { checkWebview, openWindow } from "./window.ts";

export const packageName = "@perch/desktop";

/** Resolves when the process is told to go: a service manager, a logout, `kill`, its terminal closed. */
export function signalled(): Promise<void> {
  return new Promise((resolve) => {
    for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
      process.once(signal, () => resolve());
    }
  });
}

export async function main(argv: string[]): Promise<number> {
  // The server runs in a child process of this binary (`--serve`, which always serves in-process: no
  // recursion). PERCH_DESKTOP_SERVER=inprocess has it in this one, on macOS and Linux.
  const inChild =
    (process.env.PERCH_DESKTOP_SERVER ?? "child") === "child" && !argv.includes("--serve");
  const parsed = parseDesktopArgs(argv);
  const dataDir = dataDirFrom("dataDir" in parsed ? parsed.dataDir : undefined);
  const sink = await chooseSink(dataDir);
  const windows = process.platform === "win32";
  // Whether somebody can read what is printed, and started the app where their own PATH is.
  const terminal = windows
    ? sink.file === null
    : [process.stdin, process.stdout, process.stderr].some((stream) => stream.isTTY);
  // Only where there is something to stop: a window on somebody else's server just goes.
  const askedToStop =
    parsed.kind === "laptop" || parsed.kind === "serve" ? signalled() : new Promise<void>(() => {});
  // --serve for an app that has a log file: the log goes there from here, and the parent, which may
  // have no moment to pass it on until its window closes, gets the ready line.
  const logFile = parsed.kind === "serve" && parsed.logToFile ? fileSink(dataDir) : null;
  const logTo = logFile && { write: (line: string) => logFile.out(line.trimEnd()) };
  return runDesktop(argv, {
    startLaptop: inChild
      ? childLaptopStarter((stream, line) => sink[stream](line), {
          logToFile: sink.file !== null,
          ...(terminal || windows
            ? {}
            : { env: async () => ({ ...process.env, PATH: await terminalPath() }) }),
        })
      : (options) =>
          startLaptop({ ...options, ...(logTo ? { logTo } : {}) }).catch((cause: unknown) => {
            // It goes on a screen and in a log file: without what a failed query was given (ADR-0224).
            throw new Error(errorText(cause), { cause });
          }),
    openWindow,
    checkWebview,
    isPerchAt: probePerch,
    dataDirFrom,
    tempDir: () => mkdtempSync(join(tmpdir(), "perch-desktop-smoke-")),
    holdUntilReleased: () =>
      new Promise<void>((resolve) => {
        process.stdin.on("end", () => resolve());
        process.stdin.on("close", () => resolve());
        process.stdin.resume();
        void askedToStop.then(resolve);
      }),
    askedToStop: () => askedToStop,
    showFailure: async (text) => {
      if (!terminal) await showFailure(text, openWindow);
    },
    postWindowClose: async (hwnd, afterMs) => {
      await Bun.sleep(afterMs);
      if (process.platform !== "win32") return;
      const { dlopen, FFIType } = await import("bun:ffi");
      const user32 = dlopen("user32.dll", {
        PostMessageW: {
          args: [FFIType.u64, FFIType.u32, FFIType.u64, FFIType.i64],
          returns: FFIType.i32,
        },
      });
      const WM_CLOSE = 0x0010;
      user32.symbols.PostMessageW(BigInt(hwnd), WM_CLOSE, 0n, 0n);
    },
    log: sink.out,
    error: sink.err,
  });
}

if (import.meta.main) {
  process.exit(await main(process.argv.slice(2)));
}
