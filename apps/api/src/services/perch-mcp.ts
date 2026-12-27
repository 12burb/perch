/**
 * Perch's own MCP server (spec §3.5, §7.5 "Perch's own MCP server at /mcp/perch"; task 3.12).
 *
 * Everywhere else in the gateway Perch is a proxy: `/mcp/{connectionId}` puts a provider's tools
 * in front of a caller with the provider's credential attached upstream. Here Perch is the
 * provider. An agent that lives outside — Hermes on somebody's laptop, a cron script, an IDE —
 * reads the chat, searches it, answers in it, and opens a coding session, all through MCP and an
 * api token.
 *
 * What it may do is the token's scopes, and nothing about that is new: §7.1's api tokens already
 * carry `chat:read`, `chat:write`, `sessions:open`, `work:write` and `tools:call`, which is
 * one-to-one with the tools §7.5 names. A tool a token has no scope for is not refused at the end
 * of an argument round-trip — it is not in `tools/list` at all, so an agent never plans around a
 * door it cannot open. Each tool then goes through the same service the REST handler for it goes
 * through, so a stranger's channel is as invisible here as it is there.
 */

import type { Bus } from "@perch/bus";
import {
  type ApiTokenScopes,
  type Channel,
  type DbHandle,
  WORK_ITEM_STATES,
  WORK_ITEM_TYPES,
  type WorkItem,
} from "@perch/db";
import type { Logger } from "pino";
import { z } from "zod";
import type { ActorContext } from "../auth/authorize.ts";
import { zeroByteError, zeroByteIn } from "../boundary.ts";
import { PerchError } from "../errors.ts";
import { getChannel, listChannelsFor } from "../repos/channels.ts";
import { findProject } from "../repos/projects.ts";
import { listWorkspacesForUser } from "../repos/workspaces.ts";
import type { ConnectionsService } from "./connections.ts";
import {
  engineId,
  firstPrompt,
  messageText,
  pullRequestUrl,
  searchQuery,
  workDescription,
  workPriority,
  workTitle,
} from "./limits.ts";
import { answerOutcome, type McpGateway } from "./mcp.ts";
import { post, textBlocks } from "./messages.ts";
import { openSession } from "./open-session.ts";
import type { RepoIndexService } from "./repo-index.ts";
import { search } from "./search.ts";
import type { SessionService } from "./sessions.ts";
import { viewWorkItem, type WorkService } from "./work.ts";

/** An MCP tool as the SDK wants it handed over. */
export type PerchTool = {
  name: string;
  description: string;
  inputSchema: { type: "object"; [key: string]: unknown };
  /** The api-token scope that buys it (spec §7.1). */
  scope: (typeof SCOPES)[number];
};

const SCOPES = [
  "read",
  "write",
  "admin",
  "sessions:open",
  "chat:write",
  "chat:read",
  "work:write",
  "tools:call",
] as const;

/** Who is calling: the person whose api token it is, and what that token may do. */
export type PerchCaller = {
  userId: string;
  /** The workspace the token was made for, when it was made for one. */
  workspaceId: string | null;
  scopes: ApiTokenScopes;
};

/** An id, and where one comes from, for whoever passed the name of the thing instead. */
const id = (from: string) =>
  z.uuid({
    error: (issue) => (issue.input === undefined ? "is missing" : `is not an id. ${from}`),
  });
const CHANNEL_ID = "channels.list has the ids of the channels you can see.";
const WORKSPACE_ID = "channels.list has a workspace_id with every channel.";
const PROJECT_ID = "It is in the project's address in Perch: /w/<workspace>/code/<project>.";
const CONNECTION_ID = "GET /api/workspaces/<workspace>/connections lists them with their ids.";

/**
 * What each tool takes, which is what an agent is shown and what it is held to. The limits are the
 * REST API's own (`limits.ts`). An argument that is not here, or not what it should be, is refused by
 * name: dropping it would report as done something nobody did.
 */
