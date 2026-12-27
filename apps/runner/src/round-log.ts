/**
 * What a round has said so far, for an api that was away while it was said (ADR-0213): each event has
 * its number, and the api asks for what comes after the last one it has. Bounded, because a round can
 * go on for hours; what is let go of first is the oldest, which the api is most likely to have. An
 * event that would fill it alone is kept without its content, or no answer could hold it.
 */
import type { EngineEvent } from "@perch/events";

export type Said = { n: number; event: EngineEvent };

/** An answer is one message on the runner's socket, which closes on one of 16 MB. */
const LIMIT = 8 * 1024 * 1024;

export function megabytes(bytes: number): string {
  return `${Math.ceil(bytes / 104_857.6) / 10} MB`;
}

/**
 * Something an engine said that is more than one message can hold, without the part that is: a round
 * goes on, and a call in it is answered, or it would be waited for (ADR-0216).
 */
export function shortened(event: EngineEvent, bytes: number): EngineEvent | null {
  const note = `(${megabytes(bytes)}, too large to be shown here)`;
  switch (event.type) {
    case "text":
      return { ...event, delta: note };
    case "tool_call":
    case "permission":
      return { ...event, args: { note } };
    case "tool_result":
      return { type: event.type, id: event.id, output: note };
    case "error":
      return { ...event, message: note };
    default:
      return null;
  }
}

function sizeOf(event: EngineEvent): number {
  return Buffer.byteLength(JSON.stringify(event));
}

export class RoundLog {
  private said: (Said & { size: number })[] = [];
  private size = 0;
  private last = 0;

  constructor(private readonly limit = LIMIT) {}

  /** Keeps an event, and answers its number. */
  add(event: EngineEvent): number {
    const whole = sizeOf(event);
    const kept = whole > this.limit ? (shortened(event, whole) ?? event) : event;
    const size = kept === event ? whole : sizeOf(kept);
    this.last += 1;
    this.said.push({ n: this.last, event: kept, size });
    this.size += size;
    let spare = 0;
    while (this.size > this.limit && spare < this.said.length - 1) {
      this.size -= this.said[spare]?.size ?? 0;
      spare += 1;
    }
    if (spare > 0) this.said = this.said.slice(spare);
    return this.last;
  }

  after(n: number): Said[] {
    return this.said.filter((one) => one.n > n).map((one) => ({ n: one.n, event: one.event }));
  }
}
