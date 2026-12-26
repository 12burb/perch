import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { BOT_SCOPES, type BotScope } from "@perch/db";
import {
  BOT_EVENT_SCOPES,
  BOT_EVENTS,
  type BotEvent,
  botActorSchema,
  createBotEvents,
  deliversTo,
  interactionReceivedSchema,
} from "../src/index.ts";

/**
 * Task 2.5: the Bot API event seam (spec §7.3). These are not bus events — the bus catalog is
 * §7.7's list and `packages/events` guards it — so this is where the outward-facing shape and the
 * dispatcher that hands it over are checked.
 */

const payload = {
  workspace_id: "8f2c0a3e-0000-4000-8000-000000000001",
  channel_id: "8f2c0a3e-0000-4000-8000-000000000002",
  message_id: "8f2c0a3e-0000-4000-8000-000000000003",
  block_id: "deploy-1",
  action: "deploy",
  block_type: "approve_deny" as const,
  values: { decision: "approved" },
  user: { type: "user" as const, id: "8f2c0a3e-0000-4000-8000-000000000004", name: "Wren" },
  at: "2026-09-15T10:31:00.000Z",
};

const event: BotEvent<"interaction.received"> = {
  type: "interaction.received",
  botId: null,
  workspaceId: payload.workspace_id,
  payload,
  ts: payload.at,
};

describe("bot events (task 2.5)", () => {
  test("the catalog is spec §7.3's, and nothing else", () => {
    expect([...BOT_EVENTS]).toEqual([
      "message.created",
      "app_mention",
      "reaction.added",
      "channel.joined",
      "interaction.received",
      "session.completed",
      "work_item.updated",
    ]);
  });

  test("interaction.received carries the block, its values, and who acted", () => {
    expect(interactionReceivedSchema.parse(payload)).toEqual(payload);
    // Nothing else rides along: a bot is told what happened, never how to reach anything.
    expect(interactionReceivedSchema.safeParse({ ...payload, token: "secret" }).success).toBe(
      false,
    );
    expect(
      interactionReceivedSchema.safeParse({ ...payload, block_type: "progress" }).success,
    ).toBe(false);
    expect(interactionReceivedSchema.safeParse({ ...payload, block_id: "" }).success).toBe(false);
  });

  test("every subscriber is handed the event, and one that throws never fails the caller", async () => {
    const errors: unknown[] = [];
    const events = createBotEvents({ onError: (error) => errors.push(error) });
    const got: BotEvent[] = [];
    events.subscribe(() => {
      throw new Error("the webhook is down");
    });
    const stop = events.subscribe((one) => {
      got.push(one);
    });

    await events.emit(event);
    expect(got).toHaveLength(1);
    expect(got[0]?.payload).toEqual(payload);
    expect(errors).toHaveLength(1);

    // Gone once it unsubscribes, and an event with nobody listening is not an error.
    stop();
    await events.emit(event);
    expect(got).toHaveLength(1);
    await createBotEvents().emit(event);
  });
});

describe("the documented event list (code review, ADR-0176)", () => {
  test("the SDK's README and docs/bot-api.md name every event a bot can be told about", () => {
    const root = join(import.meta.dir, "..", "..", "..");
    const readme = readFileSync(join(root, "packages", "bot-sdk", "README.md"), "utf8");
    const row = readme.split("\n").find((line) => line.startsWith("| `bot.on(event, handler)`"));
    const listed = [...(row ?? "").matchAll(/`([a-z_.]+)`/g)].map((match) => match[1]);
    expect(listed.sort()).toEqual([...BOT_EVENTS].sort());

    // With the scope that hears each one, so a token can be minted from the table (ADR-0198).
    const docs = readFileSync(join(root, "docs", "bot-api.md"), "utf8");
    for (const event of BOT_EVENTS) {
      expect(docs).toContain(`| \`${event}\` | \`${BOT_EVENT_SCOPES[event]}\` |`);
    }
  });

  test("an event reaches only bots of its own workspace, and an unaddressed one only as news", () => {
    const now = new Date().toISOString();
    const scopes = BOT_SCOPES;
    const inA = { id: "bot-a", workspaceId: "ws-a", scopes };
    const inB = { id: "bot-b", workspaceId: "ws-b", scopes };
    const news = {
      type: "session.completed" as const,
      botId: null,
      workspaceId: "ws-a",
      ts: now,
      payload: {
        workspace_id: "ws-a",
        session_id: "s",
        project_id: "p",
        status: "ended",
        message: null,
        ts: now,
      },
    };
    expect(deliversTo(news, inA)).toBe(true);
    expect(deliversTo(news, inB)).toBe(false);
    const addressed = { ...news, botId: "bot-a" };
    expect(deliversTo(addressed, inA)).toBe(true);
    expect(deliversTo(addressed, { ...inA, id: "bot-c" })).toBe(false);
    // A button pressed on a person's block is nobody's to hear.
    const press = {
      type: "interaction.received" as const,
      botId: null,
      workspaceId: "ws-a",
      ts: now,
      payload: {} as never,
    };
    expect(deliversTo(press, inA)).toBe(false);
  });

  test("an event goes only to a token minted with the scope it takes (ADR-0198)", () => {
    for (const type of BOT_EVENTS) {
      const one = { ...event, type, botId: "bot-a", workspaceId: "ws-a" } as BotEvent;
      const needs = BOT_EVENT_SCOPES[type];
      const hears = (scopes: BotScope[]) =>
        deliversTo(one, { id: "bot-a", workspaceId: "ws-a", scopes });
      expect(hears([needs])).toBe(true);
      expect(hears([])).toBe(false);
      expect(hears(BOT_SCOPES.filter((scope) => scope !== needs))).toBe(false);
    }
  });

  test("Perch is an actor of its own, with nobody's id on it (ADR-0198)", () => {
    const id = payload.user.id;
    expect(botActorSchema.safeParse({ type: "system", name: "Perch" }).success).toBe(true);
    expect(botActorSchema.safeParse({ type: "system", name: "Perch", id }).success).toBe(false);
    expect(botActorSchema.safeParse({ type: "user", name: "Wren" }).success).toBe(false);
    expect(botActorSchema.safeParse({ type: "bot", id, handle: "wren" }).success).toBe(true);
  });
});