const ARGS = {
  "channels.list": z.strictObject({
    workspace: id(WORKSPACE_ID).optional().describe("Only this workspace's channels, by id."),
  }),
  "messages.search": z.strictObject({
    query: searchQuery.describe("What to look for."),
    workspace: id(WORKSPACE_ID)
      .optional()
      .describe("Which workspace to search, by id. Needed if you are in more than one."),
    channel: id(CHANNEL_ID).optional().describe("Only this channel, by id."),
    limit: z.number().int().min(1).max(50).optional().describe("At most this many, 20 by default."),
  }),
  "messages.post": z.strictObject({
    channel: id(CHANNEL_ID).describe("The channel id, from channels.list."),
    text: messageText.trim().min(1).describe("What to say."),
    thread: id("A message's id is in what messages.search and messages.post answer.")
      .optional()
      .describe("A message id to reply under, to keep it in that thread."),
  }),
  "sessions.open": z.strictObject({
    project: id(PROJECT_ID).describe("The project id."),
    prompt: firstPrompt.optional().describe("The first turn. Without one the session opens idle."),
    engine: engineId.optional().describe("Which engine to run, if not the project's default."),
  }),
  "work.create": z.strictObject({
    project: id(PROJECT_ID).describe("The project id."),
    title: workTitle.describe("One line: what needs doing."),
    description: workDescription.optional().describe("The detail, if there is any."),
    type: z.enum(WORK_ITEM_TYPES).optional().describe("What kind of work it is, task by default."),
    state: z.enum(WORK_ITEM_STATES).optional().describe("Where it starts, backlog by default."),
    priority: workPriority.optional().describe("0 none, 1 urgent … 4 low."),
  }),
  "work.update": z.strictObject({
    item: z.string().trim().min(1).max(100).describe("The work item id, or KEY-123."),
    state: z.enum(WORK_ITEM_STATES).optional().describe("Where to move it on the board."),
    title: workTitle.optional().describe("A new title."),
    description: workDescription.optional().describe("A new description."),
    priority: workPriority.optional().describe("0 none, 1 urgent … 4 low."),
    pr_url: pullRequestUrl
      .nullable()
      .optional()
      .describe("The pull request that did it; null takes the link away."),
  }),
  "connections.call": z.strictObject({
    connection: id(CONNECTION_ID).describe("The connection id."),
    tool: z.string().min(1).max(200).describe("The tool's name on that connection."),
    args: z.record(z.string(), z.unknown()).optional().describe("The tool's own arguments."),
  }),
};

type ToolName = keyof typeof ARGS;
type ArgsOf<T extends ToolName> = z.output<(typeof ARGS)[T]>;

function tool(name: ToolName, scope: PerchTool["scope"], description: string): PerchTool {
  const { $schema: _dialect, ...schema } = z.toJSONSchema(ARGS[name], { io: "input" });
  return { name, scope, description, inputSchema: { ...schema, type: "object" } };
}

/** The seven tools §7.5 names. */
export const PERCH_TOOLS: PerchTool[] = [
  tool(
    "channels.list",
    "chat:read",
    "The channels you can see, across every workspace you are in. Start here: the ids the other tools take come from this.",
  ),
  tool(
    "messages.search",
    "chat:read",
    "Search the chat you can see. Returns the message, who wrote it, and where.",
  ),
  tool(
    "messages.post",
    "chat:write",
    "Say something in a channel, as the person whose token this is.",
  ),
  tool(
    "sessions.open",
    "sessions:open",
    "Open a coding session on a project: a real agent in a real checkout. Returns the session's id, its status and where a person can watch it.",
  ),
  tool(
    "work.create",
    "work:write",
    "Add a work item to a project's board: what needs doing, and where on the board it starts.",
  ),
  tool(
    "work.update",
    "work:write",
    "Change a work item: move it on the board, retitle it, or put a pull request on it.",
  ),
  tool(
    "connections.call",
    "tools:call",
    "Call a tool on one of this workspace's connections. Perch attaches the credential; you never see it.",
  ),
];

