/**
 * What a room is called and what waits in it (spec §5.2; ADR-0215). A channel has a name; a DM and a
 * group are called by who else is in them, which is why nobody ever types one.
 */
import "@perch/ui/i18n/chat";
import { t } from "@perch/ui";
import type { ChannelRow } from "../lib/queries.ts";

type Room = Pick<ChannelRow, "type" | "name" | "people" | "member_count">;

/** A room people are in rather than one they look for: it has no name and nobody joins it. */
export function isDirect(room: Pick<Room, "type">): boolean {
  return room.type === "dm" || room.type === "group";
}

/** What a room is called: `#general`, or the people in it. */
export function roomName(room: Room): string {
  if (room.name) return `#${room.name}`;
  if (!isDirect(room)) return t("chat.itemRoom");
  if (room.people.length === 0) return t("chat.nobodyElse");
  const names = room.people.map((person) => person.name || t("chat.someone")).join(", ");
  const more = room.member_count - 1 - room.people.length;
  return more > 0 ? t("chat.andMore", { names, count: more }) : names;
}

/** Unread first, then alphabetical: the sidebar's weight is what is waiting for you (spec §5.2). */
export function byWeight(a: ChannelRow, b: ChannelRow): number {
  if (a.unread !== b.unread) return b.unread - a.unread;
  return roomName(a).localeCompare(roomName(b));
}

/** The rooms a person is in and that are not put away: what the sidebar has, and Home's badge counts. */
export function inUse(rooms: readonly ChannelRow[]): ChannelRow[] {
  return rooms.filter((room) => room.member && !room.archived);
}

export function unreadIn(rooms: readonly ChannelRow[]): number {
  return inUse(rooms).reduce((sum, room) => sum + room.unread, 0);
}
