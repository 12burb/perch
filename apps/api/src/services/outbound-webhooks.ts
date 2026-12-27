/**
 * Outbound webhooks (spec §6 `outbound_webhooks`, §7.1 `.../webhooks/outbound`, §7.7
 * `webhook.delivered|failed`; ADR-0221): a workspace's events, posted to an address of an admin's.
 *
 * What is sent is what every member of the workspace can hear on `/api/ws` anyway: ids, and what
 * became of them. A message, a private channel or somebody's inbox is not on the list. Each delivery
 * is a job, so one that fails is tried again and one that was waiting outlives a restart; it is signed
 * as https://www.standardwebhooks.com says, so whoever receives it has a library to check it with.
 */
import type { Bus, Unsubscribe } from "@perch/bus";
import type { Db, Job, OutboundWebhook } from "@perch/db";
import type { BusEvent, BusEventName } from "@perch/events";
import type { Queue } from "@perch/jobs";
import type { Vault } from "@perch/vault";
import type { ActorContext } from "../auth/authorize.ts";
import { PerchError } from "../errors.ts";
import type { Logger } from "../logging.ts";
import {
  type OutboundOptions,
  OutboundRefused,
  outboundFetch,
  requireReachable,
} from "../net/outbound.ts";
import {
  deleteOutboundWebhook,
  dropDeliveries,
  getOutboundWebhook,
  insertOutboundWebhook,
  listOutboundWebhooks,
  outboundFor,
  updateOutboundWebhook,
  waitingDeliveries,
} from "../repos/outbound-webhooks.ts";

export const OUTBOUND_QUEUE = "webhooks.outbound";

/** What can be asked for. Everything here is on the workspace's own topic, never on a channel's. */
export const OUTBOUND_EVENTS = [
  "work_item.created",
  "work_item.updated",
  "work_item.state_changed",
  "work_item.assigned",
  "intake.received",
  "intake.accepted",
  "intake.declined",
  "session.created",
  "session.status",
  "merge.landed",
  "merge.failed",
  "race.decided",
  "project.created",
  "project.updated",
  "project.deleted",
  "member.added",
  "member.removed",
  "member.role_changed",
  "connection.failed",
  "budget.warning",
  "budget.exceeded",
  "policy.violation",
] as const satisfies readonly BusEventName[];

/** As many as one workspace has: each event is posted once for every one that wants it. */
export const MAX_OUTBOUND = 20;
/** Tried this often, further and further apart, which comes to about an hour. */
export const OUTBOUND_ATTEMPTS = 12;
/** This many events given up on in a row, and the endpoint is switched off. */
export const OUTBOUND_GIVE_UPS = 5;
/** As many as wait for one endpoint before it is taken for one that is not coming back. */
export const OUTBOUND_WAITING = 1_000;

const TIMEOUT_MS = 10_000;
/**
 * How long an endpoint that could not be reached is left alone. There is one worker for all of them,
 * and one that never answers would have ten seconds of it for every event that is waiting.
 */
const REST_MS = 60_000;
/** Nobody reads the answer; only its status counts. */
const MAX_ANSWER_BYTES = 64 * 1024;
const SECRET_PREFIX = "whsec_";
const SYSTEM: ActorContext = { actor: { type: "system" }, meta: {} };

export type OutboundWebhooksDeps = {
  db: Db;
  bus: Bus;
  vault: Vault;
  queue: Queue;
  log: Logger;
  /** What an address may reach (ADR-0173), and in tests what stands in for DNS and the network. */
  outbound: OutboundOptions;
};

/** One event on its way, as the job keeps it: the same `id` and body however often it is tried. */
type Waiting = { webhookId: string; event: Pick<BusEvent, "id" | "type" | "ts" | "payload"> };

export class OutboundWebhooksService {
  /** Until when, by endpoint. */
  private readonly resting = new Map<string, number>();

  constructor(private readonly deps: OutboundWebhooksDeps) {}

