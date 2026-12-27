/**
 * What an agent started, and ending it (ADR-0213).
 *
 * An agent runs a dev server, a watcher, a build, and goes; what it ran keeps its port and its
 * memory. A signal to the agent's process does not reach it, nor does one to its process group: tools
 * are started in groups and sessions of their own, and a program put in the background outlives the
 * shell that did it. So everything an agent starts carries a mark in its environment, which children
 * inherit and which /proc shows. Where there is no /proc, its group and its descendants have to do.
 */
import type { ChildProcess } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { platform } from "node:os";
import { descendantsOf, killTree } from "./exec.ts";
import { asProcessFs } from "./identity.ts";

const MARK = "PERCH_AGENT_MARK";

/** The environment that marks an agent as the one `mark` names. */
export function marked(mark: string): Record<string, string> {
  return { [MARK]: mark };
}

/** Agents lead a process group of their own, so that one signal reaches all of it. */
export const AGENT_SPAWN = { detached: platform() !== "win32" };

type Program = { pid: number; parent: number; name: string };

function programsOf(mark: string): Program[] {
  if (platform() !== "linux") return [];
  const found: Program[] = [];
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const env = asProcessFs(entry, () => readFileSync(`/proc/${entry}/environ`, "utf8"));
      if (!env.split("\0").some((one) => one.startsWith(`${MARK}=${mark}`))) continue;
      const stat = readFileSync(`/proc/${entry}/stat`, "utf8");
      // The name can hold spaces and parentheses; what follows starts at the last one.
      const end = stat.lastIndexOf(")");
      const fields = stat.slice(end + 2).split(" ");
      if (fields[0] === "Z") continue;
      found.push({
        pid: Number(entry),
        parent: Number(fields[1]),
        name: stat.slice(stat.indexOf("(") + 1, end),
      });
    } catch {
      // It has gone, or it is not one this runner may look at, and so not one it started.
    }
  }
  return found;
}

function kill(pids: Iterable<number>): void {
  for (const pid of pids) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // already gone
    }
  }
}

/** Ends everything with this mark: the agent if it is still there, and whatever it started. */
export function endPrograms(mark: string, proc: ChildProcess | null): void {
  if (proc?.pid !== undefined && proc.exitCode === null && proc.signalCode === null) {
    const { pid } = proc;
    const below = platform() === "darwin" ? descendantsOf(pid) : [];
    killTree({ pid, kill: (signal) => void proc.kill(signal) }, AGENT_SPAWN.detached);
    kill(below);
  }
  // Again, for what was being started while the first ones were ended.
  for (let looks = 0; looks < 3; looks++) {
    const left = programsOf(mark);
    if (left.length === 0) return;
    kill(left.map((one) => one.pid));
  }
}

/** What an agent has running now, for `endToolPrograms` to leave alone. */
export function running(mark: string): ReadonlySet<number> {
  return new Set(programsOf(mark).map((one) => one.pid));
}

const SHELL = /^(?:ba|da|z|fi|k|a)?sh$/;

/** What was running when a round began, and when its first tool was heard of. */
export type RunningBefore = { round: ReadonlySet<number>; tools: ReadonlySet<number> };

/**
 * Ends what a round's tools have started and left running, and not the agent, which goes on. An agent
 * starts helpers of its own too, its MCP servers for one: a tool's program is under a shell, or its
 * shell has gone and it is under nobody. A tool can be heard of after it has begun, so of what was
 * there by then and not when the round began, what is under nobody is a tool's as well.
 */
export function endToolPrograms(mark: string, before: RunningBefore): void {
  const all = new Map(programsOf(mark).map((one) => [one.pid, one]));
  const isTools = (one: Program): boolean => {
    if (before.round.has(one.pid)) return false;
    const parent = all.get(one.parent);
    if (parent === undefined || isTools(parent)) return true;
    return SHELL.test(one.name) && !before.tools.has(one.pid);
  };
  kill([...all.values()].filter(isTools).map((one) => one.pid));
}

/** How long an agent has to leave by itself before it is ended. */
const LEAVE_MS = 2_000;

/**
 * Ends an agent and what it started, and answers once it is gone: asked first, so that it can put
 * its conversation away. `now` is for a runner that is leaving itself and may not be there to look
 * again: what the agent started goes at once.
 */
export async function endAgent(mark: string, proc: ChildProcess, now = false): Promise<void> {
  if (now) kill(programsOf(mark).flatMap((one) => (one.pid === proc.pid ? [] : [one.pid])));
  if (proc.exitCode === null && proc.signalCode === null && proc.pid !== undefined) {
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(limit);
        resolve();
      };
      const limit = setTimeout(done, LEAVE_MS);
      proc.once("exit", done);
      proc.once("error", done);
      proc.kill("SIGTERM");
    });
  }
  const gone = proc.exitCode !== null || proc.signalCode !== null || proc.pid === undefined;
  endPrograms(mark, proc);
  if (gone) return;
  // Closed means gone: a killed process still holds its working directory until it has exited
  // (Windows refuses to remove it until then), so this waits for the exit, bounded.
  await new Promise<void>((resolve) => {
    const limit = setTimeout(resolve, 1_000);
    limit.unref?.();
    proc.once("exit", () => {
      clearTimeout(limit);
      resolve();
    });
  });
}
