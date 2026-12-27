/**
 * The project volumes, added to a backup by the one process that can see them (task 4.4).
 *
 * `apps/api` never mounts the projects volume — the supervisor does (spec §1.6, ADR-0067) — so a
 * backup is taken in two halves: the api writes the database, the files and the manifest, then
 * asks here for the working copies. They are a tarball beside the dump, and the manifest is
 * rewritten to say so when it lands. A restore has the same two halves, and this one's is
 * `restore-projects`.
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { errorText } from "@perch/db";
import type { Logger } from "pino";
import { readManifest } from "../services/backups.ts";
import { Swap } from "../services/swap.ts";

export type VolumeBackup = { file: string; bytes: number; projects: number };

/** What tar says of a file that was written or removed while it was reading it. */
const MOVED = /file changed as we read it|File removed before we read it|File shrank by/;

/** Where the supervisor has the volume, as the compose file mounts it. */
const PROJECTS_VOLUME = "/data/projects";
/** What a restore unpacks into, inside the volume, before anything is put in its place. */
const STAGING = ".perch-restore";

function directoriesIn(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
    .map((entry) => entry.name);
}

/** How many projects have files here: the volume holds `<workspace>/<project>/`. */
export function projectsIn(dir: string): number {
  if (!existsSync(dir)) return 0;
  return directoriesIn(dir).reduce(
    (sum, workspace) => sum + directoriesIn(join(dir, workspace)).length,
    0,
  );
}

