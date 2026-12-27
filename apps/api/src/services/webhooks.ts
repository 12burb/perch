/**
 * Inbound webhooks (spec §3.5 "inbound webhooks at /hooks/:provider/:id with signature
 * verification → channel cards"; task 3.4).
 *
 * A webhook is a row: a provider, a channel, and a secret. What arrives at `/hooks/:provider/:id`
 * is checked against that secret with the provider's own scheme (ADR-0119), refused if it is a
 * replay, turned into a card in the channel, and offered to any bot whose spec says `on: webhook`.
 *
 * Nothing here trusts the body. It decides what the card says from a handful of fields it knows,
 * and everything it puts on screen is somebody else's words — clipped, never executed, never asked
 * of a model without the wrapper the bot runtime puts round untrusted text.
 */

import type { Bus } from "@perch/bus";
import {
  openDelivery,
  readProviderSecret,
  secretIsTheProviders,
  valueAt,
  verifyDelivery,
  webhookSecret,
} from "@perch/connect";
import type { Db, MessageBlock, Webhook } from "@perch/db";
import type { Vault } from "@perch/vault";
import type { ActorContext } from "../auth/authorize.ts";
import { PerchError } from "../errors.ts";
import type { Logger } from "../logging.ts";
import { getChannel } from "../repos/channels.ts";
import { insertMessage } from "../repos/messages.ts";
import {
  deleteWebhook,
  firstTime,
  getWebhook,
  insertWebhook,
  listWebhooks,
  touchWebhook,
} from "../repos/webhooks.ts";
import { channelFor } from "./channels.ts";
import type { ConnectionsService } from "./connections.ts";

/** A body bigger than this is not a webhook, it is somebody having a go. */
export const MAX_DELIVERY_BYTES = 1024 * 1024;

export type WebhooksDeps = {
  db: Db;
  bus: Bus;
  vault: Vault;
  connections: Pick<ConnectionsService, "manifest" | "connectionFor">;
  /** A delivery may set a bot off (spec §5.3 `webhook` trigger). */
  bots: { onWebhook: (input: WebhookTrigger) => void };
  log: Logger;
};

/**
 * `secret` is what somebody pastes into the provider, and is null for a provider that makes its own:
 * there the pasting goes the other way (task 3.25, ADR-0221).
 */
export type MadeWebhook = { webhook: Webhook; secret: string | null };

/** What a bot with an `on: webhook` trigger is handed (spec §5.3). */
export type WebhookTrigger = {
  workspaceId: string;
  channelId: string;
  provider: string;
  event: string | null;
  messageId: string;
  payload: Record<string, unknown>;
  by: ActorContext;
};

export type Delivered =
  /** The card is in the channel, or was already: `duplicate` is the same delivery sent twice. */
  | { status: "posted"; messageId: string }
  | { status: "duplicate"; messageId: null }
  /** The provider asked whether this endpoint is ours, and this is what it wants to hear. */
  | { status: "challenge"; challenge: string };

/**
 * How often one endpoint's refusals go in the audit log. Anybody who has its address can cause them,
 * and a log that a stranger can fill is no use to whoever reads it.
 */
const REFUSED_EVERY_MS = 10 * 60_000;

export class WebhooksService {
  /** When a refusal was last recorded, by endpoint. */
  private readonly refusedAt = new Map<string, number>();

  constructor(private readonly deps: WebhooksDeps) {}

  /** Makes an endpoint and hands back its secret exactly once. */
  async create(input: {
    workspaceId: string;
    provider: string;
    name: string;
    channelId: string;
    connectionId?: string | undefined;
    /** The provider's own secret or public key, for one that makes it itself (ADR-0221). */
    key?: string | undefined;
    createdBy: string;
    by: ActorContext;
  }): Promise<MadeWebhook> {
    // A provider Perch has no manifest for has no signature scheme either.
    const manifest = this.deps.connections.manifest(input.provider);
    // A private channel is wired up by somebody who is in it; to anybody else it is not there.
    const channel = await channelFor(
      { db: { db: this.deps.db }, bus: this.deps.bus },
      input.workspaceId,
      input.channelId,
      input.createdBy,
    );
    if (channel.archivedAt) throw PerchError.conflict("this channel is archived");
    // A connection it names is one this person may use in this workspace (§3.5): an id that names
    // nothing, another workspace's, or somebody else's personal one is not found.
    const connection = input.connectionId
      ? await this.deps.connections.connectionFor(
          input.workspaceId,
          input.createdBy,
          input.connectionId,
        )
      : null;
    if (input.connectionId && !connection) throw PerchError.notFound("connection");
    const theirs = secretIsTheProviders(manifest);
    if (input.key !== undefined && !theirs) {
      throw PerchError.validation(
        `${manifest.name} is verified with a secret Perch generates, so there is no key to paste in`,
      );
    }
    let secret = webhookSecret();
    if (theirs) {
      const read = readProviderSecret(manifest, input.key ?? "");
      if (!read.ok) throw PerchError.validation(read.reason, { field: "key" });
      secret = read.secret;
    }
    const webhook = await insertWebhook(this.deps.db, {
      workspaceId: input.workspaceId,
      provider: input.provider,
      name: input.name,
      channelId: channel.id,
      connectionId: connection?.id ?? null,
      ciphertext: await this.deps.vault.encrypt(secret),
      createdBy: input.createdBy,
    });
    await this.deps.bus.publish(
      "webhook.created",
      {
        workspaceId: webhook.workspaceId,
        webhookId: webhook.id,
        direction: "inbound",
        provider: webhook.provider,
      },
      input.by,
    );
    // Nothing to show once for a key that was theirs to begin with.
    return { webhook, secret: theirs ? null : secret };
  }