  /** Makes an endpoint and hands back its signing secret exactly once. */
  async create(input: {
    workspaceId: string;
    url: string;
    events: readonly string[];
    createdBy: string;
    by: ActorContext;
  }): Promise<{ webhook: OutboundWebhook; secret: string }> {
    const { username, password } = new URL(input.url);
    if (username || password) {
      throw PerchError.validation("leave the name and password out: the signature says who it is", {
        field: "url",
      });
    }
    await requireReachable(input.url, "url", { ...this.deps.outbound, requireHttps: true });
    if ((await this.list(input.workspaceId)).length >= MAX_OUTBOUND) {
      throw PerchError.conflict(`a workspace has at most ${MAX_OUTBOUND} outbound webhooks`);
    }
    const bytes = crypto.getRandomValues(new Uint8Array(32));
    const secret = `${SECRET_PREFIX}${Buffer.from(bytes).toString("base64")}`;
    const webhook = await insertOutboundWebhook(this.deps.db, {
      workspaceId: input.workspaceId,
      url: input.url,
      events: [...new Set(input.events)],
      ciphertext: await this.deps.vault.encrypt(secret),
      createdBy: input.createdBy,
    });
    await this.deps.bus.publish(
      "webhook.created",
      { workspaceId: input.workspaceId, webhookId: webhook.id, direction: "outbound" },
      input.by,
    );
    return { webhook, secret };
  }

  list(workspaceId: string): Promise<OutboundWebhook[]> {
    return listOutboundWebhooks(this.deps.db, workspaceId);
  }

  /** On again after Perch switched it off, or off for a while. */
  async setEnabled(
    workspaceId: string,
    id: string,
    enabled: boolean,
    by: ActorContext,
  ): Promise<OutboundWebhook | null> {
    const row = await updateOutboundWebhook(this.deps.db, workspaceId, id, {
      enabled,
      ...(enabled ? { failures: 0, lastError: null } : {}),
    });
    if (row) {
      this.resting.delete(id);
      if (!enabled) await dropDeliveries(this.deps.db, OUTBOUND_QUEUE, id);
      await this.deps.bus.publish("webhook.updated", { workspaceId, webhookId: id, enabled }, by);
    }
    return row;
  }

  async remove(workspaceId: string, id: string, by: ActorContext): Promise<boolean> {
    if (!(await deleteOutboundWebhook(this.deps.db, workspaceId, id))) return false;
    this.resting.delete(id);
    await dropDeliveries(this.deps.db, OUTBOUND_QUEUE, id);
    await this.deps.bus.publish(
      "webhook.deleted",
      { workspaceId, webhookId: id, direction: "outbound" },
      by,
    );
    return true;
  }

  /** Follows the bus: an event somebody asked for becomes a job for each endpoint that did. */
  start(): Unsubscribe {
    const wanted: ReadonlySet<string> = new Set(OUTBOUND_EVENTS);
    return this.deps.bus.subscribe("*", async (event) => {
      if (!wanted.has(event.type)) return;
      const { workspaceId } = event.payload as { workspaceId?: unknown };
      // An inline session, for one, is its own topic's and nobody else's to hear.
      if (typeof workspaceId !== "string" || !event.topics.includes(`ws:${workspaceId}`)) return;
      for (const webhook of await outboundFor(this.deps.db, workspaceId, event.type)) {
        await this.queue(webhook, event);
      }
    });
  }

  private async queue(webhook: OutboundWebhook, event: BusEvent): Promise<void> {
    const waiting = await waitingDeliveries(this.deps.db, OUTBOUND_QUEUE, webhook.id);
    if (waiting >= OUTBOUND_WAITING) {
      await this.failed(webhook, `${OUTBOUND_WAITING} deliveries are waiting for it`, true);
      return;
    }
    const { id, type, ts, payload } = event;
    await this.deps.queue.enqueue({
      queue: OUTBOUND_QUEUE,
      payload: { webhookId: webhook.id, event: { id, type, ts, payload } } satisfies Waiting,
      maxAttempts: OUTBOUND_ATTEMPTS,
    });
  }

