/**
 * Installing something from the Hub (task 4.12).
 *
 * The index itself is `@perch/hub` — data, no database. This is the half that changes a workspace,
 * and it does it by calling the services a person's own clicks call: a bot is created the way the
 * Forge creates one, a project the way the New project button makes one, a skill by updating the
 * bot it goes on. Nothing here has a second code path, which is the point of the Hub being a
 * front door rather than a feature.
 *
 * A connector is the exception and says so: connecting one is an OAuth round trip or a pasted
 * token, neither of which a server can do on somebody's behalf. Its install returns where to go
 * (ADR-0158) instead of pretending to have done something.
 */
import { type BotTemplate, templateById } from "@perch/bots/templates";
import type { Bot, Channel, ModelProfile } from "@perch/db";
import { botSpecSchema } from "@perch/db";
import { type HubItem, hubItem } from "@perch/hub";
import type { ActorContext } from "../auth/authorize.ts";
import { PerchError } from "../errors.ts";
import { botByHandle, findInstall } from "../repos/bots.ts";
import type { BotsService } from "./bots.ts";
import type { BrainsService } from "./brains.ts";
import { channelFor } from "./channels.ts";
import { createProject, type ProjectDeps } from "./projects.ts";

export type HubDeps = ProjectDeps & {
  bots: BotsService;
  brains: Pick<BrainsService, "profiles" | "credentialFor" | "namedBy">;
};

export function hubDepsFrom(
  projects: ProjectDeps,
  rest: Pick<HubDeps, "bots" | "brains">,
): HubDeps {
  return { ...projects, bots: rest.bots, brains: rest.brains };
}

export type HubInstallInput = {
  workspaceId: string;
  userId: string;
  /**
   * Whether the caller answers for the workspace's bots (`bots.admin`). A skill changes a bot, and
   * changing somebody else's bot is that person's or an admin's — the same rule as the Forge.
   */
  botsAdmin: boolean;
  kind: string;
  id: string;
  /** For a skill: the handle of the bot it goes on. */
  bot?: string | undefined;
  /** For a bot: a channel to put it in as well, so one press is enough to talk to it. */
  channel?: string | undefined;
  /** For a template: what the project is called; the stack's own name otherwise. */
  name?: string | undefined;
  by: ActorContext;
};

export type HubInstallResult = {
  item: HubItem;
  /** False when there was nothing to do, which is not a failure: the thing is already here. */
  installed: boolean;
  /** What happened, in one line, for the card that appears afterwards. */
  detail: string;
  /** Where to go next: the bot, the project, or the Connections card. */
  href?: string;
  /** What was made, when something was. */
  botId?: string;
  projectId?: string;
};

/** Installs one Hub item into a workspace, or says why it could not. */
export async function installFromHub(
  deps: HubDeps,
  input: HubInstallInput,
  workspaceSlug: string,
): Promise<HubInstallResult> {
  const item = hubItem(input.kind, input.id);
  if (!item) throw PerchError.notFound("hub item");
  switch (item.kind) {
    case "connector":
      return {
        item,
        installed: false,
        detail: `Connect ${item.name} from Settings: sign in, or paste a token.`,
        href: `/${workspaceSlug}/settings?connect=${item.id}`,
      };
    case "bot":
      return await installBot(deps, input, item, workspaceSlug);
    case "skill":
      return await installSkill(deps, input, item, workspaceSlug);
    case "template":
      return await installTemplate(deps, input, item, workspaceSlug);
  }
}

