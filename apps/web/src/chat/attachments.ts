/**
 * Files on their way into a message (spec §4 "attachments, pasted images"; ADR-0215). They are
 * uploaded as they are picked, wait beside the words of the place they were picked in, and go out
 * with those words. Kept for the page and not by the component, so that a look at another channel
 * loses none of them; a page that is closed does, and the files are still where they came from.
 */
import type { MessageRow } from "../lib/queries.ts";

export type FileRow = MessageRow["files"][number];

export type Attachment = {
  id: string;
  name: string;
  size: number;
  state: "uploading" | "ready" | "failed";
  /** What the api said when it refused, or null when nothing was heard. */
  reason: string | null;
  /** What is uploaded, for another try. */
  source: File | null;
  file: FileRow | null;
};

/** How many files one message has room for. */
export const MOST_FILES = 10;

const NONE: readonly Attachment[] = [];

export class Attachments {
  private readonly places = new Map<string, readonly Attachment[]>();
  private readonly listeners = new Set<() => void>();
  private made = 0;

  constructor(private readonly upload: (workspaceId: string, file: File) => Promise<FileRow>) {}

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  at(place: string): readonly Attachment[] {
    return this.places.get(place) ?? NONE;
  }

  /** Starts uploading these for a place, as many as it has room for, and says how many it had not. */
  add(place: string, workspaceId: string, files: readonly File[]): number {
    const room = Math.max(MOST_FILES - this.at(place).length, 0);
    for (const source of files.slice(0, room)) {
      this.made += 1;
      const one: Attachment = {
        id: `file-${this.made}`,
        name: source.name,
        size: source.size,
        state: "uploading",
        reason: null,
        source,
        file: null,
      };
      this.set(place, [...this.at(place), one]);
      void this.send(place, workspaceId, one);
    }
    return Math.max(files.length - room, 0);
  }

  again(place: string, workspaceId: string, id: string): void {
    const one = this.at(place).find((other) => other.id === id);
    if (one?.state !== "failed") return;
    this.change(place, id, { state: "uploading", reason: null });
    void this.send(place, workspaceId, one);
  }

  remove(place: string, id: string): void {
    this.set(
      place,
      this.at(place).filter((one) => one.id !== id),
    );
  }

  /** What is ready to go out from a place, which has nothing of it afterwards. */
  take(place: string): FileRow[] {
    const ready = this.at(place).flatMap((one) => one.file ?? []);
    this.set(
      place,
      this.at(place).filter((one) => !one.file),
    );
    return ready;
  }

  /** Files of a message that came back, beside its words again. */
  putBack(place: string, files: readonly FileRow[]): void {
    const back = files.map((file): Attachment => {
      this.made += 1;
      const { name, size } = file;
      return {
        id: `file-${this.made}`,
        name,
        size,
        state: "ready",
        reason: null,
        source: null,
        file,
      };
    });
    this.set(place, [...back, ...this.at(place)]);
  }

  private async send(place: string, workspaceId: string, one: Attachment): Promise<void> {
    if (!one.source) return;
    try {
      this.change(place, one.id, {
        state: "ready",
        file: await this.upload(workspaceId, one.source),
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : null;
      this.change(place, one.id, { state: "failed", reason });
    }
  }

  private change(place: string, id: string, patch: Partial<Attachment>): void {
    this.set(
      place,
      this.at(place).map((one) => (one.id === id ? { ...one, ...patch } : one)),
    );
  }

  private set(place: string, all: readonly Attachment[]): void {
    if (all.length > 0) this.places.set(place, all);
    else this.places.delete(place);
    for (const listener of this.listeners) listener();
  }
}