  /**
   * One try. Throwing is what has the queue try again, later. `stopping` is the worker's: a Perch that
   * is going down has seconds, which are not for a server that says nothing (ADR-0214).
   */
  async deliver(
    job: Pick<Job, "payload" | "attempts" | "maxAttempts">,
    stopping?: AbortSignal,
  ): Promise<void> {
    const { webhookId, event } = job.payload as Waiting;
    const webhook = await getOutboundWebhook(this.deps.db, webhookId);
    // Taken away or switched off since: nobody is waiting for it.
    if (!webhook?.enabled) return;
    const last = job.attempts >= job.maxAttempts;
    // Not before the last try, which is a real one: nothing is given up on without asking.
    if (!last && (this.resting.get(webhookId) ?? 0) > Date.now()) {
      throw new Error(`a webhook to ${originOf(webhook.url)} waits: it could not be reached`);
    }
    const body = JSON.stringify({
      id: event.id,
      type: event.type,
      ts: event.ts,
      workspace_id: webhook.workspaceId,
      data: event.payload,
    });
    const at = String(Math.floor(Date.now() / 1000));
    const secret = await this.deps.vault.decryptString(webhook.ciphertext).catch(() => null);
    if (secret === null) {
      // Sealed with a master key that is gone (ADR-0222): no try of this will ever be signed.
      const why = "its signing secret does not open with this Perch's master key; make it again";
      return await this.failed(webhook, why, true);
    }
    const post = outboundFetch({
      ...this.deps.outbound,
      requireHttps: true,
      timeoutMs: TIMEOUT_MS,
      maxBytes: MAX_ANSWER_BYTES,
    });
    let problem: string;
    try {
      const res = await post(webhook.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "user-agent": "Perch-Webhooks",
          "webhook-id": event.id,
          "webhook-timestamp": at,
          "webhook-signature": `v1,${await sign(secret, `${event.id}.${at}.${body}`)}`,
        },
        body,
        // Followed, a redirect would take the event to an address nobody entered.
        redirect: "manual",
        // The last try has none after it, so that one is waited for.
        ...(stopping && !last ? { signal: stopping } : {}),
      });
      await res.body?.cancel().catch(() => {});
      this.resting.delete(webhookId);
      if (res.ok) {
        await this.delivered(webhook);
        return;
      }
      problem = `it answered ${res.status}`;
      // The one status that asks not to be sent anything any more.
      if (res.status === 410) return await this.failed(webhook, problem, true);
    } catch (error) {
      // Cut short by Perch itself, which says nothing about the endpoint.
      if (stopping?.aborted && !last) throw error;
      const refused = error instanceof OutboundRefused ? error : null;
      problem = refused ? refused.message : "it could not be reached";
      if (refused?.kind === "refused") return await this.failed(webhook, problem, true);
      this.resting.set(webhookId, Date.now() + REST_MS);
    }
    if (last) return await this.failed(webhook, problem, false);
    await this.update(webhook, { lastError: problem });
    throw new Error(`a webhook to ${originOf(webhook.url)} was not delivered: ${problem}`);
  }

  private async delivered(webhook: OutboundWebhook): Promise<void> {
    await this.update(webhook, { lastDeliveryAt: new Date(), lastError: null, failures: 0 });
    await this.deps.bus.publish(
      "webhook.delivered",
      {
        workspaceId: webhook.workspaceId,
        webhookId: webhook.id,
        url: originOf(webhook.url),
      },
      SYSTEM,
    );
  }

  /** An event given up on. `off` switches the endpoint off now rather than after a few of them. */
  private async failed(webhook: OutboundWebhook, error: string, off: boolean): Promise<void> {
    const failures = webhook.failures + 1;
    const enabled = !off && failures < OUTBOUND_GIVE_UPS;
    await this.update(webhook, { failures, lastError: error, enabled });
    // Left where they are, they would count as waiting for it the moment it is on again.
    if (!enabled) await dropDeliveries(this.deps.db, OUTBOUND_QUEUE, webhook.id);
    const url = originOf(webhook.url);
    this.deps.log.warn(
      { webhookId: webhook.id, url, error, enabled },
      "an outbound webhook was given up on",
    );
    await this.deps.bus.publish(
      "webhook.failed",
      {
        workspaceId: webhook.workspaceId,
        webhookId: webhook.id,
        url,
        error: enabled ? error : `${error}, and it was switched off`,
      },
      SYSTEM,
    );
  }

  private async update(
    webhook: OutboundWebhook,
    values: Parameters<typeof updateOutboundWebhook>[3],
  ): Promise<void> {
    await updateOutboundWebhook(this.deps.db, webhook.workspaceId, webhook.id, values);
  }

  jobHandlers(): Parameters<Queue["worker"]>[0]["handlers"] {
    return { [OUTBOUND_QUEUE]: (job, { signal }) => this.deliver(job, signal) };
  }
}

/** The part of an address that is no secret: what follows it can be a token. */
function originOf(url: string): string {
  return new URL(url).origin;
}

/** Standard Webhooks' `v1`: HMAC-SHA256, base64, keyed with the bytes behind `whsec_`. */
async function sign(secret: string, signed: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    Buffer.from(secret.slice(SECRET_PREFIX.length), "base64"),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(signed));
  return Buffer.from(mac).toString("base64");
}
