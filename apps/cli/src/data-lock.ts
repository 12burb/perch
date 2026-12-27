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
 * decides: it is a leftover, and taken over, only when its pid is no longer running, or has gone to
 * another program since — because this machine started after the lock was taken, or because it is
 * this process's own pid and this process never took it, which is how a container that always
 * starts as pid 1 finds the lock its crashed predecessor left. A pid from the other side of a
 * container's wall says nothing either way, so that holder is believed.
 *
 * What is in the directory is the person's own, so nobody else on the machine may enter it.
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { hostname, uptime } from "node:os";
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
    // A pid is a number that the next program can have, so what decides is named: removing it is
    // the way out when that number is not a Perch.
    const unsure = certain ? "" : ` (if it is not running any more, remove ${lockFile(dataDir)})`;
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

/** Clocks are set, a little, after a machine has started. */
const BOOT_MARGIN_MS = 60_000;

/** Whether the lock was taken before this machine started, so its pid is somebody else's by now. */
function fromBeforeBoot(holder: LockHolder): boolean {
  // The time a machine has been up counts the time it slept, on all three systems.
  return Date.parse(holder.startedAt) < Date.now() - uptime() * 1000 - BOOT_MARGIN_MS;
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

/** Whether what a lock file says is of a Perch that is still there, judged by its pid. */
function stillHolds(holder: LockHolder, path: string): boolean {
  if (pidMeansNothing(holder)) return true;
  if (holder.pid === process.pid) return held.has(path);
  return !fromBeforeBoot(holder) && running(holder.pid);
}

/** What a lock file says. One that is just being made has nothing in it yet, so that is waited for. */
function settledHolder(path: string): LockHolder | null {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const holder = readHolder(path);
    if (holder || !existsSync(path)) return holder;
    Bun.sleepSync(25);
  }
  return null;
}

/** Who perch.lock says holds the directory, unless it is a leftover. */
function holderByPid(path: string): LockHolder | null {
  const holder = settledHolder(path);
  return holder && stillHolds(holder, path) ? holder : null;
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
 * Makes a data directory that is this account's alone, and closes one that was made open: the
 * messages, the password hashes and the files are in it. A directory that belongs to somebody else
 * is as open as they made it.
 */
export function ownDataDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform === "win32") return;
  try {
    const { uid, mode } = statSync(dir);
    if (uid === process.getuid?.() && (mode & 0o077) !== 0) chmodSync(dir, 0o700);
  } catch {
    // A filesystem without modes has none to change.
  }
}

/**
 * Takes the data directory for this process, or throws `DataDirInUse` naming who has it. `command`
 * is what a second opener is told is holding it ("perch dev", "perch backup").
 */
export function lockDataDir(dataDir: string, command: string): DataDirLock {
  ownDataDir(dataDir);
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
      try {
        replaceWhole(path, JSON.stringify(holder));
      } catch {
        // The directory is held either way; the refusal just says less.
      }
    },
    release,
  };
}

/** Puts a file in the place of another, with no moment in which there is none or half of one. */
function replaceWhole(path: string, text: string): void {
  const draft = `${path}.${process.pid}-${crypto.randomUUID()}`;
  writeFileSync(draft, text, { mode: 0o600 });
  try {
    renameSync(draft, path);
  } catch (error) {
    rmSync(draft, { force: true });
    throw error;
  }
}

/** Makes a file, answering whether it did: false when there was one already. */
function tryCreate(path: string, text: string): boolean {
  try {
    writeFileSync(path, text, { mode: 0o600, flag: "wx" });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    return false;
  }
}

/** Windows refuses, for a moment, to touch a file that another process is just reading or removing. */
function isWindowsBusy(error: unknown): boolean {
  const { code } = error as NodeJS.ErrnoException;
  return process.platform === "win32" && ["EPERM", "EACCES", "EBUSY"].includes(code ?? "");
}

/** How long a start waits for the one that is taking a leftover over, which is a few reads. */
const TAKEOVER_WAIT_MS = 2_000;

/**
 * Creates perch.lock for `holder`, or throws `DataDirInUse` when the one there is not a leftover.
 *
 * A leftover is replaced by one process at a time, the one that has perch.lock.takeover, which looks
 * at it again first: of two that read the same leftover, the slower would otherwise replace the lock
 * the other has just made.
 */
function writeLockFile(path: string, dataDir: string, holder: LockHolder, kernel: boolean): void {
  const text = JSON.stringify(holder);
  // With the kernel's lock in hand, a file whose holder had that lock too is a leftover.
  const current = () => (kernel && readHolder(path)?.kernel ? null : holderByPid(path));
  const takeover = `${path}.takeover`;
  const deadline = Date.now() + TAKEOVER_WAIT_MS;
  const refuseHeld = () => {
    const other = current();
    if (other) throw new DataDirInUse(dataDir, other);
  };
  const attempt = (): boolean => {
    if (tryCreate(path, text)) return true;
    refuseHeld();
    if (tryCreate(takeover, text)) {
      try {
        // One that was let go of just now is nobody's to replace: it is made, by whoever is first.
        if (!existsSync(path)) return false;
        refuseHeld();
        replaceWhole(path, text);
        return true;
      } finally {
        rmSync(takeover, { force: true });
      }
    }
    const busy = readHolder(takeover);
    const late = Date.now() > deadline;
    if (busy && late && stillHolds(busy, takeover)) throw new DataDirInUse(dataDir, busy);
    // One that died in the middle of it left a file that nobody else removes.
    if (busy ? !stillHolds(busy, takeover) : late) rmSync(takeover, { force: true });
    return false;
  };
  for (;;) {
    try {
      if (attempt()) return;
    } catch (error) {
      if (!isWindowsBusy(error) || Date.now() > deadline) throw error;
    }
    Bun.sleepSync(5);
  }
}