async function installBot(
  deps: HubDeps,
  input: HubInstallInput,
  item: HubItem,
  workspaceSlug: string,
): Promise<HubInstallResult> {
  const template = templateById(item.id);
  if (!template) throw PerchError.notFound("hub item");
  // Everything that can refuse comes before anything is made.
  const channel = await channelToPutIn(deps, input);
  const existing = await botByHandle(deps.db, input.workspaceId, template.handle);
  if (existing) {
    const joined = channel ? await join(deps, input, existing, channel, template) : false;
    const here = `@${template.handle} is already in this workspace`;
    return {
      item,
      installed: joined,
      detail: channel
        ? `${here}, and ${joined ? "now" : "already"} in ${called(channel)}.`
        : `${here}.`,
      href: channel ? `/${workspaceSlug}/home/${channel.id}` : `/${workspaceSlug}/bots`,
      botId: existing.id,
    };
  }
  const brain = await brainFor(deps, input, template);
  const bot = await deps.bots.create({
    workspaceId: input.workspaceId,
    ownerId: input.userId,
    handle: template.handle,
    name: template.name,
    visibility: "workspace",
    spec: botSpecSchema.parse({
      persona: template.persona,
      ...(brain.named ? { brain: { profile: brain.named.name } } : {}),
      tools: template.tools,
      triggers: template.triggers,
      ...(template.skills ? { skills: template.skills } : {}),
    }),
    ...(template.budget.dailyUsd ? { budget: { dailyUsd: template.budget.dailyUsd } } : {}),
    by: input.by,
  });
  if (channel) {
    try {
      await deps.bots.install(bot, channel, input.by);
    } catch (error) {
      await deps.bots.remove(bot, input.by);
      throw error;
    }
  }
  return {
    item,
    installed: true,
    detail: `${
      channel
        ? `@${template.handle} is in ${called(channel)}. Say its name and it answers.`
        : `@${template.handle} is here. Put it in a channel and say its name.`
    } ${brain.detail}`,
    href: channel ? `/${workspaceSlug}/home/${channel.id}` : `/${workspaceSlug}/bots`,
    botId: bot.id,
  };
}

/**
 * The brain a template's bot starts on: one of this workspace's on the provider the template is
 * written for, which its installer may use. The bot is everybody's, so one on somebody's own key is
 * not chosen for them. Without one it is on the workspace's default, and the card says so, except
 * where the template's own words would then be untrue (ADR-0212).
 */
async function brainFor(
  deps: HubDeps,
  input: HubInstallInput,
  template: BotTemplate,
): Promise<{ named?: ModelProfile; detail: string }> {
  const { profiles, fallback } = await chatBrains(deps, input.workspaceId);
  const { provider } = template;
  const fitting = profiles.filter((one) => one.provider === provider);
  // The workspace's own choice first, when it is on that provider already.
  for (const one of fitting.sort((a, b) => Number(b === fallback) - Number(a === fallback))) {
    if (one.credentialId) {
      const key = await deps.brains.credentialFor(
        input.workspaceId,
        input.userId,
        one.credentialId,
      );
      if (!key || (key.scope === "user" && !template.onlyOnProvider)) continue;
    }
    return { named: one, detail: `It runs on ${one.name} (${one.provider}).` };
  }
  if (provider && template.onlyOnProvider) {
    throw PerchError.conflict(
      `${template.name} runs on ${provider} and nothing else, and this workspace has no brain on it that you can use: add one in Settings, under Brains, and install it again`,
      { reason: "no_brain", provider },
    );
  }
  return {
    detail: fallback
      ? `It runs on ${fallback.name} (${fallback.provider}), the brain bots here run on when they name none.`
      : "This workspace has no brain yet: it answers once an admin adds one in Settings, under Brains.",
  };
}

/** The brains a bot can talk on, and the one it is on when its spec names none. */
async function chatBrains(
  deps: HubDeps,
  workspaceId: string,
): Promise<{ profiles: ModelProfile[]; fallback: ModelProfile | undefined }> {
  const profiles = (await deps.brains.profiles(workspaceId)).filter(
    (one) => one.defaultFor !== "embedding",
  );
  return { profiles, fallback: profiles.find((one) => one.defaultFor === "chat") ?? profiles[0] };
}

function called(channel: Channel): string {
  return channel.name ? `#${channel.name}` : "that channel";
}

/**
 * The channel a bot install was asked to put it in, if it was asked for one. Putting a bot somewhere
 * is putting it in a channel you are in yourself, so a private channel the installer is not in is
 * not there — the same answer the Forge's install gives.
 */
