/**
 * What a round has said so far, for an api that was away while it was said (ADR-0213): each event has
 * its number, and the api asks for what comes after the last one it has. Bounded, because a round can
 * go on for hours; what is let go of first is the oldest, which the api is most likely to have.
 */
import type { EngineEvent } from "@perch/events";

export type Said = { n: number; event: EngineEvent };

/** An answer is one message on the runner's socket, which closes on one of 16 MB. */
const LIMIT = 8 * 1024 * 1024;

export class RoundLog {
  private said: (Said & { size: number })[] = [];
  private size = 0;
  private last = 0;

  constructor(private readonly limit = LIMIT) {}

  /** Keeps an event, and answers its number. */
  add(event: EngineEvent): number {
    const size = Buffer.byteLength(JSON.stringify(event));
    this.last += 1;
    this.said.push({ n: this.last, event, size });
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