  list(workspaceId: string): Promise<Webhook[]> {
    return listWebhooks(this.deps.db, workspaceId);
  }

  async remove(workspaceId: string, id: string, by: ActorContext): Promise<boolean> {
    const gone = await deleteWebhook(this.deps.db, workspaceId, id);
    if (!gone) return false;
    this.refusedAt.delete(id);
    await this.deps.bus.publish(
      "webhook.deleted",
      { workspaceId, webhookId: id, direction: "inbound", provider: gone.provider },
      by,
    );
    return true;
  }

  /**
   * One delivery, start to finish. `read` is the body, and it is asked for only once there is an
   * endpoint to check it against and something in the headers to check it with. Every refusal is the same shape so the provider's retry logic
   * has something to work with, and none of them says why in a way that helps a guesser.
   */
  async deliver(input: {
    provider: string;
    id: string;
    headers: Headers;
    read: () => Promise<string>;
    by: ActorContext;
  }): Promise<Delivered> {
    const webhook = await getWebhook(this.deps.db, input.id);
    // A wrong id and a wrong provider are the same answer: this endpoint is not here.
    if (!webhook || webhook.provider !== input.provider) throw PerchError.notFound("webhook");
    if (webhook.status !== "active") throw PerchError.notFound("webhook");
    const manifest = this.deps.connections.manifest(webhook.provider);
    const secret = await this.deps.vault.decryptString(webhook.ciphertext);

    const { header } = manifest.webhook;
    if (manifest.webhook_signature !== "none" && !input.headers.has(header)) {
      throw await this.refused(webhook, `no ${header} on this delivery`, input.by);
    }
    const body = await input.read();
    const verdict = await verifyDelivery({ manifest, headers: input.headers, body, secret });
    if (!verdict.ok) throw await this.refused(webhook, verdict.reason, input.by);

    const { delivery, payload, challenge } = openDelivery({
      manifest,
      headers: input.headers,
      body,
      delivery: verdict.delivery,
    });
    if (challenge !== null) return { status: "challenge", challenge };
    // An archived channel is a record nobody adds to, and a refusal is what the provider shows its own
    // people: a 200 would leave the endpoint looking healthy with nobody reading what it sends.
    const channel = await getChannel(this.deps.db, webhook.channelId);
    if (!channel || channel.archivedAt) throw PerchError.conflict("this channel is archived");

    // The same delivery twice is one card. A provider that never heard the 200 will send again —
    // so the delivery is remembered with its card or not at all: remembered alone, a card that
    // could not be written would make the retry a duplicate of nothing.
    const deliveryId = delivery.id ?? (await hashOf(body));
    const card = cardFor(webhook.provider, delivery.event, payload);
    const message = await this.deps.db.transaction(async (tx) => {
      const seen = { webhookId: webhook.id, deliveryId, event: delivery.event };
      if (!(await firstTime(tx, seen))) return null;
      return await insertMessage(tx, {
        workspaceId: webhook.workspaceId,
        channelId: webhook.channelId,
        authorType: "system",
        authorId: webhook.createdBy ?? webhook.id,
        blocks: [card] as MessageBlock[],
      });
    });
    if (!message) return { messageId: null, status: "duplicate" };
    await touchWebhook(this.deps.db, webhook.id);
    await this.deps.bus.publish(
      "webhook.received",
      { workspaceId: webhook.workspaceId, webhookId: webhook.id, provider: webhook.provider },
      input.by,
    );
    await this.deps.bus.publish(
      "message.created",
      {
        workspaceId: webhook.workspaceId,
        channelId: webhook.channelId,
        messageId: message.id,
        authorType: "system",
        authorId: webhook.createdBy ?? webhook.id,
      },
      input.by,
    );
    // And a bot may have been waiting for exactly this (spec §5.3's `webhook` trigger).
    this.deps.bots.onWebhook({
      workspaceId: webhook.workspaceId,
      channelId: webhook.channelId,
      provider: webhook.provider,
      event: delivery.event,
      messageId: message.id,
      payload: payload ?? {},
      by: input.by,
    });
    return { messageId: message.id, status: "posted" };
  }

