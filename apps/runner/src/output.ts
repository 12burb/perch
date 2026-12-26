/**
 * What a command writes, kept up to a size: the rest is read, so the command is not blocked on a full
 * pipe, and dropped, so a command that never stops writing does not fill the runner's memory.
 *
 * On Linux the runner makes the pipe itself and reads it a piece at a time (ADR-0201). Bun's own reader
 * empties a pipe before it hands anything over, and one that a fast writer keeps filling is never
 * empty: hundreds of megabytes arrived as one piece, before there was anything to drop, and nothing
 * else in the process had a turn meanwhile.
 */
import { dlopen, FFIType, ptr } from "bun:ffi";
import { closeSync, readSync } from "node:fs";

export type Collected = {
  /** All that was kept: at most one character more than the size, which says there was more. */
  text: Promise<string>;
  /** Abandons the rest (a killed shell's grandchildren may still hold the pipe). */
  stop: () => void;
};

type Target = "pipe" | number;
type Output = {
  target: Target;
  collect(stream: unknown): Collected;
  discard(): void;
};

const PIECE = 64 * 1024;
/** How long an empty pipe is left alone, at most: what a finished command is noticed late by. */
const LOOK_EVERY_MS = 10;

const F_SETFL = 4;
const O_NONBLOCK = 0o4000;
const O_CLOEXEC = 0o2000000;

type Libc = {
  pipe2(fds: Int32Array, flags: number): number;
  fcntl(fd: number, command: number, value: number): number;
};
let libcHandle: Libc | null | undefined;

/** glibc, through bun:ffi, on Linux; null anywhere it is not there. */
function libc(): Libc | null {
  if (libcHandle !== undefined) return libcHandle;
  libcHandle = null;
  if (process.platform !== "linux") return null;
  try {
    const lib = dlopen("libc.so.6", {
      pipe2: { args: [FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
      fcntl: { args: [FFIType.i32, FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    });
    libcHandle = {
      pipe2: (fds, flags) => Number(lib.symbols.pipe2(ptr(fds), flags)),
      fcntl: (fd, command, value) => Number(lib.symbols.fcntl(fd, command, value)),
    };
  } catch {
    // musl, or a libc that is not where glibc puts it.
  }
  return libcHandle;
}

/** A pipe whose reading end does not wait. The writing end does, as a command expects of its stdout. */
function ownPipe(): { read: number; write: number } | null {
  const lib = libc();
  if (!lib) return null;
  const fds = new Int32Array(2);
  if (lib.pipe2(fds, O_CLOEXEC) !== 0) return null;
  const [read = -1, write = -1] = fds;
  if (lib.fcntl(read, F_SETFL, O_NONBLOCK) === 0) return { read, write };
  closeSync(read);
  closeSync(write);
  return null;
}

/** Keeps the first `max` characters of what it is given, and one more to say there was more. */
function keeper(max: number): { add(bytes: Uint8Array): void; text(): string } {
  const decoder = new TextDecoder();
  let kept = "";
  return {
    add(bytes) {
      if (kept.length > max) return;
      kept = (kept + decoder.decode(bytes, { stream: true })).slice(0, max + 1);
    },
    text: () => kept,
  };
}

/** Reads a pipe of ours to its end. Everything else gets a turn after each piece. */
function collectPipe(fd: number, max: number): Collected {
  const kept = keeper(max);
  let stopped = false;
  const text = (async () => {
    const piece = Buffer.allocUnsafe(PIECE);
    try {
      while (!stopped) {
        let read: number;
        try {
          read = readSync(fd, piece);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EAGAIN") break;
          await Bun.sleep(LOOK_EVERY_MS);
          continue;
        }
        if (read === 0) break;
        kept.add(piece.subarray(0, read));
        await new Promise<void>((turn) => setImmediate(turn));
      }
    } finally {
      closeSync(fd);
    }
    return kept.text();
  })();
  return {
    text,
    stop: () => {
      stopped = true;
    },
  };
}

/** The same from a stream of Bun's, where the runner has no pipe of its own: macOS, Windows, musl. */
function collectStream(stream: ReadableStream<Uint8Array>, max: number): Collected {
  const kept = keeper(max);
  const reader = stream.getReader();
  let stopped = false;
  const text = (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        kept.add(value);
      }
    } catch {
      // cancelled
    }
    return kept.text();
  })();
  return {
    text,
    stop: () => {
      if (stopped) return;
      stopped = true;
      void reader.cancel().catch(() => {});
    },
  };
}

/** Somewhere for a command to write, of which up to `max` characters are kept. */
function openOutput(max: number): Output {
  const pipe = ownPipe();
  if (!pipe) {
    return {
      target: "pipe",
      collect: (stream) => collectStream(stream as ReadableStream<Uint8Array>, max),
      discard: () => {},
    };
  }
  return {
    target: pipe.write,
    collect: () => {
      // The command has its own copy by now; with ours open the pipe would never end.
      closeSync(pipe.write);
      return collectPipe(pipe.read, max);
    },
    discard: () => {
      closeSync(pipe.write);
      closeSync(pipe.read);
    },
  };
}

/** Starts a command and collects what it writes, up to `max` characters of each output. */
export function collectOutputs<P extends { stdout: unknown; stderr: unknown }>(
  max: number,
  start: (stdout: Target, stderr: Target) => P,
): { proc: P; out: Collected; err: Collected } {
  const out = openOutput(max);
  const err = openOutput(max);
  let proc: P;
  try {
    proc = start(out.target, err.target);
  } catch (error) {
    out.discard();
    err.discard();
    throw error;
  }
  return { proc, out: out.collect(proc.stdout), err: err.collect(proc.stderr) };
}
