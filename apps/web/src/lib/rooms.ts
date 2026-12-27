import type { ChannelRow } from "./queries.ts";

/**
 * Whether somebody can do more with a channel than look into it. A private one that nobody is left in
 * is in the list of whoever may archive it (ADR-0220), and is wired up by somebody who is in it.
 */
export function isInReach(row: Pick<ChannelRow, "type" | "member">): boolean {
  return row.member || row.type === "public";
}

/** The named channels a webhook can post its cards in: an archive is a record nobody adds to. */
export function roomsForCards<T extends Pick<ChannelRow, "name" | "type" | "member" | "archived">>(
  rows: readonly T[],
): T[] {
  return rows.filter((row) => row.name && !row.archived && isInReach(row));
}