/** A tool's arguments, or a refusal that says which of them is wrong and what would be right. */
function understood<T extends ToolName>(name: T, args: Record<string, unknown>): ArgsOf<T> {
  const read = ARGS[name].safeParse(args);
  if (read.success) {
    // The same as a REST route answers (boundary.ts), but for what is looked for and what is said.
    const { query: _lookedFor, text: _said, ...kept } = read.data as Record<string, unknown>;
    const field = zeroByteIn(kept);
    if (field !== null) throw zeroByteError(field);
    return read.data as ArgsOf<T>;
  }
  const wrong = read.error.issues.map((issue) => {
    if (issue.code === "unrecognized_keys") {
      return `it does not take ${issue.keys.join(", ")}, only ${Object.keys(ARGS[name].shape).join(", ")}`;
    }
    const field = issue.path.join(".");
    return `${field}: ${field in args ? issue.message : "is missing"}`;
  });
  throw PerchError.validation(`${name} was not called: ${wrong.join("; ")}`, { tool: name });
}

export type PerchMcpDeps = {
  db: DbHandle;
  log: Logger;
  sessions: SessionService;
  repoIndex: RepoIndexService;
  connections: ConnectionsService;
  mcp: McpGateway;
  work: WorkService;
  bus: Bus;
  env: { publicUrl: string };
};

/** A tool's answer: MCP carries text, and everything here carries JSON in it. */
type Answer = { content: { type: "text"; text: string }[]; isError?: boolean };

function json(value: unknown): Answer {
  return { content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] };
}

/** Another server's answer. Its no is a no here as well, where an agent looks for one. */
function passedOn(result: unknown): Answer {
  return { ...json(result), ...(answerOutcome(result) === "refused" ? { isError: true } : {}) };
}

export class PerchMcpService {
  constructor(private readonly deps: PerchMcpDeps) {}

  /** The tools this caller may use. Anything else is not theirs to know about. */
  tools(caller: PerchCaller): PerchTool[] {
    return PERCH_TOOLS.filter((tool) => allowed(caller, tool.scope));
  }

  async call(
    caller: PerchCaller,
    name: string,
    args: Record<string, unknown>,
    by: ActorContext,
  ): Promise<Answer> {
    const tool = PERCH_TOOLS.find((one) => one.name === name);
    if (!tool) throw PerchError.validation(`there is no tool called ${name}`);
    if (!allowed(caller, tool.scope)) {
      throw PerchError.forbidden(`${name} needs the ${tool.scope} scope, and this token has none`, {
        tool: name,
        scope: tool.scope,
      });
    }
    switch (name) {
      case "channels.list":
        return json(await this.channels(caller, understood(name, args).workspace));
      case "messages.search":
        return json(await this.search(caller, understood(name, args)));
      case "messages.post":
        return json(await this.post(caller, understood(name, args), by));
      case "sessions.open":
        return json(await this.openSession(caller, understood(name, args), by));
      case "work.create":
        return json(await this.createWork(caller, understood(name, args), by));
      case "work.update":
        return json(await this.updateWork(caller, understood(name, args), by));
      case "connections.call":
        return passedOn(await this.callConnection(caller, understood(name, args), by));
      default:
        throw PerchError.validation(`there is no tool called ${name}`);
    }
  }

  /**
   * Every workspace this token may act in. A token made for one workspace is that one; a token
   * made for none is every workspace the person is a member of, which is what makes
   * `channels.list` a sensible first call for an agent that was told nothing.
   */
  private async workspaces(caller: PerchCaller): Promise<string[]> {
    if (caller.workspaceId) return [caller.workspaceId];
    const mine = await listWorkspacesForUser(this.deps.db.db, caller.userId);
    return mine.map((one) => one.workspace.id);
  }