  /**
   * What a delivery that is not the provider's is told, and what the operator, and now and then the
   * audit log, reads about it.
   */
  private async refused(webhook: Webhook, reason: string, by: ActorContext): Promise<PerchError> {
    this.deps.log.warn(
      { webhookId: webhook.id, provider: webhook.provider, reason },
      "a webhook delivery was refused",
    );
    const now = Date.now();
    if (now - (this.refusedAt.get(webhook.id) ?? 0) >= REFUSED_EVERY_MS) {
      this.refusedAt.set(webhook.id, now);
      const { workspaceId, provider } = webhook;
      await this.deps.bus.publish(
        "webhook.failed",
        { workspaceId, webhookId: webhook.id, provider, error: reason },
        by,
      );
    }
    return PerchError.forbidden(reason, { rule: "webhook.signature" });
  }
}

function str(value: unknown, max = 300): string {
  return typeof value === "string" ? value.slice(0, max) : "";
}

/** The first of these paths with some words at it. */
function firstAt(payload: Record<string, unknown>, paths: string[], max?: number): string {
  for (const path of paths) {
    const value = valueAt(payload, path);
    const text = str(typeof value === "number" ? String(value) : value, max);
    if (text) return text;
  }
  return "";
}

/**
 * What the card says. Perch knows a handful of shapes well enough to write a line about them; for
 * anything else the event's own name is the title, with whatever id, words and link the payload has
 * in the places providers put them. A payload nobody could read is said to be one.
 */
export function cardFor(
  provider: string,
  event: string | null,
  payload: Record<string, unknown> | null,
): MessageBlock {
  const fields: { label: string; value: string }[] = [];
  let title = event ?? "delivery";
  let url = "";
  let text = "";

  if (!payload) {
    text = "Perch could not read what this delivery says: there is no JSON object in it.";
  } else if (event === "push") {
    const ref = str(payload.ref).replace(/^refs\/heads\//, "");
    const commits = Array.isArray(payload.commits) ? payload.commits.length : 0;
    const who = firstAt(payload, ["pusher.name", "sender.login"], 60);
    title = `${commits} commit${commits === 1 ? "" : "s"} on ${ref || "a branch"}`;
    if (who) fields.push({ label: "by", value: who });
    const repo = str(valueAt(payload, "repository.full_name"), 120);
    if (repo) fields.push({ label: "repo", value: repo });
    url = firstAt(payload, ["url", "data.url", "compare"], 2_000);
    const first = Array.isArray(payload.commits) ? payload.commits[0] : null;
    text = str(
      first !== null && first !== undefined && typeof first === "object"
        ? ((first as { message?: unknown }).message ?? "")
        : "",
    );
  } else if (event?.startsWith("deployment")) {
    title = firstAt(payload, ["payload.name", "payload.deployment.name", "name"], 120) || event;
    url = firstAt(
      payload,
      [
        "url",
        "data.url",
        "payload.links.deployment",
        "payload.url",
        "deployment_status.target_url",
      ],
      2_000,
    );
    const target = str(valueAt(payload, "payload.target"), 60);
    if (target) fields.push({ label: "target", value: target });
  } else {
    const action = str(payload.action, 60);
    if (action) fields.push({ label: "action", value: action });
    const id = firstAt(payload, ["data.object.id", "issue.key", "data.id", "id"], 120);
    if (id) fields.push({ label: "id", value: id });
    text = firstAt(payload, CARD_TEXT);
    url = firstAt(payload, CARD_URL, 2_000);
  }

  return {
    type: "webhook_card",
    provider,
    event: event ?? "delivery",
    title: title.slice(0, 300),
    ...(text ? { text: text.slice(0, 2_000) } : {}),
    ...(/^https?:\/\//i.test(url) ? { url } : {}),
    ...(fields.length > 0 ? { fields } : {}),
  } as MessageBlock;
}

/** Where providers put the words of what happened: Linear, Jira, GitHub, Sentry, Slack, Cloudflare. */
const CARD_TEXT = [
  "data.title",
  "issue.fields.summary",
  "issue.title",
  "pull_request.title",
  "data.issue.title",
  "data.error.title",
  "data.event.title",
  "event.text",
  "text",
  "message",
];

/** And the link to it. */
const CARD_URL = [
  "url",
  "data.url",
  "pull_request.html_url",
  "issue.html_url",
  "data.issue.web_url",
  "data.error.web_url",
  "data.event.web_url",
];

/** A provider that sends no delivery id still gets replay protection, from what it sent. */
async function hashOf(body: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body));
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, 64);
}
