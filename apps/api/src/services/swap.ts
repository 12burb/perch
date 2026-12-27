/**
 * Puts restored things in the place of old ones, and can put every old one back: how a restore stays
 * all or nothing once everything it brings is ready beside where it belongs (ADR-0224, ADR-0225).
 */
import { existsSync, renameSync, rmSync } from "node:fs";

export class Swap {
  readonly #done: Array<{ place: string; old: string | null }> = [];

  constructor(private readonly stamp: number) {}

  /** Answers where the old one is now; null when there was none. */
  put(place: string, restored: string): string | null {
    const old = existsSync(place) ? `${place}.old-${this.stamp}` : null;
    if (old) renameSync(place, old);
    this.#done.push({ place, old });
    renameSync(restored, place);
    return old;
  }

  /** Puts the old ones back, answering where any is that would not go. */
  undo(): string[] {
    const left: string[] = [];
    for (const { place, old } of this.#done.splice(0).reverse()) {
      try {
        rmSync(place, { recursive: true, force: true });
        if (old) renameSync(old, place);
      } catch {
        left.push(old ?? place);
      }
    }
    return left;
  }

  /** Removes the old ones, except the one to keep. */
  forget(kept: string | null): void {
    for (const { old } of this.#done) {
      if (old && old !== kept) rmSync(old, { recursive: true, force: true });
    }
  }
}
