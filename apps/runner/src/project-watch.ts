/**
 * The files of a project that Perch itself reads change with an edit, a pull, an agent, or a command
 * in a terminal, and most of those tell nobody. So the runner looks at them itself, in every project it
 * has been asked about, and says `fs.changed` for the ones that are not what they were (ADR-0216).
 */
import { statSync } from "node:fs";
import { join } from "node:path";
import { PROJECT_FILES } from "@perch/events";
import type { Notify } from "./notify.ts";
import { projectDir } from "./projects.ts";

export type ProjectWatchOptions = {
  root: string;
  notify?: Notify;
  /** How often to look; 0 is never. */
  intervalMs?: number;
};

/** Which file this is by its own account: another content is another one of these. */
function mark(path: string): string {
  try {
    const { ino, size, mtimeMs, ctimeMs } = statSync(path);
    return [ino, size, mtimeMs, ctimeMs].join();
  } catch {
    return "";
  }
}

export class ProjectWatch {
  private readonly projects = new Map<string, { dir: string; seen: Map<string, string> }>();
  private timer: Timer | null = null;

  constructor(private readonly options: ProjectWatchOptions) {}

  /** A project somebody is using. What it has at the first look is said, since nobody was told yet. */
  use(workspaceId: string, project: string): void {
    const { notify, intervalMs = 2_000 } = this.options;
    if (this.projects.has(project) || !notify || intervalMs === 0) return;
    const dir = projectDir(this.options.root, workspaceId, project);
    this.projects.set(project, { dir, seen: new Map() });
    this.timer ??= setInterval(() => this.look(notify), intervalMs);
    this.timer.unref?.();
  }

  forget(project: string): void {
    this.projects.delete(project);
  }

  /** The api that was told is another one now, or did not hear: all of it is said again. */
  again(): void {
    for (const { seen } of this.projects.values()) seen.clear();
  }

  close(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.projects.clear();
  }

  private look(notify: Notify): void {
    for (const [project, { dir, seen }] of this.projects) {
      const paths = PROJECT_FILES.filter((path) => {
        const now = mark(join(dir, path));
        const changed = seen.get(path) !== now;
        seen.set(path, now);
        return changed;
      });
      // At the first look that is all of them, there or not: one may have gone since it was read.
      if (paths.length > 0) {
        notify({ method: "fs.changed", params: { project, paths, kind: "change" } });
      }
    }
  }
}