async function channelToPutIn(deps: HubDeps, input: HubInstallInput): Promise<Channel | null> {
  if (!input.channel) return null;
  const channel = await channelFor(
    { db: { db: deps.db }, bus: deps.bus },
    input.workspaceId,
    input.channel,
    input.userId,
  );
  if (channel.archivedAt) throw PerchError.conflict("this channel is archived");
  return channel;
}

/** Puts a bot that is here in a channel as well; false when it is in it, with whatever was set there. */
async function join(
  deps: HubDeps,
  input: HubInstallInput,
  bot: Bot,
  channel: Channel,
  template: BotTemplate,
): Promise<boolean> {
  mayChange(input, bot);
  if (await findInstall(deps.db, bot.id, channel.id)) return false;
  // It may have been made elsewhere, or been given another brain since: the Hub promises it as new.
  if (template.onlyOnProvider) {
    const brain =
      (await deps.brains.namedBy(bot)) ?? (await chatBrains(deps, input.workspaceId)).fallback;
    if (brain && brain.provider !== template.provider) {
      throw PerchError.conflict(
        `@${bot.handle} is already in this workspace, on ${brain.name} (${brain.provider}), and ${template.name} runs on ${template.provider} and nothing else: give it a brain there, or delete it in Settings, under Bots, and install it again`,
        { reason: "other_brain", provider: template.provider },
      );
    }
  }
  await deps.bots.install(bot, channel, input.by);
  return true;
}

/** Whether the bot a Hub install would change is the caller's to change. */
function mayChange(input: HubInstallInput, bot: Bot): void {
  if (bot.ownerId === input.userId) return;
  // Somebody else's private bot is not there at all; a shared one is visible but not theirs.
  if (bot.visibility === "private") throw PerchError.notFound("bot");
  if (!input.botsAdmin) {
    throw PerchError.forbidden("changing a bot is its owner's, or an admin's", {
      action: "bots.admin",
    });
  }
}

async function installSkill(
  deps: HubDeps,
  input: HubInstallInput,
  item: HubItem,
  workspaceSlug: string,
): Promise<HubInstallResult> {
  const handle = (input.bot ?? "").replace(/^@/, "").trim();
  if (!handle) {
    throw PerchError.validation("a skill is installed onto a bot: name one", { field: "bot" });
  }
  const bot = await botByHandle(deps.db, input.workspaceId, handle);
  if (!bot) throw PerchError.notFound("bot");
  mayChange(input, bot);
  const source = item.parent ? templateById(item.parent) : undefined;
  const skill = source?.skills?.find((one) => one.name === item.id);
  if (!skill) throw PerchError.notFound("hub item");
  const skills = bot.spec.skills ?? [];
  if (skills.some((one) => one.name === skill.name)) {
    return {
      item,
      installed: false,
      detail: `@${handle} already knows ${skill.name}.`,
      href: `/${workspaceSlug}/bots`,
      botId: bot.id,
    };
  }
  // Everything the bot had, plus the one skill: a skill is an addition, never a replacement.
  const spec = botSpecSchema.parse({ ...bot.spec, skills: [...skills, skill] });
  await deps.bots.update(bot, { spec }, input.by);
  return {
    item,
    installed: true,
    detail: `@${handle} knows ${skill.name} now.`,
    href: `/${workspaceSlug}/bots`,
    botId: bot.id,
  };
}

async function installTemplate(
  deps: HubDeps,
  input: HubInstallInput,
  item: HubItem,
  workspaceSlug: string,
): Promise<HubInstallResult> {
  const { project } = await createProject(deps, {
    workspaceId: input.workspaceId,
    name: (input.name ?? "").trim() || item.name,
    source: { kind: "template", templateId: item.id },
    userId: input.userId,
    by: input.by,
  });
  return {
    item,
    installed: true,
    detail: `${project.name} is ready. Open it and press Start.`,
    href: `/${workspaceSlug}/code/${project.key}`,
    projectId: project.id,
  };
}