export async function backupVolumes(
  dir: string,
  log: Logger,
  options: { projects?: string } = {},
): Promise<VolumeBackup> {
  const source = options.projects ?? PROJECTS_VOLUME;
  const file = "projects.tar.gz";
  // Under another name until it is whole: a supervisor stopped half way leaves nothing that looks
  // like the archive.
  const out = join(dir, `${file}.partial`);
  const projects = projectsIn(source);
  if (projects === 0) {
    log.info({ source }, "no project volumes to back up");
    return patch(dir, { file, bytes: 0, projects: 0 });
  }
  // tar rather than a walk in TypeScript: it keeps symlinks, modes and hard links, which a
  // checked-out repository has and a naive copy quietly loses. Members own their files now
  // (ADR-0171) and one of them may have made a file private (mode 600): that file is left out and
  // said so, rather than the whole night's backup failing on it.
  // The supervisor's container has GNU's tar, which has to be told to go on. A Mac's, where somebody
  // works on Perch, goes on by itself and does not know the word.
  const goOn = process.platform === "linux" ? ["--ignore-failed-read"] : [];
  const proc = Bun.spawn(
    ["tar", ...goOn, `--exclude=./${STAGING}`, "-czf", out, "-C", source, "."],
    {
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
  // GNU tar answers 1 when files changed or went away while it read them: people and agents go on
  // working during a backup, and the archive is whole apart from what moved. 2 is a failure.
  const moved = stderr.split("\n").filter((line) => MOVED.test(line));
  if (code !== 0 && !(code === 1 && moved.length > 0)) {
    throw new Error(`tar exited with ${code}: ${stderr.trim()}`);
  }
  if (moved.length > 0) {
    log.info({ source, moved: moved.length }, "some project files changed while they were read");
  }
  const unreadable = stderr
    .split("\n")
    .filter((line) => /Cannot open|Permission denied/.test(line));
  if (unreadable.length > 0) {
    log.warn(
      { source, unreadable: unreadable.length, first: unreadable[0] },
      "some project files were not readable by the supervisor and are not in the backup",
    );
  }
  renameSync(out, join(dir, file));
  return patch(dir, { file, bytes: statSync(join(dir, file)).size, projects });
}

/** Writes what happened into the manifest the api already left there. */
function patch(dir: string, result: VolumeBackup): VolumeBackup {
  const path = join(dir, "manifest.json");
  if (!existsSync(path)) return result;
  const manifest = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  manifest.projects = result;
  // Beside it and renamed: without a manifest that reads, the whole backup is none.
  writeFileSync(`${path}.partial`, `${JSON.stringify(manifest, null, 2)}\n`);
  renameSync(`${path}.partial`, path);
  return result;
}

/** The projects' files of a backup, unpacked beside the places they belong in. */
export type StagedVolumes = {
  projects: number;
  moves: Array<{ place: string; restored: string }>;
  /** Removes what has not been moved into its place. */
  discard: () => void;
};

/**
 * Unpacks the projects' files of a backup inside the volume, and refuses when any of their places is
 * taken: nothing of what is there has been touched by then. The files are the supervisor's own
 * afterwards, as in a volume from before members had their own uids, and are marked as such: the runner
 * makes such a project its workspace's when it starts (ADR-0171).
 */
export async function stageVolumes(
  dir: string,
  options: { projects?: string } = {},
): Promise<StagedVolumes> {
  const target = options.projects ?? PROJECTS_VOLUME;
  const { projects } = readManifest(dir);
  if (!projects || projects.projects === 0) return { projects: 0, moves: [], discard: () => {} };
  const archive = join(dir, projects.file);
  if (!existsSync(archive)) throw new Error(`${dir} has no ${projects.file}`);
  if (!existsSync(target)) throw new Error(`there is no projects volume at ${target}`);
  const staging = resolve(target, STAGING);
  const discard = () => rmSync(staging, { recursive: true, force: true });
  discard();
  mkdirSync(staging, { mode: 0o700 });
  try {
    // The archive by its name alone: some tars take what is before the colon of `C:\…` for a host.
    const proc = Bun.spawn(["tar", "--no-same-owner", "-xpzf", projects.file, "-C", staging], {
      cwd: dir,
      stdout: "ignore",
      stderr: "pipe",
    });
    const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
    if (code !== 0) throw new Error(`tar could not read ${archive}: ${stderr.trim()}`);
    const workspaces = directoriesIn(staging);
    const taken = workspaces.filter(
      (one) => existsSync(join(target, one)) && readdirSync(join(target, one)).length > 0,
    );
    if (taken.length > 0) {
      throw new Error(
        `${target} has files of these workspaces already, and a restore does not write over them; move them away first: ${taken.join(", ")}`,
      );
    }
    for (const one of workspaces) {
      // Setgid is how a runner knows that what is inside has been the members' since it was written.
      const inside = directoriesIn(join(staging, one)).map((name) => join(staging, one, name));
      for (const dir of [join(staging, one), ...inside]) {
        chmodSync(dir, statSync(dir).mode & 0o777);
      }
    }
    return {
      projects: projects.projects,
      moves: workspaces.map((one) => ({ place: join(target, one), restored: join(staging, one) })),
      discard,
    };
  } catch (error) {
    discard();
    throw error;
  }
}

/** Puts the projects' files of a backup back into the volume, all of them or none. */
export async function restoreVolumes(
  dir: string,
  options: { projects?: string } = {},
): Promise<{ projects: number }> {
  const staged = await stageVolumes(dir, options);
  const swap = new Swap(Date.now());
  try {
    for (const { place, restored } of staged.moves) swap.put(place, restored);
  } catch (error) {
    swap.undo();
    throw error;
  } finally {
    staged.discard();
  }
  swap.forget(null);
  return { projects: staged.projects };
}

/** `docker compose run --rm supervisor restore-projects <dir>`; returns the process's exit code. */
export async function restoreProjectsEntrypoint(argv: string[]): Promise<number> {
  const [dir, ...more] = argv;
  if (!dir || dir.startsWith("--") || more.length > 0) {
    console.error("usage: restore-projects <backup-dir>");
    return 2;
  }
  try {
    const { projects } = await restoreVolumes(dir);
    console.log(
      projects > 0
        ? `restored the files of ${projects} projects from ${dir}`
        : `${dir} holds no project files`,
    );
    return 0;
  } catch (error) {
    console.error(errorText(error));
    return 1;
  }
}