  /** The one workspace a call is about, when a call has to be about one. */
  private async oneWorkspace(caller: PerchCaller, asked: string | undefined): Promise<string> {
    const mine = await this.workspaces(caller);
    if (asked) {
      if (!mine.includes(asked)) throw PerchError.notFound("workspace");
      return asked;
    }
    const only = mine[0];
    if (mine.length !== 1 || !only) {
      throw PerchError.validation("say which workspace: this token can act in more than one", {
        workspaces: mine,
      });
    }
    return only;
  }

  private async channels(caller: PerchCaller, workspace: string | undefined) {
    const ids = workspace
      ? [await this.oneWorkspace(caller, workspace)]
      : await this.workspaces(caller);
    const rows = [];
    for (const id of ids) {
      for (const channel of await listChannelsFor(this.deps.db.db, id, caller.userId)) {
        rows.push({
          id: channel.id,
          workspace_id: id,
          name: channel.name,
          type: channel.type,
          topic: channel.topic,
          unread: channel.unread,
        });
      }
    }
    return { channels: rows };
  }

  private async search(caller: PerchCaller, args: ArgsOf<"messages.search">) {
    const workspaceId = await this.oneWorkspace(caller, args.workspace);
    const results = await search(
      { db: this.deps.db, bus: this.deps.bus },
      {
        workspaceId,
        userId: caller.userId,
        q: args.query,
        type: "messages",
        limit: args.limit ?? 20,
        ...(args.channel ? { channelId: args.channel } : {}),
      },
    );
    return {
      messages: results.messages.map((hit) => ({
        id: hit.message.id,
        channel_id: hit.channelId,
        channel_name: hit.channelName,
        author_name: hit.authorName,
        text: plain(hit.message.blocks),
        created_at: hit.message.createdAt.toISOString(),
        url: this.link(workspaceId, hit.channelId, hit.message.id),
      })),
    };
  }

  private async post(caller: PerchCaller, args: ArgsOf<"messages.post">, by: ActorContext) {
    const channel = await this.channel(caller, args.channel);
    const message = await post(
      { db: this.deps.db, bus: this.deps.bus },
      {
        channel,
        userId: caller.userId,
        blocks: textBlocks(args.text),
        by,
        ...(args.thread ? { threadRootId: args.thread } : {}),
      },
    );
    return {
      message_id: message.id,
      channel_id: message.channelId,
      thread_id: message.threadRootId,
      url: this.link(channel.workspaceId, channel.id, message.id),
    };
  }

  private async openSession(caller: PerchCaller, args: ArgsOf<"sessions.open">, by: ActorContext) {
    const project = await this.project(caller, args.project);
    const { sessions, repoIndex, log } = this.deps;
    const session = await openSession(
      { db: this.deps.db.db, sessions, repoIndex, log },
      { project, userId: caller.userId, by, ...(args.engine ? { engine: args.engine } : {}) },
      args.prompt,
    );
    return {
      session_id: session.id,
      project_id: project.id,
      engine: session.engine,
      status: session.status,
      ...(session.statusMessage ? { status_message: session.statusMessage } : {}),
      url: `${this.deps.env.publicUrl}/w/${project.workspaceId}/code/${project.id}?session=${session.id}`,
    };
  }

  private async createWork(caller: PerchCaller, args: ArgsOf<"work.create">, by: ActorContext) {
    const { project: projectId, ...given } = args;
    const project = await this.project(caller, projectId);
    const item = await this.deps.work.create({
      project,
      userId: caller.userId,
      // An agent asking for work to exist is `bot` however it got here: it is not a person typing.
      source: "bot",
      by,
      ...given,
    });
    return viewWorkItem(item, project.key);
  }

  private async updateWork(caller: PerchCaller, args: ArgsOf<"work.update">, by: ActorContext) {
    const { item: ref, pr_url: prUrl, ...given } = args;
    const item = await this.workItem(caller, ref);
    const project = await this.deps.work.projectOf(item);
    const updated = await this.deps.work.update(
      item,
      { ...given, ...(prUrl !== undefined ? { prUrl } : {}) },
      by,
    );
    return viewWorkItem(updated, project.key);
  }

