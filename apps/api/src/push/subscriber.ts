/**
 * What is said to somebody, on their phone (task 2.3; spec §5.2 "web push", §9.1 "every state change
 * emits a bus event; WS fan-out, inbox, webhooks and audit subscribe"): being named, a direct
 * message, and an answer in a thread they are in (ADR-0215).
 *
 * Push subscribes the same way: it watches `message.created`, works out who it is for, and sends
 * each of them one notification per device. Nothing here changes what a message is — a feature that
 * wanted notifications would otherwise have to know about phones, and this is the seam that keeps
 * it from having to.
 *
 * The work runs detached from the event (ADR-0173). The bus waits for its subscribers, and a push
 * service is a third party on the far side of the internet: the message that set it off is posted
 * the moment it is written, and the notification follows when the push service gets to it.
 */
import type { Bus, Unsubscribe } from "@perch/bus";
import type { Db } from "@perch/db";
import { schema } from "@perch/db";
import type { Vault } from "@perch/vault";
import { eq } from "drizzle-orm";
import type { Logger } from "../logging.ts";
import type { FetchLike } from "../net/outbound.ts";
import { getChannel, listMembers } from "../repos/channels.ts";
import { authorNameOf, getMessage, peopleInThread } from "../repos/messages.ts";
import { findMembership } from "../repos/workspaces.ts";
import { messagePath, namedIn } from "../services/messages.ts";
import { notify, type PushDeps, type PushMessage } from "../services/push.ts";

const { workspaces } = schema;

export type PushSubscriberDeps = {
  bus: Bus;
  db: { db: Db };
  vault: Vault;
  env: PushDeps["env"];
  log: Logger;
  /** Overridable so a test can be the push service. */
  fetcher?: FetchLike;
  /** How long one push service gets (tests shorten it). */
  timeoutMs?: number;
};

/** Stops the subscriber; `settled` resolves once the pushes it already started have finished. */
export type PushSubscriber = Unsubscribe & { settled: () => Promise<void> };

/** The first line of what was said, which is all a notification has room for. */
function preview(blocks: { type: string }[]): string {
  const said = blocks
    .map((block) => ("text" in block && typeof block.text === "string" ? block.text : ""))
    .join(" ")
    .replace(/<@([a-z0-9._-]+)>/gi, "@$1")
    .replace(/<#([a-z0-9._-]+)>/gi, "#$1")
    .trim();
  return said.length > 140 ? `${said.slice(0, 137)}…` : said;
}

/** Everybody a message is for who should hear about it, told on every device they have. */
async function pushFor(
  deps: PushSubscriberDeps,
  messageId: string,
  signal: AbortSignal,
  /** Of a message that was changed: only those it names now and did not before. */
  since?: readonly string[],
): Promise<void> {
  const message = await getMessage(deps.db.db, messageId);
  if (!message || message.deletedAt || message.authorType === "system") return;
  const channel = await getChannel(deps.db.db, message.channelId);
  if (!channel) return;
  const told = new Set(since ?? (await namedIn(deps.db.db, message)));
  // What a person says: a bot's answer is written after it is posted, and is there when they look.
  const byPerson = message.authorType === "user" && !since;
  if (byPerson && message.threadRootId) {
    for (const id of await peopleInThread(deps.db.db, message.threadRootId)) told.add(id);
  }
  // Saying something is not a notification to oneself, and neither is naming somebody who is not here.
  told.delete(message.authorId);
  const toAll = byPerson && (channel.type === "dm" || channel.type === "group");
  // Most of what is said in a channel is for nobody in particular: its list is not read for that.
  if (!toAll && told.size === 0) return;
  const here = (await listMembers(deps.db.db, channel.id)).filter(
    (one) =>
      one.memberType === "user" &&
      one.memberId !== message.authorId &&
      (toAll || told.has(one.memberId)),
  );
  if (here.length === 0) return;

  const said = await authorNameOf(deps.db.db, message);
  const [workspace] = await deps.db.db
    .select({ slug: workspaces.slug })
    .from(workspaces)
    .where(eq(workspaces.id, message.workspaceId))
    .limit(1);

  const note: PushMessage = {
    title: `${said}${channel.name ? ` in #${channel.name}` : ""}`,
    body: preview(message.blocks),
    url: messagePath(workspace?.slug ?? message.workspaceId, message),
    // One notification per channel: ten mentions in a row replace each other on the phone.
    tag: `channel:${channel.id}`,
  };

  for (const { memberId } of here) {
    if (signal.aborted) return;
    // The channel's list is not the last word: the workspace has to know them too (ADR-0199).
    if (!(await findMembership(deps.db.db, channel.workspaceId, memberId))) continue;
    try {
      await notify(
        { db: deps.db, vault: deps.vault, env: deps.env },
        memberId,
        note,
        deps.fetcher ?? fetch,
        { signal, ...(deps.timeoutMs ? { timeoutMs: deps.timeoutMs } : {}) },
      );
    } catch (error) {
      // What went wrong for one of them is not the others' to miss it for.
      deps.log.warn({ err: error, messageId, userId: memberId }, "push to one person failed");
    }
  }
}

export function startPushSubscriber(deps: PushSubscriberDeps): PushSubscriber {
  const stopping = new AbortController();
  const running = new Set<Promise<void>>();
  // Detached, with its own catch: a push that fails is a notification somebody misses, never a
  // message that fails to send, and a slow one never makes the message wait (ADR-0173).
  const start = (messageId: string, since?: readonly string[]) => {
    const work = pushFor(deps, messageId, stopping.signal, since)
      .catch((error: unknown) => {
        deps.log.warn({ err: error, messageId }, "push for a message failed");
      })
      .finally(() => {
        running.delete(work);
      });
    running.add(work);
  };
  const offs = [
    deps.bus.subscribe("message.created", (event) => start(event.payload.messageId)),
    // Named later: in an edit, or by a bot whose answer is finished now (ADR-0220).
    deps.bus.subscribe("message.updated", ({ payload }) => {
      if (payload.named?.length) start(payload.messageId, payload.named);
    }),
  ];
  const stop = () => {
    for (const off of offs) off();
    // Pushes still waiting on a push service are abandoned rather than awaited at shutdown.
    stopping.abort();
  };
  return Object.assign(stop, {
    settled: async () => {
      await Promise.allSettled([...running]);
    },
  });
}
