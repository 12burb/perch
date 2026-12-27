/**
 * The cards Perch writes about its own work: a race, the merge queue, a background session, a deploy.
 *
 * A card is a message, so it is announced as one. An open channel reads what an event names and
 * nothing else (ADR-0208): a card that is written without a word stays, on every screen that is open,
 * as it was when that screen was drawn, with its buttons and without its result.
 */
import type { Bus } from "@perch/bus";
import type { Db, Message, MessageBlock } from "@perch/db";
import type { ActorContext } from "../auth/authorize.ts";
import { insertMessage, updateMessageBlocks } from "../repos/messages.ts";

export type CardDeps = { db: Db; bus: Bus };

export async function postCard(
  deps: CardDeps,
  values: {
    workspaceId: string;
    channelId: string;
    threadRootId?: string | null;
    /** The person's when they pressed a button for it, and Perch's own otherwise. */
    authorType: "user" | "system";
    authorId: string;
    blocks: MessageBlock[];
  },
  by: ActorContext,
): Promise<Message> {
  const card = await insertMessage(deps.db, values);
  await deps.bus.publish(
    "message.created",
    {
      workspaceId: card.workspaceId,
      channelId: card.channelId,
      messageId: card.id,
      ...(card.threadRootId ? { threadRootId: card.threadRootId } : {}),
      authorType: values.authorType,
      authorId: values.authorId,
    },
    by,
  );
  return card;
}

/**
 * The same card with what it says now. It keeps no history: Perch is rewriting its own status line,
 * and nobody edited anything (task 3.15). Null when somebody has deleted it.
 */
export async function redrawCard(
  deps: CardDeps,
  card: Message,
  blocks: MessageBlock[],
  by: ActorContext,
): Promise<Message | null> {
  const now = await updateMessageBlocks(deps.db, card, blocks, {
    type: "system",
    id: card.authorId,
    history: false,
  });
  if (!now) return null;
  await deps.bus.publish(
    "message.updated",
    { workspaceId: now.workspaceId, channelId: now.channelId, messageId: now.id },
    by,
  );
  return now;
}
