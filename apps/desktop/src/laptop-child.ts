/**
 * Laptop mode in a child process of the same binary (`perch-desktop --serve`, ADR-0063). On Windows
 * the main thread owns the native run loop, so the server cannot share it; on macOS, Quit and logging
 * out end the app's process without a word to its JavaScript. The child stops when its stdin closes,
 * which is when its parent has gone, however it went: so the database is closed and the dev servers
 * are stopped (ADR-0225). When the app is killed on Windows, the system ends the child with it instead,
 * and the next start finds the database as after a crash. A process, not a worker thread, because Bun's embedded worker entrypoints
 * resolve to disk paths inside a compiled binary on Windows. The child's output is forwarded line by
 * line, once this process has a moment for it, so a log file is the child's own to write.
 */
import type { LaptopHandle } from "./desktop.ts";
import { selfCommand } from "./self.ts";

export type ChildLaptopOptions = {
  dataDir?: string;
  port: number;
  publicUrl: string;
  logLevel: string;
};

export type Forward = (stream: "out" | "err", line: string) => void;

export type ChildOptions = {
  /** This binary, unless a test says otherwise. */
  command?: () => string[];
  /** The child writes its log to the app's log file itself (sink.ts). */
  logToFile?: boolean;
  /** The environment the server, and what it starts, runs in; this process's when unset. */
  env?: () => Promise<Record<string, string | undefined>>;
};

export const SERVE_READY = "ready";
export const SERVE_FAILED = "failed";

/** How much of what a child said last is worth repeating when it died without giving a reason. */
const LAST_LINES = 8;

export const serveArgs = (options: ChildLaptopOptions, logToFile = false): string[] => [
  "--serve",
  "--port",
  String(options.port),
  "--public-url",
  options.publicUrl,
  "--log-level",
  options.logLevel,
  ...(options.dataDir ? ["--data-dir", options.dataDir] : []),
  ...(logToFile ? ["--log-to-file"] : []),
];

async function forwardLines(
  stream: ReadableStream<Uint8Array>,
  onLine: (line: string) => void,
): Promise<void> {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of stream) {
    buffer += decoder.decode(chunk, { stream: true });
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      onLine(buffer.slice(0, newline).replace(/\r$/, ""));
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf("\n");
    }
  }
  if (buffer) onLine(buffer);
}

/**
 * A `startLaptop` that runs `command --serve …` (this binary by default) and resolves once the child
 * prints its ready line, or rejects with the reason it gives. Every other line it writes is forwarded.
 */
export function childLaptopStarter(
  forward: Forward,
  { command = selfCommand, logToFile = false, env }: ChildOptions = {},
): (options: ChildLaptopOptions) => Promise<LaptopHandle> {
  return async (options) => {
    const proc = Bun.spawn([...command(), ...serveArgs(options, logToFile)], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      ...(env ? { env: await env() } : {}),
    });
    let stopping: Promise<void> | null = null;
    const stop = () => {
      stopping ??= (async () => {
        try {
          proc.stdin.end();
        } catch {
          // Already closed.
        }
        const exited = await Promise.race([
          proc.exited,
          new Promise<null>((resolve) => setTimeout(() => resolve(null), 10_000)),
        ]);
        if (exited === null) proc.kill();
        await proc.exited;
      })();
      return stopping;
    };
    return new Promise<LaptopHandle>((resolve, reject) => {
      let ready = false;
      let reason = "";
      const last: string[] = [];
      const handleOut = (line: string) => {
        if (ready || !readAnswer(line)) forward("out", line);
      };
      /** Whether the line is the child's answer to this process, and not one of its log's. */
      const readAnswer = (line: string): boolean => {
        try {
          const parsed = JSON.parse(line) as {
            serve?: string;
            url?: string;
            dataDir?: string;
            reason?: string;
          };
          if (parsed.serve === SERVE_FAILED && parsed.reason) {
            reason = parsed.reason;
            return true;
          }
          if (parsed.serve === SERVE_READY && parsed.url && parsed.dataDir) {
            ready = true;
            resolve({ url: parsed.url, dataDir: parsed.dataDir, stop });
            return true;
          }
        } catch {
          // A line that is not JSON.
        }
        return false;
      };
      const out = forwardLines(proc.stdout, handleOut).catch(() => {});
      const err = forwardLines(proc.stderr, (line) => {
        forward("err", line);
        if (!ready) last.push(line);
      }).catch(() => {});
      void proc.exited.then(async (code) => {
        // What it said last can still be on its way.
        await Promise.race([Promise.all([out, err]), Bun.sleep(1_000)]);
        if (ready) return;
        const said = last.slice(-LAST_LINES).join("\n");
        const died = `the server process exited with ${code} before it was ready`;
        reject(new Error(reason || (said ? `${died}:\n${said}` : died)));
      });
    });
  };
}
