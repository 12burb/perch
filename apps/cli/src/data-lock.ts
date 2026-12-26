/**
 * One Perch per data directory (ADR-0175).
 *
 * PGlite does not refuse a second opener: two processes on the same files both succeed, and
 * whichever closes last writes its view over the other's committed work. So everything in laptop
 * mode that opens `<dataDir>/data` — `perch dev`, `perch demo`, the desktop app, `perch doctor`'s
 * database check, `perch backup` and `perch restore` — first creates `<dataDir>/perch.lock` with
 * O_EXCL and keeps it for as long as it has the database open.
 *
 * On Linux the kernel's lock on `<dataDir>/perch.flock` decides (ADR-0195). It holds between two
 * containers on one volume, where the other's pid means nothing, and it goes with its holder, so
 * a killed Perch leaves nothing to clear. That file is never removed: a lock on a deleted file is
 * no lock.
 *
 * perch.lock says who holds the directory (pid, when it started, what it is, and the URL once it
 * serves one). Where the kernel cannot be asked, and for a Perch from before it was, that file
 * decides: it is a leftover, and taken over, only when its pid is no longer running — or when it is
 * this process's own pid and this process never took it, which is how a container that always
 * starts as pid 1 finds the lock its crashed predecessor left. A pid from the other side of a
 * container's wall says nothing either way, so that holder is believed.
 */
import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { takeKernelLock } from "./flock.ts";

export type LockHolder = {
  pid: number;
  startedAt: string;
  command: string;
  url?: string;
  /** The machine or container the holder runs in. */
  host?: string;
  /** Held with the kernel's lock too, so without that lock this file is a leftover. */
  kernel?: boolean;
};

/** The lock file's contents, checked field by field; anything else is not a holder. */
function asHolder(value: unknown): LockHolder | null {
  if (!value || typeof value !== "object") return null;
  const { pid, startedAt, command, url, host, kernel } = value as Record<string, unknown>;
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return null;
  if (typeof startedAt !== "string" || typeof command !== "string") return null;
  if (url !== undefined && typeof url !== "string") return null;
  if (host !== undefined && typeof host !== "string") return null;
  return {
    pid,
    startedAt,
    command,
    ...(url === undefined ? {} : { url }),
    ...(host === undefined ? {} : { host }),
    ...(kernel === true ? { kernel } : {}),
  };
}

/** Who has the directory, in words: "perch dev, pid 41, at http://localhost:3000". */
export function describeHolder(holder: LockHolder): string {
  const elsewhere = holder.host !== undefined && holder.host !== hostname();
  const pid = holder.pid > 0 ? `, pid ${holder.pid}` : "";
  return `${holder.command}${pid}${elsewhere ? ` on ${holder.host}` : ""}${holder.url ? `, at ${holder.url}` : ""}`;
}

export class DataDirInUse extends Error {
  constructor(
    readonly dataDir: string,
    readonly holder: LockHolder,
    /** Whether the kernel said so; otherwise it is the lock file's word. */
    certain = false,
  ) {
    const unsure =
      !certain && pidMeansNothing(holder)
        ? ` (if it is not running any more, remove ${lockFile(dataDir)})`
        : "";
    super(
      `${dataDir} is in use by another Perch (${describeHolder(holder)}); stop it first${unsure}, or pass --data-dir`,
    );
    this.name = "DataDirInUse";
  }
}

export type DataDirLock = {
  readonly path: string;
  /** Adds what the holder is serving, for the message a second opener sees. */
  describe(extra: { url: string }): void;
  /** Removes the lock; idempotent. */
  release(): void;
};

/** The lock files this process holds, so a leftover with this pid is not mistaken for one. */
const held = new Set<string>();

export function lockFile(dataDir: string): string {
  return join(dataDir, "perch.lock");
}

