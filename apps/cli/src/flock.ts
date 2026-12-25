/**
 * The kernel's own lock on a file, flock(2), through bun:ffi on glibc Linux (ADR-0195), the way
 * apps/runner/src/identity.ts reaches libc. It belongs to the open file: the kernel lets go of it
 * when the holder exits, however it exits, and it holds between containers that share a volume,
 * where one cannot see the other's processes.
 */

import { dlopen, FFIType, type Pointer, read } from "bun:ffi";
import { closeSync, openSync } from "node:fs";

const LOCK_EX = 2;
const LOCK_NB = 4;
/**
 * What a filesystem that does no locks answers: EINVAL, ENOLCK, ENOSYS, EOPNOTSUPP, the same numbers
 * on x86_64 and aarch64. Any other refusal is somebody else's lock (EWOULDBLOCK; EACCES on cifs).
 */
const NO_LOCKS_HERE = new Set([22, 37, 38, 95]);

type Libc = { flock(fd: number, operation: number): number; errno(): number };
let libcHandle: Libc | null | undefined;

function libc(): Libc | null {
  if (libcHandle !== undefined) return libcHandle;
  libcHandle = null;
  if (process.platform !== "linux") return null;
  try {
    const lib = dlopen("libc.so.6", {
      flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
      __errno_location: { args: [], returns: FFIType.ptr },
    });
    libcHandle = {
      flock: (fd, operation) => Number(lib.symbols.flock(fd, operation)),
      errno: () => read.i32(lib.symbols.__errno_location() as Pointer, 0),
    };
  } catch {
    // musl, or a libc that is not where glibc puts it.
  }
  return libcHandle;
}

export type KernelLock = { release(): void };

/**
 * Takes the lock on `path`, making the file if it is not there. "busy" when another open file has
 * it; "unsupported" where there is no flock to ask: macOS, Windows, musl, and a filesystem that
 * does not do locks (some network mounts).
 */
export function takeKernelLock(path: string): KernelLock | "busy" | "unsupported" {
  const lib = libc();
  if (!lib) return "unsupported";
  // Bun closes this in the shells and dev servers it starts, so none carries the lock past us.
  const fd = openSync(path, "a", 0o600);
  if (lib.flock(fd, LOCK_EX | LOCK_NB) === 0) {
    let released = false;
    return {
      release() {
        if (released) return;
        released = true;
        closeSync(fd);
      },
    };
  }
  const errno = lib.errno();
  closeSync(fd);
  return NO_LOCKS_HERE.has(errno) ? "unsupported" : "busy";
}
