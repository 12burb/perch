/**
 * The PATH a person has in their terminal, for an app that was not started from one. macOS gives an app
 * opened from Finder or the Dock the system's own four directories, and a Linux session often little
 * more, while the agents' CLIs, node and bun are where Homebrew and npm put them. The person's shell is
 * what knows, so it is asked, once, the way editors do.
 */
import { existsSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";

/** Around the answer, since what a profile prints of its own comes before it. */
const MARK = "_perch_path_";
/** A profile that takes longer than this is not waited for. */
const TIMEOUT_MS = 3_000;

type Asked = { shell?: string; timeoutMs?: number };

/** The PATH of the person's login shell; null when it cannot say. */
export async function loginShellPath(options: Asked = {}): Promise<string | null> {
  const shell = options.shell ?? process.env.SHELL ?? userInfo().shell;
  if (!shell) return null;
  try {
    const proc = Bun.spawn([shell, "-ilc", `echo ${MARK}; printenv PATH; echo ${MARK}`], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      env: process.env,
      // In a session of its own: an interactive shell takes the terminal it finds, and stops its whole
      // process group, this app included, when that is somebody else's (`perch-desktop > log &`).
      detached: true,
    });
    const read = async () => {
      let said = "";
      const decoder = new TextDecoder();
      for await (const chunk of proc.stdout) {
        said += decoder.decode(chunk, { stream: true });
        const answer = said.split(`${MARK}\n`);
        if (answer.length > 2) return answer[1]?.trim() || null;
      }
      return null;
    };
    // Something a profile started can outlive the shell and keep the pipe open, so neither the end of
    // the shell nor the end of its output is waited for.
    const late = Bun.sleep(options.timeoutMs ?? TIMEOUT_MS).then(() => null);
    const path = await Promise.race([read().catch(() => null), late]);
    end(proc.pid);
    return path;
  } catch {
    // No such shell.
    return null;
  }
}

/** Ends the shell and what its profile started with it. */
function end(session: number): void {
  try {
    process.kill(-session, "SIGKILL");
  } catch {
    // They have ended by themselves.
  }
}

/** This process's PATH with the shell's before it, and where such programs usually are after it. */
export async function terminalPath(options: Asked = {}): Promise<string> {
  const usual = [
    "/opt/homebrew/bin",
    "/usr/local/bin",
    join(homedir(), ".local", "bin"),
    join(homedir(), ".bun", "bin"),
  ].filter(existsSync);
  const dirs = [
    ...((await loginShellPath(options)) ?? "").split(":"),
    ...(process.env.PATH ?? "").split(":"),
    ...usual,
  ];
  return [...new Set(dirs.filter(Boolean))].join(":");
}
