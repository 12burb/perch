/**
 * Who hears an event over a socket (ADR-0220): whoever may read what it is about. An event about a
 * private channel, a DM, a group or an item's thread goes to the people in it, the audit log's to
 * those who may read the log, and what somebody has read to them alone. Everything else is the
 * workspace's.
 *
 * It is decided here, for every event that is published, and not where each is published: a new
 * event with a channel in it is private in a private channel without anybody thinking of it.
 */
import { type EventRouter, personalTopic } from "@perch/bus";
import type { ChannelType, Db } from "@perch/db";
import { ROLE_MATRIX } from "@perch/policy";
import { peopleOf } from "../repos/channels.ts";
import { getMessage } from "../repos/messages.ts";
import { membersWithRole } from "../repos/workspaces.ts";
import { findChannel } from "./topics.ts";

/** How many channels' types are remembered: a channel is made of one type and stays that. */
const REMEMBERED = 10_000;

type About = {
  workspaceId?: string;
  channelId?: string;
  threadRootId?: string;
  userId?: string;
};

export function audienceOf(db: Db): EventRouter {
  const types = new Map<string, ChannelType>();

  /** The channel's people when not everybody in the workspace may read it; null when they may. */
  const readersOf = async (workspaceId: string, channelId: string): Promise<string[] | null> => {
    let type = types.get(channelId);
    if (!type) {
      type = (await findChannel(db, channelId))?.type;
      // Gone, with whatever would have said who was in it.
      if (!type) return [];
      if (types.size >= REMEMBERED) types.clear();
      types.set(channelId, type);
    }
    if (type === "public") return null;
    const people = await peopleOf(db, channelId);
    // One that nobody is left in is there for those who may archive it (ADR-0220).
    return people.length > 0 || type !== "private"
      ? people
      : await membersWithRole(db, workspaceId, ROLE_MATRIX["channels.archive"]);
  };

  return (type, payload, options) => {
    const about = payload as About;
    const { workspaceId } = about;
    if (!workspaceId) return null;
    const to = (people: readonly string[]) => people.map((id) => personalTopic(workspaceId, id));
    if (type === "read_state.updated") return to(about.userId ? [about.userId] : []);
    if (type === "audit.logged") {
      return membersWithRole(db, workspaceId, ROLE_MATRIX["audit.read"]).then(to);
    }
    if (about.channelId && types.get(about.channelId) === "public") return null;
    if (!about.channelId && !about.threadRootId) return null;
    return (async () => {
      const channelId =
        about.channelId ?? (await getMessage(db, about.threadRootId ?? ""))?.channelId;
      const people = channelId ? await readersOf(workspaceId, channelId) : [];
      return people && to([...people, ...(options.alsoFor ?? [])]);
    })();
  };
}
