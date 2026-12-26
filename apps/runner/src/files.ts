/**
 * Reading and writing a file a member can change under the runner (ADR-0200).
 *
 * The runner is one event loop for a whole workspace, and a path in a project is anything a member
 * or a cloned repository made it: a pipe nobody writes to, `/dev/zero`, a link out of the project.
 * Opened the plain way, the first two stop the runner for everybody. So a file is opened without
 * waiting, looked at through the descriptor that was opened (the path can be something else by
 * then), and read only when it is a regular file, no further than the caller asked for.
 *
 * None of this decides who may read what: callers run it inside `asUserFs`, where the kernel does.
 */
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  ftruncateSync,
  openSync,
  readlinkSync,
  readSync,
  statSync,
  writeSync,
} from "node:fs";
import { isAbsolute, relative, sep } from "node:path";
import { realish } from "./paths.ts";

/** Do not wait for a pipe's other end, nor take a terminal; neither flag exists on Windows. */
const NO_WAITING = (constants.O_NONBLOCK ?? 0) | (constants.O_NOCTTY ?? 0);

/** Where a descriptor's file really is, on Linux; null where the kernel does not say. */
function openedPath(fd: number): string | null {
  if (process.platform !== "linux") return null;
  try {
    return readlinkSync(`/proc/self/fd/${fd}`);
  } catch {
    return null;
  }
}

function isInside(dir: string, path: string): boolean {
  const rel = relative(realish(dir), path);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/**
 * The first `maxBytes` of a regular file, and its size on disk. `inside` names a directory the file
 * has to be in once it is open, for a caller whose answer goes to more people than the one asking:
 * a link swapped in after `resolveInside` looked is caught here.
 */
export function readRegularFile(
  path: string,
  options: { maxBytes: number; inside?: string; name?: string },
): { bytes: Buffer; size: number } {
  const name = options.name ?? path;
  // Asked before it is opened too: opening some devices is already doing something to them.
  if (!statSync(path).isFile()) throw new Error(`${name} is not a file`);
  const fd = openSync(path, constants.O_RDONLY | NO_WAITING);
  try {
    const stats = fstatSync(fd);
    if (!stats.isFile()) throw new Error(`${name} is not a file`);
    if (options.inside !== undefined) {
      const opened = openedPath(fd);
      if (opened !== null && !isInside(options.inside, opened)) {
        throw new Error(`path escapes the project through a link: ${name}`);
      }
    }
    return { bytes: readAtMost(fd, options.maxBytes), size: stats.size };
  } finally {
    closeSync(fd);
  }
}

/** The first `max` bytes of an open file, without reading the rest. */
function readAtMost(fd: number, max: number): Buffer {
  const parts: Buffer[] = [];
  let filled = 0;
  while (filled < max) {
    const part = Buffer.allocUnsafe(Math.min(max - filled, 256 * 1024));
    const got = readSync(fd, part, 0, part.length, filled);
    if (got === 0) break;
    parts.push(part.subarray(0, got));
    filled += got;
  }
  return Buffer.concat(parts, filled);
}

/** Writes a regular file whole, making it when it is not there; refuses anything else at its path. */
export function writeRegularFile(path: string, bytes: Uint8Array, name: string = path): void {
  if (existsSync(path) && !statSync(path).isFile()) throw new Error(`${name} is not a file`);
  // Emptied only once it is known to be a file, so O_TRUNC is not among the flags.
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | NO_WAITING, 0o666);
  try {
    if (!fstatSync(fd).isFile()) throw new Error(`${name} is not a file`);
    ftruncateSync(fd, 0);
    let written = 0;
    while (written < bytes.length) {
      written += writeSync(fd, bytes, written, bytes.length - written, written);
    }
  } finally {
    closeSync(fd);
  }
}
