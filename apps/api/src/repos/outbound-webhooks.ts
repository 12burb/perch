/** outbound_webhooks: the addresses a workspace's events are sent to (spec §6, §7.1; ADR-0221). */
import { type Db, type NewOutboundWebhook, type OutboundWebhook, schema } from "@perch/db";
import { and, count, desc, eq, sql } from "drizzle-orm";

const { jobs, outboundWebhooks } = schema;

export async function insertOutboundWebhook(
  db: Db,
  values: NewOutboundWebhook,
): Promise<OutboundWebhook> {
  const [row] = await db.insert(outboundWebhooks).values(values).returning();
  if (!row) throw new Error("insert outbound_webhooks returned no row");
  return row;
}

export function listOutboundWebhooks(db: Db, workspaceId: string): Promise<OutboundWebhook[]> {
  return db
    .select()
    .from(outboundWebhooks)
    .where(eq(outboundWebhooks.workspaceId, workspaceId))
    .orderBy(desc(outboundWebhooks.createdAt));
}

/** The ones of a workspace that are on and asked for this kind of event. */
export async function outboundFor(
  db: Db,
  workspaceId: string,
  event: string,
): Promise<OutboundWebhook[]> {
  const rows = await db
    .select()
    .from(outboundWebhooks)
    .where(and(eq(outboundWebhooks.workspaceId, workspaceId), eq(outboundWebhooks.enabled, true)));
  return rows.filter((row) => row.events.includes(event));
}

export async function getOutboundWebhook(db: Db, id: string): Promise<OutboundWebhook | null> {
  const [row] = await db
    .select()
    .from(outboundWebhooks)
    .where(eq(outboundWebhooks.id, id))
    .limit(1);
  return row ?? null;
}

export async function updateOutboundWebhook(
  db: Db,
  workspaceId: string,
  id: string,
  values: Partial<
    Pick<OutboundWebhook, "enabled" | "failures" | "lastDeliveryAt" | "lastError" | "events">
  >,
): Promise<OutboundWebhook | null> {
  const [row] = await db
    .update(outboundWebhooks)
    .set({ ...values, updatedAt: new Date() })
    .where(and(eq(outboundWebhooks.id, id), eq(outboundWebhooks.workspaceId, workspaceId)))
    .returning();
  return row ?? null;
}

export async function deleteOutboundWebhook(
  db: Db,
  workspaceId: string,
  id: string,
): Promise<boolean> {
  const rows = await db
    .delete(outboundWebhooks)
    .where(and(eq(outboundWebhooks.id, id), eq(outboundWebhooks.workspaceId, workspaceId)))
    .returning({ id: outboundWebhooks.id });
  return rows.length > 0;
}

/** The deliveries that wait for one of them. */
function waitingFor(queue: string, webhookId: string) {
  return and(eq(jobs.queue, queue), sql`${jobs.payload} ->> 'webhookId' = ${webhookId}::text`);
}

export async function waitingDeliveries(db: Db, queue: string, webhookId: string): Promise<number> {
  const [row] = await db
    .select({ waiting: count() })
    .from(jobs)
    .where(waitingFor(queue, webhookId));
  return row?.waiting ?? 0;
}

export async function dropDeliveries(db: Db, queue: string, webhookId: string): Promise<void> {
  await db.delete(jobs).where(waitingFor(queue, webhookId));
}
