/**
 * The part of a conversation a page has: one run of messages with nothing missing inside it, and
 * whether the conversation goes on at either end (spec §4 "virtualized lists"; ADR-0208). A page of
 * history widens it, a message that arrives lands in it, and one that belongs somewhere this page
 * has not read is left for when it is. No React and no requests, so it can be read on its own.
 *
 * Everything goes by message id: ids are UUIDv7 (ADR-0025), so their order is the order things were
 * said in, and two readings of one message are the same row.
 */
import type { MessageRow } from "../lib/queries.ts";

export type MessageWindow = {
  /** Oldest first, and without a gap. */
  rows: MessageRow[];
  /** There is more before the first of them. */
  older: boolean;
  /** There is more after the last of them: this is a look at the past, not the end. */
  newer: boolean;
  /** In a thread, the message everything here answers. */
  root?: MessageRow | undefined;
};

/** One reading out of two, each message once and as the second one has it. */
function together(before: readonly MessageRow[], after: readonly MessageRow[]): MessageRow[] {
  const byId = new Map([...before, ...after].map((row) => [row.id, row]));
  return [...byId.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/**
 * What a flow draws. A thread opens with the message it answers, once it has been read that far
 * back: put above replies that are not the first, it would say that nothing is missing between.
 */
export function shownIn(window: MessageWindow | undefined): MessageRow[] {
  if (!window) return [];
  return window.root && !window.older ? [window.root, ...window.rows] : window.rows;
}

export function withOlder(window: MessageWindow, page: MessageRow[], more: boolean): MessageWindow {
  return { ...window, rows: together(page, window.rows), older: more };
}

export function withNewer(window: MessageWindow, page: MessageRow[], more: boolean): MessageWindow {
  return { ...window, rows: together(window.rows, page), newer: more };
}

/**
 * A fresh reading of a window over the one the page has. What was read further back stays where it
 * joins on; where it no longer does (more was said meanwhile than was read again) there would be a
 * gap in the middle, so it goes, and is read again when somebody scrolls there.
 */
export function rereadOver(known: MessageWindow | undefined, fresh: MessageWindow): MessageWindow {
  const first = fresh.rows[0]?.id;
  const last = fresh.rows.at(-1)?.id;
  const knownFirst = known?.rows[0]?.id;
  const knownLast = known?.rows.at(-1)?.id;
  if (!known || !knownFirst || !knownLast || !first || !last) return fresh;
  if (fresh.older && knownLast < first) return fresh;
  if (fresh.newer && knownFirst > last) return fresh;
  return {
    ...fresh,
    rows: together(known.rows, fresh.rows),
    older: knownFirst < first ? known.older : fresh.older,
    // More after this reading may be what the page has, and may be what was said since.
    newer: fresh.newer || (knownLast > last && known.newer),
  };
}

/**
 * Messages read one by one because an event named them, put where they belong. The window comes back
 * as it was when none of them is its own: another thread's, or older than what has been read.
 */
export function withRows(window: MessageWindow, read: readonly MessageRow[]): MessageWindow {
  const first = window.rows[0]?.id ?? "";
  const last = window.rows.at(-1)?.id ?? "";
  const root = read.find((row) => row.id === window.root?.id);
  const own = read.filter(
    (row) =>
      // A reply that was also sent to the channel is in both.
      (window.root
        ? row.thread_root_id === window.root.id
        : row.thread_root_id === null || row.in_channel) &&
      (row.id >= first || !window.older) &&
      (row.id <= last || !window.newer),
  );
  if (!root && own.length === 0) return window;
  return {
    ...window,
    ...(root ? { root } : {}),
    rows: own.length > 0 ? together(window.rows, own) : window.rows,
  };
}

export function holds(window: MessageWindow | undefined, id: string): boolean {
  return window !== undefined && (window.root?.id === id || window.rows.some((r) => r.id === id));
}
