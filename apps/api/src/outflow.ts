/**
 * Handing an answer out no faster than its browser takes it (ADR-0209).
 *
 * Bun's server takes whatever a streamed answer offers and keeps in memory what the connection has
 * no room for, without a word of it (1.3.11): a large file and a slow phone are as much memory as the
 * file. The kernel does say how much of a connection's bytes it has not delivered yet, on Linux, and
 * while Bun has something in memory the kernel's share stays full. So after every megabyte the
 * connection is looked at, and the next one waits until most of the kernel's share has gone. Elsewhere
 * nothing is known and nothing waits, which is as it was.
 */
import { readFileSync } from "node:fs";
import type { Context } from "hono";
import { serverOf } from "./idle.ts";

/** How much is handed out between two looks. */
const STRETCH = 1024 * 1024;
/** So little that it is as good as delivered. */
const LITTLE = 256 * 1024;

/** An address as the kernel's table has it: 32 bits at a time, each of them back to front. */
export function kernelAddress(address: string): string {
  const v4 = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(address);
  // One of the older kind has the same ending in both tables.
  if (v4)
    return v4
      .slice(1)
      .reverse()
      .map((one) => hex(Number(one), 2))
      .join("");
  const [head = "", tail] = address.split("::");
  const before = head.split(":").filter(Boolean);
  const after = tail?.split(":").filter(Boolean) ?? [];
  const groups = [...before, ...Array(8 - before.length - after.length).fill("0"), ...after];
  const bytes = groups.map((one) => hex(Number.parseInt(one, 16), 4)).join("");
  return (bytes.match(/.{8}/g) ?? [])
    .map((word) => (word.match(/../g) ?? []).reverse().join(""))
    .join("");
}

function hex(value: number, digits: number): string {
  return value.toString(16).toUpperCase().padStart(digits, "0");
}

let table: { at: number; text: string } = { at: 0, text: "" };

/** The kernel's connections, read once for everybody who looks at the same moment. */
function connections(): string {
  const now = performance.now();
  if (now - table.at > 1) {
    const read = (name: string) => {
      try {
        return readFileSync(`/proc/net/${name}`, "latin1");
      } catch {
        return "";
      }
    };
    table = { at: now, text: read("tcp") + read("tcp6") };
  }
  return table.text;
}

export class Outflow {
  #given = 0;
  #most = 0;
  readonly #line: RegExp | null;

  constructor(connection: { port: number; address: string; from: number } | null) {
    this.#line = connection
      ? new RegExp(
          `:${hex(connection.port, 4)} [0-9A-F]*${kernelAddress(connection.address)}:${hex(connection.from, 4)} [0-9A-F]{2} ([0-9A-F]{8}):`,
        )
      : null;
  }

  /** For the connection a request came in on. */
  static of(c: Context): Outflow {
    const server = process.platform === "linux" ? serverOf(c) : undefined;
    const peer = server?.requestIP(c.req.raw);
    return new Outflow(
      server?.port && peer ? { port: server.port, address: peer.address, from: peer.port } : null,
    );
  }

  gave(bytes: number): void {
    this.#given += bytes;
  }

  /** Waits until there is room for more, or nobody to have it. */
  async room(): Promise<void> {
    if (!this.#line || this.#given < STRETCH) return;
    this.#given = 0;
    for (let pause = 1; ; pause = Math.min(pause * 2, 20)) {
      const unsent = this.#line.exec(connections())?.[1];
      if (unsent === undefined) return;
      const left = Number.parseInt(unsent, 16);
      this.#most = Math.max(this.#most, left);
      if (left <= Math.max(LITTLE, this.#most / 2)) return;
      await Bun.sleep(pause);
    }
  }
}
