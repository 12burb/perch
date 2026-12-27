/**
 * What a bot kept, and finding it again (spec §5.3 "remember/recall (pgvector)"). With a brain for
 * embedding a fact is found by what it means, and by its words as well: one from before there was such
 * a brain has no vector, and a name or a number means nothing to one. Without a brain it is the words.
 */
import type { Bot, BotMemory, Channel, Db, ModelProfile } from "@perch/db";
import { type CallUsage, EmbeddingError } from "@perch/gateway";
import type { Logger } from "pino";
import type { ActorContext } from "../auth/authorize.ts";
import { keepMemory, type MemoryQuery, nearestMemories, recallMemories } from "../repos/bots.ts";
import type { BrainsService } from "./brains.ts";
import type { ModelGatewayService } from "./model-gateway.ts";
import type { PolicyService } from "./policy.ts";

export type BotMemoryDeps = {
  db: Db;
  brains: Pick<BrainsService, "profiles" | "usable" | "embed">;
  policy: Pick<PolicyService, "evaluate">;
  usage?: Pick<ModelGatewayService, "record" | "cost"> | undefined;
  log: Logger;
};

/** Whose memory it is, and where the bot is asked: the room's rules hold for what is said in it. */
export type Remembering = { bot: Bot; channel: Channel; runId: string; by: ActorContext };

/** Which model made a vector. Only those of one model can be compared. */
const madeBy = (profile: ModelProfile) => `${profile.provider}/${profile.modelId}`;

export async function keepFact(
  deps: BotMemoryDeps,
  who: Remembering,
  fact: { scope: string; content: string; sourceMessageId?: string | undefined },
): Promise<void> {
  const vector = await vectorOf(deps, who, fact.content);
  await keepMemory(deps.db, {
    botId: who.bot.id,
    ...fact,
    ...(vector ? { embedding: vector.values, metadata: { embeddedBy: vector.model } } : {}),
  });
}

export async function findFacts(
  deps: BotMemoryDeps,
  who: Remembering,
  asked: Omit<MemoryQuery, "botId" | "channelId">,
): Promise<BotMemory[]> {
  const query = { ...asked, botId: who.bot.id, channelId: who.channel.id };
  const words = await recallMemories(deps.db, query);
  const vector = await vectorOf(deps, who, asked.query);
  if (!vector) return words;
  const meant = await nearestMemories(deps.db, { ...query, vector });
  // The nearest first, then the first by its words, and so on: neither kind crowds the other out.
  const found = new Map<string, BotMemory>();
  for (let at = 0; at < Math.max(meant.length, words.length); at += 1) {
    for (const row of [meant[at], words[at]]) if (row) found.set(row.id, row);
  }
  return [...found.values()].slice(0, asked.limit);
}

/** The brain it embeds with: the one its spec names, else the workspace's. */
async function embedderOf({ brains }: BotMemoryDeps, bot: Bot): Promise<ModelProfile | undefined> {
  const named = bot.spec.memory?.embedModel;
  const profiles = await brains.profiles(bot.workspaceId);
  return profiles.find((one) => (named ? one.name === named : one.defaultFor === "embedding"));
}

/**
 * One text as a vector, or null where there is none to be had: no brain for it, one that this room's
 * policy or its key keeps from the bot, or a provider that failed. The words are always there, so none
 * of it is an error; what was used is on the ledger with the run that used it.
 */
async function vectorOf(
  deps: BotMemoryDeps,
  { bot, channel, runId, by }: Remembering,
  text: string,
): Promise<{ values: number[]; model: string } | null> {
  const profile = await embedderOf(deps, bot);
  if (!profile) return null;
  const model = madeBy(profile);
  const allowed = await deps.policy.evaluate(
    { workspaceId: channel.workspaceId, subject: { type: "bot", id: bot.id } },
    {
      kind: "model",
      ref: model,
      profile: profile.name,
      ...(channel.name ? { channel: channel.name, channelId: channel.id } : {}),
    },
  );
  if (!allowed.allow || !(await deps.brains.usable(profile, bot.ownerId))) return null;
  const record = async (used: CallUsage) => {
    await deps.usage?.record({
      workspaceId: channel.workspaceId,
      actorType: "bot",
      actorId: bot.id,
      ownerId: bot.ownerId,
      botRunId: runId,
      provider: profile.provider,
      modelId: profile.modelId,
      inputTokens: used.input,
      outputTokens: used.output,
      estimated: used.estimated,
      costUsd: deps.usage.cost(profile, used),
      by,
    });
  };
  try {
    const { vectors, usage } = await deps.brains.embed(profile, bot.ownerId, [text]);
    await record(usage);
    const [values] = vectors;
    return values ? { values, model } : null;
  } catch (error) {
    if (error instanceof EmbeddingError && error.usage) await record(error.usage);
    deps.log.warn({ err: error, botId: bot.id }, "embedding what a bot keeps failed");
    return null;
  }
}
