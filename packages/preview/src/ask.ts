/**
 * Asking a dev server, at the speed of whoever wants the answer.
 *
 * `fetch` takes what the dev server sends as fast as it comes and keeps in memory whatever nobody has
 * read yet (Bun 1.3.11), so one large file and one slow browser cost as much memory as the file. This
 * asks over a socket of its own and reads it only when there is somebody to read for: what is not
 * wanted yet stays with the dev server. It speaks as much HTTP/1.1 as a dev server on the same machine
 * or network needs, one exchange to a connection.
 */
import { dlopen, FFIType, ptr } from "bun:ffi";
import { pipeline, type Transform } from "node:stream";
import {
  createBrotliDecompress,
  createGunzip,
  createInflate,
  createInflateRaw,
  createZstdDecompress,
} from "node:zlib";
import type { Socket } from "bun";

/** Nothing took the connection: no dev server is there, or none that can be reached. */
export class ConnectionFailed extends Error {
  constructor(override readonly cause: unknown) {
    super("the dev server could not be reached");
    this.name = "ConnectionFailed";
  }
}

export type AskOptions = {
  method: string;
  headers: Headers;
  body?: ReadableStream<Uint8Array> | null;
  /** Ends the exchange, however far it has come. */
  signal?: AbortSignal;
  /** Called each time the dev server has taken a piece of the body. */
  onSent?: () => void;
};

