/**
 * Answering a permission from the Inbox (spec §5.7 "approval inbox"; tasks 2.10, 3.6).
 *
 * Two things ask: a session's agent, whose item points at `<session>:<permission>`, and a bot that
 * wants to use a connection, whose item points at the call it parked. Each has its own door.
 */
import type { PerchClient } from "@perch/api-client";
import { unwrap } from "../lib/api.ts";
import type { InboxItemRow } from "../lib/queries.ts";

export type Asking = Pick<InboxItemRow, "workspace_id" | "ref_type" | "ref_id">;

export async function answerItem(
  client: PerchClient,
  item: Asking,
  decision: "allow" | "deny",
): Promise<void> {
  if (item.ref_type === "bot_tool_call") {
    unwrap(
      await client.POST("/api/workspaces/{ws}/bot-tool-calls/{call}/decide", {
        params: { path: { ws: item.workspace_id, call: item.ref_id } },
        body: { decision: decision === "allow" ? "approved" : "denied" },
      }),
    );
    return;
  }
  const cut = item.ref_id.lastIndexOf(":");
  unwrap(
    await client.POST("/api/sessions/{s}/permissions/{id}", {
      params: { path: { s: item.ref_id.slice(0, cut), id: item.ref_id.slice(cut + 1) } },
      body: { answer: decision },
    }),
  );
}

/** Does one thing to each, and says what went wrong only once the others have had their turn. */
export async function each<T>(all: readonly T[], run: (one: T) => Promise<void>): Promise<void> {
  const failed: unknown[] = [];
  for (const one of all) {
    try {
      await run(one);
    } catch (error) {
      failed.push(error);
    }
  }
  if (failed.length > 0) throw failed[0];
}
