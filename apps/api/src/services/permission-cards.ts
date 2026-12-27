/**
 * The card a bot asks a permission with (spec §5.3 "asks permissions in-thread", §3.5
 * `requires_permission`), for a tool of a connection and for what a coding session wants to do.
 *
 * The question can be answered in more places than the card: the inbox, the session's own pane, a
 * script. So the card says exactly what would be done, and says it was answered wherever that was
 * (ADR-0218): a button that is still there reads as a question that is still open.
 */
import type { Bus } from "@perch/bus";
import type { BlockState, Db } from "@perch/db";
import { type CardAt, findCard, rewriteMessageBlocks } from "../repos/messages.ts";
import { listEvents } from "../repos/sessions.ts";
import { resolve } from "./interactions.ts";

/** The most of it a card carries, which is still something a person can read. */
export const MOST_ASKED = 20_000;

/**
 * What would be done, in full and in one way only. It is the model's writing, and whoever steered the
 * model may have written it, so a line break in a value is not a new field here, and a character that
 * shows nothing or turns the text around is written out.
 */
export function exactly(args: unknown): string {
  const text = JSON.stringify(args ?? {}, null, 2) ?? "{}";
  return text.replace(/[\p{Cf}\p{DI}\p{Zl}\p{Zp}]|[\u007f-\u009f]/gu, (one) =>
    // By its halves where it has two, which is how JSON writes it.
    one
      .split("")
      .map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`)
      .join(""),
  );
}

/** The same for what a session's engine asked, from its transcript; empty when it did not say. */
export async function askedDetail(
  db: Db,
  asked: { sessionId: string; permissionId: string; seq: number },
): Promise<{ detail?: string }> {
  const [row] = await listEvents(db, asked.sessionId, asked.seq - 1, 1);
  const event = row?.event;
  if (event?.type !== "permission" || event.id !== asked.permissionId) return {};
  const said = Object.keys(Object(event.args)).some((name) => name !== "toolCallId");
  if (!said) return {};
  const detail = exactly(event.args);
  if (detail.length <= MOST_ASKED) return { detail };
  const more = detail.length - MOST_ASKED;
  return { detail: `${detail.slice(0, MOST_ASKED)}\n… ${more} more characters, in the session` };
}

export type CardAnswer = {
  decision: "approved" | "denied";
  by: { type: BlockState["byType"]; id: string; name?: string | undefined };
};

/**
 * Writes an answer into its card. One that says the same already is left alone; one that says something
 * else is corrected, because the answer that counted is this one. With `ifOpen` an answered card keeps
 * its answer.
 */
export async function settleCard(
  deps: { db: Db; bus: Bus },
  at: CardAt & { workspaceId: string },
  answer: CardAnswer,
  options: { ifOpen?: boolean } = {},
): Promise<void> {
  const { decision, by } = answer;
  const isOver = (state: BlockState | undefined) =>
    state !== undefined &&
    (options.ifOpen === true || (state.byId === by.id && state.values.decision === decision));
  const card = await findCard(deps.db, at);
  if (!card) return;
  let changed = false;
  await rewriteMessageBlocks(
    deps.db,
    card.id,
    (current) =>
      current.blocks.map((block) => {
        if (block.type !== "approve_deny" || block.id !== at.blockId || isOver(block.state)) {
          return block;
        }
        changed = true;
        return resolve(block, {
          byType: by.type,
          byId: by.id,
          ...(by.name ? { byName: by.name } : {}),
          at: new Date().toISOString(),
          values: { decision },
        });
      }),
    { type: "system", id: by.id, history: false },
  );
  if (!changed) return;
  await deps.bus.publish(
    "message.updated",
    { workspaceId: at.workspaceId, channelId: at.channelId, messageId: card.id },
    { actor: { type: by.type, id: by.id }, meta: {} },
  );
}