function readHolder(path: string): LockHolder | null {
  try {
    return asHolder(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    return null;
  }
}

/** Whether a process with this pid exists (EPERM: it does, and belongs to someone else). */
function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function kernelLockFile(dataDir: string): string {
  return join(dataDir, "perch.flock");
}

/**
 * Whether the holder may be on the other side of a container's wall, where its pid is not one of
 * ours: this is the one-container image, looking at a Perch on the machine around it that cannot
 * ask the kernel (macOS, Windows, a release from before it was asked); or this is that Perch,
 * looking at one that could.
 */
function pidMeansNothing(holder: LockHolder): boolean {
  if (holder.host === hostname()) return false;
  return holder.kernel === true || Boolean(process.env.PERCH_CONTAINER_IMAGE);
}

/** Who perch.lock says holds the directory, judged by whether that pid is running here. */
function holderByPid(path: string): LockHolder | null {
  const holder = readHolder(path);
  if (!holder || pidMeansNothing(holder)) return holder;
  if (holder.pid === process.pid) return held.has(path) ? holder : null;
  return running(holder.pid) ? holder : null;
}

/**
 * Who has the kernel's lock. The holder writes perch.lock right after taking it, so a file that is
 * not there yet is looked for again before the answer is that nobody knows.
 */
function holderByKernel(path: string): LockHolder {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const holder = readHolder(path);
    if (holder) return holder;
    Bun.sleepSync(25);
  }
  return { pid: 0, startedAt: "", command: "one that is just starting" };
}

/**
 * Takes the data directory for this process, or throws `DataDirInUse` naming who has it. `command`
 * is what a second opener is told is holding it ("perch dev", "perch backup").
 */
export function lockDataDir(dataDir: string, command: string): DataDirLock {
  mkdirSync(dataDir, { recursive: true });
  const path = lockFile(dataDir);
  const taken = takeKernelLock(kernelLockFile(dataDir));
  if (taken === "busy") throw new DataDirInUse(dataDir, holderByKernel(path), true);
  const kernel = taken === "unsupported" ? null : taken;
  const holder: LockHolder = {
    pid: process.pid,
    startedAt: new Date().toISOString(),
    command,
    host: hostname(),
    ...(kernel ? { kernel: true } : {}),
  };
  try {
    writeLockFile(path, dataDir, holder, kernel !== null);
  } catch (error) {
    kernel?.release();
    throw error;
  }
  held.add(path);
  // A process that exits without stopping (process.exit on an error path) still lets go.
  const onExit = () => release();
  process.once("exit", onExit);
  let released = false;
  function release(): void {
    if (released) return;
    released = true;
    held.delete(path);
    process.removeListener("exit", onExit);
    // Only our own lock: never one a later process has taken since. The kernel's goes last, so the
    // next holder's file is never the one removed here.
    if (readHolder(path)?.pid === process.pid) rmSync(path, { force: true });
    kernel?.release();
  }
  return {
    path,
    describe(extra) {
      if (released) return;
      Object.assign(holder, extra);
      writeFileSync(path, JSON.stringify(holder), { mode: 0o600 });
    },
    release,
  };
}

/** Creates perch.lock for `holder`, or throws `DataDirInUse` when the one there is not a leftover. */
function writeLockFile(path: string, dataDir: string, holder: LockHolder, kernel: boolean): void {
  for (let attempt = 0; ; attempt += 1) {
    try {
      const fd = openSync(path, "wx", 0o600);
      try {
        writeSync(fd, JSON.stringify(holder));
      } finally {
        closeSync(fd);
      }
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST" || attempt > 0) throw error;
      // With the kernel's lock in hand, a file whose holder had that lock too is a leftover.
      const current = kernel && readHolder(path)?.kernel ? null : holderByPid(path);
      if (current) throw new DataDirInUse(dataDir, current);
      // A leftover from a process that is gone: removed, and the exclusive create tried once more
      // (a second process doing the same at the same moment loses that create and is refused).
      rmSync(path, { force: true });
    }
  }
}