/** More than any dev server says before its page starts. */
const MAX_HEAD = 256 * 1024;
const TOKEN = /^[!#$%&'*+.^_`|~0-9a-z-]+$/i;

/**
 * Bun reads a socket until there is nothing left to read, 512 KB at a time, and looks only then
 * whether it was told to stop: with a dev server that is fast enough, that is never. A connection that
 * holds less than one of those reads always comes to an end after it.
 */
const HOLDS = 128 * 1024;
/** SOL_SOCKET and SO_RCVBUF, by system. */
const RECEIVE_BUFFER = { linux: [1, 8], darwin: [0xffff, 0x1002] } as const;

type SetOption = (fd: number, level: number, name: number, value: Int32Array) => void;
let setOption: SetOption | null | undefined;

/** Tells the system how much of an answer to hold for us. Where it cannot be told, more is held. */
function holdLess(socket: Socket): void {
  const system = RECEIVE_BUFFER[process.platform as keyof typeof RECEIVE_BUFFER];
  const { fd } = socket as { fd?: number };
  if (!system || fd === undefined) return;
  if (setOption === undefined) {
    setOption = null;
    try {
      const { i32, ptr: pointer } = FFIType;
      const library = process.platform === "darwin" ? "libSystem.B.dylib" : "libc.so.6";
      const { symbols } = dlopen(library, {
        setsockopt: { args: [i32, i32, i32, pointer, i32], returns: i32 },
      });
      setOption = (of, level, name, value) =>
        void symbols.setsockopt(of, level, name, ptr(value), value.byteLength);
    } catch {
      // musl, or a libc that is not where glibc puts it.
    }
  }
  setOption?.(fd, system[0], system[1], new Int32Array([HOLDS]));
}

/** A connection's bytes in order, taken off it only as they are asked for, and given as it has room. */
class Connection {
  readonly #pieces: Uint8Array[] = [];
  #over = false;
  #error: Error | undefined;
  /** Whoever waits for the next piece, and for room to write. */
  #reader: (() => void) | undefined;
  #writer: (() => void) | undefined;
  #socket: Socket | undefined;

  static async open(host: string, port: number): Promise<Connection> {
    const self = new Connection();
    try {
      await Bun.connect({
        hostname: host,
        port,
        socket: {
          open(socket) {
            self.#socket = socket;
            socket.setNoDelay(true);
            holdLess(socket);
          },
          data(socket, piece) {
            self.#pieces.push(piece);
            socket.pause();
            self.#nudge();
          },
          drain: () => self.#nudge(),
          end: () => self.#end(),
          close: () => self.#end(),
          error: (_socket, error) => self.#end(error),
        },
      });
    } catch (error) {
      throw new ConnectionFailed(error);
    }
    return self;
  }

  get over(): boolean {
    return this.#over;
  }

  #end(error?: Error): void {
    this.#error ??= error;
    this.#over = true;
    this.#nudge();
  }

  #nudge(): void {
    const waiting = [this.#reader, this.#writer];
    this.#reader = undefined;
    this.#writer = undefined;
    for (const wake of waiting) wake?.();
  }

  close(reason?: Error): void {
    this.#end(reason);
    this.#socket?.terminate();
  }

  /** Resolves when all of it is on its way; throws when the dev server has gone. */
  async write(data: Uint8Array): Promise<void> {
    for (let at = 0; ; ) {
      if (this.#over) throw new Error("the dev server stopped listening");
      at += Math.max(0, this.#socket?.write(data.subarray(at)) ?? 0);
      if (at >= data.byteLength) return;
      await new Promise<void>((resolve) => {
        this.#writer = resolve;
      });
    }
  }

  /** The next piece; null once there will be no more. */
  async next(): Promise<Uint8Array | null> {
    for (;;) {
      const piece = this.#pieces.shift();
      if (piece) return piece;
      if (this.#error) throw this.#error;
      if (this.#over) return null;
      const more = new Promise<void>((resolve) => {
        this.#reader = resolve;
      });
      this.#socket?.resume();
      await more;
    }
  }

  /** Puts back what was more than was wanted. */
  back(piece: Uint8Array): void {
    if (piece.byteLength > 0) this.#pieces.unshift(piece);
  }

  /** Everything up to a line's end, which is taken as well. */
  async line(): Promise<string> {
    let text = "";
    for (;;) {
      const piece = await this.next();
      if (!piece) throw cutShort();
      const end = piece.indexOf(10);
      text += Buffer.from(end < 0 ? piece : piece.subarray(0, end)).toString("latin1");
      if (text.length > MAX_HEAD) throw new Error("the dev server's answer makes no sense");
      if (end < 0) continue;
      this.back(piece.subarray(end + 1));
      return text.replace(/\r$/, "");
    }
  }
}

function cutShort(): Error {
  return new Error("the dev server's answer was cut short");
}

type Head = { status: number; statusText: string; headers: Headers };

async function readHead(from: Connection): Promise<Head> {
  for (;;) {
    const first = await from.next();
    if (!first) throw new Error("the dev server hung up without an answer");
    from.back(first);
    const said = /^HTTP\/1\.[01] (\d{3})(?: (.*))?$/.exec(await from.line());
    if (!said) throw new Error("what is on that port does not speak HTTP");
    const headers = new Headers();
    let size = 0;
    for (;;) {
      const line = await from.line();
      if (line === "") break;
      size += line.length;
      if (size > MAX_HEAD) throw new Error("the dev server's answer makes no sense");
      const colon = line.indexOf(":");
      const name = line.slice(0, Math.max(0, colon));
      const value = line.slice(colon + 1).trim();
      // A line that is no header is left out, as a browser would, and the rest is good.
      if (TOKEN.test(name) && !value.includes("\0")) headers.append(name, value);
    }
    const status = Number(said[1]);
    // "Go on", early hints: something was said, and it is not the answer yet.
    if (status < 200) continue;
    if (status > 599) throw new Error(`the dev server answered with status ${status}`);
    return { status, statusText: said[2] ?? "", headers };
  }
}

async function* sized(from: Connection, length: number): AsyncGenerator<Uint8Array> {
  for (let left = length; left > 0; ) {
    const piece = await from.next();
    if (!piece) throw cutShort();
    if (piece.byteLength > left) from.back(piece.subarray(left));
    const wanted = piece.subarray(0, left);
    left -= wanted.byteLength;
    yield wanted;
  }
}

async function* chunked(from: Connection): AsyncGenerator<Uint8Array> {
  for (;;) {
    const size = (await from.line()).split(";")[0]?.trim() ?? "";
    if (!/^[0-9a-f]{1,12}$/i.test(size)) throw new Error("the dev server's answer makes no sense");
    const length = Number.parseInt(size, 16);
    if (length === 0) {
      // Whatever it adds after the last piece; the line with nothing on it is the end.
      while ((await from.line()) !== "");
      return;
    }
    yield* sized(from, length);
    await from.line();
  }
}

async function* untilTheEnd(from: Connection): AsyncGenerator<Uint8Array> {
  for (let piece = await from.next(); piece; piece = await from.next()) yield piece;
}

/** How the answer says where its body ends; null when it has none. */
function bodyOf(
  from: Connection,
  method: string,
  { status, headers }: Head,
): AsyncGenerator<Uint8Array> | null {
  if (method === "HEAD" || status === 204 || status === 304) return null;
  if (/\bchunked\s*$/i.test(headers.get("transfer-encoding") ?? "")) return chunked(from);
  const length = /^\s*(\d+)/.exec(headers.get("content-length") ?? "")?.[1];
  return length === undefined ? untilTheEnd(from) : sized(from, Number(length));
}

/** The codings an answer is unpacked from, so that a page can be read (and the inspector put in it). */
const UNPACKERS: Record<string, (first: Uint8Array) => Transform> = {
  gzip: () => createGunzip(),
  "x-gzip": () => createGunzip(),
  // With zlib's wrapper, which its first byte tells, or bare: servers send both under the one name.
  deflate: ([byte = 0]) => ((byte & 15) === 8 ? createInflate() : createInflateRaw()),
  br: () => createBrotliDecompress(),
  zstd: () => createZstdDecompress(),
};

function unpackerFor(headers: Headers): ((first: Uint8Array) => Transform) | undefined {
  return UNPACKERS[headers.get("content-encoding")?.trim().toLowerCase() ?? ""];
}

/** Nothing at all unpacks to nothing, whatever it says it is packed with. */
async function* unpacked(
  packed: AsyncGenerator<Uint8Array>,
  unpackerOf: (first: Uint8Array) => Transform,
): AsyncGenerator<Uint8Array> {
  const first = await packed.next();
  if (first.done) return;
  const unpacker = unpackerOf(first.value);
  const all = async function* () {
    yield first.value;
    yield* packed;
  };
  // What goes wrong on the way is thrown where the pieces are read.
  pipeline(all, unpacker, () => {});
  yield* unpacker;
}

/**
 * Takes the coding off the headers of an answer that has been unpacked, and the length with it, which
 * was the packed one. Passed on as they came, the browser would unpack plain text and show an error.
 */
export function asUnpacked(headers: Headers): void {
  if (!unpackerFor(headers)) return;
  headers.delete("content-encoding");
  headers.delete("content-length");
}

async function sendBody(
  to: Connection,
  body: ReadableStream<Uint8Array>,
  length: string | null,
  onSent: () => void,
): Promise<void> {
  const reader = body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value?.byteLength) continue;
      if (length === null) await to.write(bytes(`${value.byteLength.toString(16)}\r\n`));
      await to.write(value);
      if (length === null) await to.write(bytes("\r\n"));
      onSent();
    }
    if (length === null) await to.write(bytes("0\r\n\r\n"));
  } catch (error) {
    // The answer can be there before the dev server has read everything, and then nobody reads on.
    await reader.cancel(error).catch(() => {});
    throw error;
  }
}

function bytes(text: string): Uint8Array {
  return Buffer.from(text, "latin1");
}

/**
 * One request, and its answer once the answer has begun. The body is unpacked and is read from the
 * dev server as it is read here; `asUnpacked` makes the headers agree with it.
 */
export async function ask(address: string, options: AskOptions): Promise<Response> {
  const url = new URL(address);
  const { method, body, signal } = options;
  signal?.throwIfAborted();
  const connecting = Connection.open(url.hostname.replace(/^\[|\]$/g, ""), Number(url.port || 80));
  const leave = (reason?: Error) => {
    connecting.then(
      (connection) => connection.close(reason),
      () => {},
    );
  };
  const aborted = new Promise<never>((_resolve, reject) => {
    const abort = () => {
      reject(signal?.reason);
      leave(signal?.reason);
    };
    signal?.addEventListener("abort", abort, { once: true });
  });
  aborted.catch(() => {});
  try {
    const connection = await Promise.race([connecting, aborted]);
    const headers = new Headers(options.headers);
    if (!headers.has("host")) headers.set("host", url.host);
    headers.set("connection", "close");
    const length = body ? headers.get("content-length") : null;
    if (!body) {
      headers.delete("content-length");
      if (method !== "GET" && method !== "HEAD") headers.set("content-length", "0");
    } else if (length === null) headers.set("transfer-encoding", "chunked");
    const lines = [`${method} ${url.pathname}${url.search} HTTP/1.1`];
    for (const [name, value] of headers) lines.push(`${name}: ${value}`);
    await connection.write(bytes(`${lines.join("\r\n")}\r\n\r\n`));
    // Beside the answer, which may come first. A body that broke off leaves the dev server waiting for
    // the rest, unless it is the dev server that has gone, with an answer that is still to be read.
    if (body) {
      sendBody(connection, body, length, options.onSent ?? (() => {})).catch(() => {
        if (!connection.over) leave();
      });
    }
    const head = await Promise.race([readHead(connection), aborted]);
    return new Response(streamOf(bodyOf(connection, method, head), head, leave), {
      status: head.status,
      statusText: head.statusText,
      headers: head.headers,
    });
  } catch (error) {
    leave();
    throw error;
  }
}

/** A body that is taken from the dev server a piece at a time, when somebody wants the next one. */
function streamOf(
  source: AsyncGenerator<Uint8Array> | null,
  head: Head,
  hangUp: () => void,
): ReadableStream<Uint8Array> | null {
  if (!source) {
    hangUp();
    return null;
  }
  const unpackerOf = unpackerFor(head.headers);
  const pieces = unpackerOf ? unpacked(source, unpackerOf) : source;
  const leave = () => {
    hangUp();
    void pieces.return(undefined).catch(() => {});
  };
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          const { done, value } = await pieces.next();
          if (!done) return controller.enqueue(value);
          leave();
          controller.close();
        } catch (error) {
          leave();
          controller.error(error);
        }
      },
      cancel: () => leave(),
    },
    { highWaterMark: 0 },
  );
}