  /** By its id, or by the `KEY-123` a person would have said (spec §7.8). */
  private async workItem(caller: PerchCaller, ref: string): Promise<WorkItem> {
    const workspaces = await this.workspaces(caller);
    const direct = z.uuid().safeParse(ref).success ? await this.deps.work.item(ref) : null;
    if (direct && workspaces.includes(direct.workspaceId)) return direct;
    const named = /^([A-Za-z][\w-]*)-(\d+)$/.exec(ref);
    if (named?.[1] && named[2]) {
      const found = await this.deps.work.byIdentifier(workspaces, named[1], Number(named[2]));
      if (found.length > 1) {
        const each = found.map((one) => `${one.id} (${one.title})`).join(", ");
        throw PerchError.validation(
          `${ref} is an item in more than one of your workspaces: say which by its id, ${each}`,
          { items: found.map((one) => ({ id: one.id, workspace_id: one.workspaceId })) },
        );
      }
      if (found[0]) return found[0];
    }
    throw PerchError.notFound("work item");
  }

  private async callConnection(
    caller: PerchCaller,
    args: ArgsOf<"connections.call">,
    by: ActorContext,
  ) {
    const workspaces = await this.workspaces(caller);
    for (const workspaceId of workspaces) {
      const connection = await this.deps.connections.connectionFor(
        workspaceId,
        caller.userId,
        args.connection,
      );
      if (!connection) continue;
      // The gateway's own path, audit included: the credential is attached there and never
      // travels back to the caller (AGENTS.md §1.6). The allow-list is not narrowed, because
      // `connectionFor` already answered the only question there is here — a personal connection
      // is its owner's and a workspace one is the workspace's. The per-subject grants of §3.5 are
      // for bots and sessions, which act on somebody's behalf; this token is the person.
      return this.deps.mcp.call({
        connection,
        allowList: null,
        tool: args.tool,
        args: args.args ?? {},
        by,
        callerId: caller.userId,
      });
    }
    throw PerchError.notFound("connection");
  }

  /** A channel this caller can actually see, or the same answer a stranger gets. */
  private async channel(caller: PerchCaller, id: string): Promise<Channel> {
    const channel = await getChannel(this.deps.db.db, id);
    if (!channel) throw PerchError.notFound("channel");
    const workspaces = await this.workspaces(caller);
    if (!workspaces.includes(channel.workspaceId)) throw PerchError.notFound("channel");
    const visible = await listChannelsFor(this.deps.db.db, channel.workspaceId, caller.userId);
    if (!visible.some((one) => one.id === channel.id)) throw PerchError.notFound("channel");
    return channel;
  }

  private async project(caller: PerchCaller, id: string) {
    for (const workspaceId of await this.workspaces(caller)) {
      const project = await findProject(this.deps.db.db, workspaceId, id);
      if (project) return project;
    }
    throw PerchError.notFound("project");
  }

  /** Where a person would go to look at this, which is half of what an agent is for. */
  private link(workspaceId: string, channelId: string, messageId: string): string {
    return `${this.deps.env.publicUrl}/w/${workspaceId}/chat/${channelId}?m=${messageId}`;
  }
}

/** `admin` and `write` carry the narrower write scopes; `read` carries the read ones (spec §7.1). */
export function allowed(caller: Pick<PerchCaller, "scopes">, scope: PerchTool["scope"]): boolean {
  const held = new Set<string>(caller.scopes);
  if (held.has(scope)) return true;
  if (held.has("admin")) return true;
  if (scope === "chat:read") return held.has("read") || held.has("write");
  return held.has("write") && scope !== "admin";
}

/** A message's blocks as the one line an agent can read. */
function plain(blocks: unknown): string {
  if (!Array.isArray(blocks)) return "";
  return blocks
    .map((block) =>
      typeof (block as { text?: unknown }).text === "string"
        ? (block as { text: string }).text
        : "",
    )
    .filter(Boolean)
    .join("\n");
}
