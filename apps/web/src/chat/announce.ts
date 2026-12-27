/**
 * What a screen reader is told about an open conversation (docs/accessibility.md). The flow itself
 * says nothing by itself: it is virtualized, so scrolling puts old messages into the page, and a bot
 * rewrites its answer as it goes. Here a message is one line, once, when it has arrived; a bot's is
 * said when it has stopped writing.
 */
import { t } from "@perch/ui";
import type { MessageRow } from "../lib/queries.ts";
import { plainly } from "./said.tsx";

/** A bot that has not written for this long has finished. It rewrites its answer twice a second. */
const SETTLED_MS = 2_000;
/** More than this at once is somebody catching up, who is told how many and not what each one says. */
const AT_ONCE = 5;
const LONGEST = 300;

/** The words of a message, or the names of what it is made of; empty while there are none. */
function wordsOf(row: MessageRow): string {
  const said = row.blocks.map((block) => plainly(String(block.text ?? block.code ?? ""))).join(" ");
  const files = row.files.map((file) => file.name).join(", ");
  const words = `${said.trim()} ${files}`.trim();
  // What a bot posts before it has said anything.
  if (words === "…") return "";
  return words.length > LONGEST ? `${words.slice(0, LONGEST - 1)}…` : words;
}

export class Announcer {
  /** The newest message there was when this started, or has been dealt with since. */
  private newest: string | null = null;
  private readonly writing = new Map<
    string,
    { words: string; timer: ReturnType<typeof setTimeout> }
  >();

  constructor(
    private readonly say: (line: string) => void,
    private readonly settledMs = SETTLED_MS,
  ) {}

  /** The end of the conversation as it is now, and who is listening. */
  follow(rows: readonly MessageRow[], myId: string): void {
    const last = rows.at(-1)?.id ?? "";
    if (this.newest === null) {
      this.newest = last;
      return;
    }
    const since = this.newest;
    if (last > since) this.newest = last;
    for (const row of rows) if (this.writing.has(row.id)) this.write(row);
    const arrived = rows.filter(
      (row) =>
        row.id > since &&
        !row.deleted_at &&
        !(row.author_type === "user" && row.author_id === myId),
    );
    if (arrived.length > AT_ONCE) {
      this.say(t("chat.arrived", { count: arrived.length }));
      return;
    }
    for (const row of arrived) {
      if (row.author_type === "bot") this.write(row);
      else this.line(row, wordsOf(row));
    }
  }

  stop(): void {
    for (const { timer } of this.writing.values()) clearTimeout(timer);
    this.writing.clear();
  }

  private write(row: MessageRow): void {
    const words = wordsOf(row);
    const before = this.writing.get(row.id);
    if (before?.words === words) return;
    clearTimeout(before?.timer);
    const timer = setTimeout(() => {
      // Nothing yet is not an answer: it goes on being waited for.
      if (!words) return;
      this.writing.delete(row.id);
      this.line(row, words);
    }, this.settledMs);
    this.writing.set(row.id, { words, timer });
  }

  private line(row: MessageRow, words: string): void {
    if (words)
      this.say(t("chat.said", { name: row.author_name ?? t("chat.someone"), text: words }));
  }
}
