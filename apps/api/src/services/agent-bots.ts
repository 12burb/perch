/**
 * Agent bots (spec §5.3 "Agent bots: `engine: opencode|acp` + `projects: [...]` — `@dawn add a
 * dark-mode toggle` opens a session on that project, posts a session_card in the thread, asks
 * permissions in-thread, and finishes with a diff_card, Open in IDE, and a PR link"; task 3.7).
 *
 * This is the seam between a chat and a coding session, and it goes one way in each direction. The
 * bots service asks it to open one; everything after that arrives on the bus — a permission the
 * engine wants, the turn finishing, the turn failing — and is posted back into the thread the
 * session was opened from. Nothing polls, and the session does not know it is being watched: it
 * carries a channel and a bot on its row, and this subscribes (spec §9.1).
 */

import type { BotEvents, InteractionReceived } from "@perch/bots";
import type { Bus, Unsubscribe } from "@perch/bus";
import type { Bot, Channel, CodingSession, Connection, Db, MessageBlock, Project } from "@perch/db";
import { gitBranchResultSchema, gitStatusResultSchema, type RunnerLink } from "@perch/events";
import type { Logger } from "pino";
import type { ActorContext } from "../auth/authorize.ts";
import { PerchError } from "../errors.ts";
import { getBot } from "../repos/bots.ts";
import { getChannel } from "../repos/channels.ts";
import { isUsable, listConnections } from "../repos/connections.ts";
import { insertMessage, openCards } from "../repos/messages.ts";
import { listProjects } from "../repos/projects.ts";
import { botSessionsOf, getSession, sessionsInWorktree } from "../repos/sessions.ts";
import { findUserById } from "../repos/users.ts";
import { findWorkspaceById } from "../repos/workspaces.ts";
import type { RunnerRegistry } from "../runners/registry.ts";
import type { ConnectionsService } from "./connections.ts";
import { noteMentions } from "./messages.ts";
import { askedDetail, settleCard } from "./permission-cards.ts";
import type { PolicyService } from "./policy.ts";
import type { PreflightService } from "./preflight.ts";
import { getProject, projectRunnerLink } from "./projects.ts";
import { runnerCall } from "./runners.ts";
import { runsAs } from "./session-owner.ts";
import type { SessionService } from "./sessions.ts";
import { branchName, ship } from "./ship.ts";

/** What the permission card in a thread asks, so the answer finds its way back to the engine. */
export const SESSION_PERMISSION_ACTION = "session.permission";

const NOTHING_CHANGED = "Done. Nothing changed on disk.";
const STOPPED = "Stopped before it was done.";
const NOT_SHIPPED = "Done, but not shipped.";
const LEFT_BEHIND =
  "this session worked in the project's own directory, where others work too, so committing is left to you: the Git panel does it. A new ask gets a branch and a directory of its own, once the project has a first commit";

export type AgentBotsDeps = {
  db: Db;
  bus: Bus;
  botEvents: BotEvents;
  sessions: Pick<
    SessionService,
    | "create"
    | "sendTurn"
    | "respondPermission"
    | "get"
    | "waitsFor"
    | "wasEnded"
    | "dropWorktree"
    | "cancel"
  >;
  connections: ConnectionsService;
  policy: PolicyService;
  preflight: PreflightService;
  log: Logger;
  /** The runner a project is on, and the reader the secret scan uses (task 2.12). */
  runners: { db: Db; registry: RunnerRegistry };
};

/** A session opened from a chat, with everything the thread needs to hear about it again. */
type InThread = { session: CodingSession; bot: Bot; channel: Channel };

export class AgentBotsService {
  /** What is being done with a session's directory, or its cards, so that two things never are at once. */
  private readonly busy = new Map<string, Promise<void>>();

  constructor(private readonly deps: AgentBotsDeps) {}

  /**
   * The project a mention meant: one it names, else the bot's first. A bot with no projects has
   * nothing to work on, which is a thing to say rather than a thing to guess.
   */
  private async projectFor(
    workspaceId: string,
    wanted: readonly string[],
    said: string,
  ): Promise<Project> {
    const all = await listProjects(this.deps.db, workspaceId);
    // In the bot's order, not the list's: the first is its default.
    const mine = wanted.flatMap((one) => all.filter((row) => isCalled(row, one)));
    // "on perch-web" or just the name anywhere in the ask: the one somebody named wins, and of two
    // the longer, which is the more exact.
    const named = mine
      .filter((row) => names(said, row.name))
      .sort((a, b) => b.name.length - a.name.length);
    const chosen = named[0] ?? mine[0];
    if (!chosen) {
      throw PerchError.validation(
        "this bot has no project to work on; its owner can name one in its spec (projects)",
      );
    }
    return chosen;
  }

  /** Opens the session the mention asked for, in the thread it was asked in. */
  async open(input: {
    bot: Bot;
    channel: Channel;
    threadRootId: string | null;
    projects: readonly string[];
    engine: string;
    prompt: string;
    title?: string;
    modelProfileId?: string;
  }): Promise<{ sessionId: string; project: string; status: string; url: string }> {
    const project = await this.projectFor(input.channel.workspaceId, input.projects, input.prompt);
    // A bot has no runner of its own: the session is its owner's, and the actor says which bot
    // asked for it, so the audit log records both (the same rule as the Bot API's sessions.open).
    // On a hosted runner it still runs as the bot and never as its owner (ADR-0196).
    const by: ActorContext = { actor: { type: "bot", id: input.bot.id }, meta: {} };
    const title = (input.title ?? input.prompt).slice(0, 120) || `${input.bot.name} at work`;
    // A directory and a branch of its own, from the default branch (spec §5.7; ADR-0203): what it
    // ships is what it did there, and never what somebody has lying in the project's directory. The
    // end of the name is what keeps two asks in the same words apart.
    const own = crypto.randomUUID().slice(0, 8);
    const wanted = {
      project,
      userId: input.bot.ownerId,
      ...(input.engine ? { engine: input.engine } : {}),
      ...(input.modelProfileId ? { modelProfileId: input.modelProfileId } : {}),
      title,
      channelId: input.channel.id,
      threadRootId: input.threadRootId,
      botId: input.bot.id,
      by,
    };
    let session: CodingSession;
    try {
      const worktree = `${branchName(input.bot.handle, title)}-${own}`;
      session = await this.deps.sessions.create({ ...wanted, worktree });
    } catch (error) {
      // A project without a commit has no branch to start one from. Its first files are worth
      // asking for all the same; they are left where they are written, and nothing ships them.
      if (error instanceof PerchError && error.code === "policy_violation") throw error;
      if (!(await this.isUnborn(project, input.bot.ownerId))) throw error;
      session = await this.deps.sessions.create(wanted);
    }
    // The turn runs in the background; what a person sees now is the card.
    void this.deps.sessions
      .sendTurn(session, input.bot.ownerId, { text: input.prompt || "have a look" }, { by })
      .catch((error: unknown) => {
        this.deps.log.warn(
          { err: error, sessionId: session.id },
          "an agent bot's first turn did not start",
        );
      });
    return {
      sessionId: session.id,
      project: project.name,
      status: session.status,
      url: await this.sessionUrl(project, session.id),
    };
  }

  /** Whether a project's repository has no branch at all, which is one without a commit. */
  private async isUnborn(project: Project, userId: string): Promise<boolean> {
    try {
      const link = await projectRunnerLink(this.deps.runners, project, userId);
      const raw = await runnerCall(link, "git.branch", {
        workspace_id: project.workspaceId,
        user_id: userId,
        project: project.id,
      });
      return gitBranchResultSchema.parse(raw).branches.length === 0;
    } catch {
      return false;
    }
  }

  /**
   * Somebody stopped the bots in a thread, or the one that was just opening this session: its round
   * is stopped as the Stop button in the session does it.
   */
  async stop(which: { threadRootId: string } | { sessionId: string }): Promise<void> {
    const sessions =
      "sessionId" in which
        ? [await getSession(this.deps.db, which.sessionId)]
        : await botSessionsOf(this.deps.db, which.threadRootId);
    await Promise.all(
      sessions.map(async (session) => {
        if (session) await this.deps.sessions.cancel(session);
      }),
    );
  }

  /** The sessions of a bot that was just deleted, which ended with it. */
  async ended(sessions: readonly CodingSession[], why: string, by: ActorContext): Promise<void> {
    for (const session of sessions) {
      await this.deps.sessions.wasEnded(session, why, by).catch((error: unknown) => {
        // Its row is ended already; the next one still has a round to stop.
        this.deps.log.warn({ err: error, sessionId: session.id }, "letting go of a session failed");
      });
      this.next(session.id, "giving back a directory", () => this.giveBack(session));
    }
  }

  /**
   * Gives an ended session's directory back once its work is on its branch, which stays. One with
   * something uncommitted in it, because the commit was refused, is the only place that work is, and
   * is left.
   */
  private async giveBack(session: CodingSession): Promise<void> {
    if (!session.worktree || !session.channelId) return;
    const { workspaceId, projectId } = session;
    const { db } = this.deps;
    // Somebody who forked it goes on in the same directory.
    if ((await sessionsInWorktree(db, projectId, session.worktree, session.id)).length > 0) return;
    const project = await getProject(db, workspaceId, projectId);
    if (!project) return;
    const link = await projectRunnerLink(this.deps.runners, project, session.userId);
    // As the session ran: on a hosted runner the directory is the bot's, and nothing is done there
    // as its owner (ADR-0196).
    const at = { workspace_id: workspaceId, user_id: runsAs(session, link), project: projectId };
    const raw = await runnerCall(link, "git.status", { ...at, worktree: session.worktree });
    // A runner that does not know the field answers for the project's directory instead.
    const { branch, files } = gitStatusResultSchema.parse(raw);
    if (branch !== session.worktree || files.length > 0) return;
    await runnerCall(link, "worktree.remove", { ...at, branch });
  }

  /** Where a person opens it: the project in Code mode with this session in the panel (§4). */
  private async sessionUrl(project: Project, sessionId: string): Promise<string> {
    const workspace = await findWorkspaceById(this.deps.db, project.workspaceId);
    return `/${workspace?.slug ?? project.workspaceId}/code/${project.key}?session=${sessionId}`;
  }

  /** The session, its bot and its channel — or nothing, when it was not opened from a chat. */
  private async inThread(sessionId: string): Promise<InThread | null> {
    const session = await getSession(this.deps.db, sessionId);
    if (!session?.botId || !session.channelId) return null;
    const bot = await getBot(this.deps.db, session.botId);
    const channel = await getChannel(this.deps.db, session.channelId);
    return bot && channel ? { session, bot, channel } : null;
  }

  /** Whatever the bot has to say about its session, in the thread it was asked in. */
  private async post(where: InThread, blocks: MessageBlock[]): Promise<void> {
    const message = await insertMessage(this.deps.db, {
      workspaceId: where.channel.workspaceId,
      channelId: where.channel.id,
      threadRootId: where.session.threadRootId,
      authorType: "bot",
      authorId: where.bot.id,
      blocks,
    });
    await noteMentions(this.deps.db, message);
    await this.deps.bus.publish(
      "message.created",
      {
        workspaceId: where.channel.workspaceId,
        channelId: where.channel.id,
        messageId: message.id,
        ...(where.session.threadRootId ? { threadRootId: where.session.threadRootId } : {}),
        authorType: "bot" as const,
        authorId: where.bot.id,
      },
      { actor: { type: "bot", id: where.bot.id }, meta: {} },
    );
  }

  /**
   * The engine wants to do something it has to ask about (spec §5.3 "asks permissions in-thread").
   * The card is the same approve_deny everything else uses; answering it answers the engine. On a
   * runner of the owner's own it names them, because nobody else's answer would be taken (ADR-0196).
   */
  private async askedPermission(payload: {
    sessionId: string;
    permissionId: string;
    tool: string;
    seq: number;
  }): Promise<void> {
    const where = await this.inThread(payload.sessionId);
    if (!where) return;
    const person = await this.deps.sessions.waitsFor(where.session);
    const asked = person ? await findUserById(this.deps.db, person) : null;
    await this.post(where, [
      {
        type: "approve_deny",
        id: `${SESSION_PERMISSION_ACTION}:${payload.sessionId}:${payload.permissionId}`,
        action: SESSION_PERMISSION_ACTION,
        text: `${where.bot.name} wants to ${payload.tool}`,
        ...(await askedDetail(this.deps.db, payload)),
        ...(asked ? { only: { id: asked.id, name: asked.name } } : {}),
      },
    ]);
  }

  /** The engine has its answer, from the card or from the session's pane or the inbox: the card says so. */
  private async wasAnswered(payload: {
    sessionId: string;
    permissionId: string;
    answer: "allow" | "always" | "deny";
    userId?: string | undefined;
  }): Promise<void> {
    const where = await this.inThread(payload.sessionId);
    if (!where) return;
    const person = payload.userId ? await findUserById(this.deps.db, payload.userId) : null;
    await settleCard(
      this.deps,
      this.cardAt(
        where,
        `${SESSION_PERMISSION_ACTION}:${payload.sessionId}:${payload.permissionId}`,
      ),
      {
        decision: payload.answer === "deny" ? "denied" : "approved",
        // Without a person it was the project, which lets that run unattended (ADR-0111).
        by: person
          ? { type: "user", id: person.id, name: person.name }
          : { type: "bot", id: where.bot.id, name: "Project settings" },
      },
    );
  }

  /** A round that ended took its question with it: nobody can say yes to it any more. */
  private async withdrawn(sessionId: string): Promise<void> {
    const where = await this.inThread(sessionId);
    if (!where) return;
    const { bot } = where;
    for (const blockId of await openCards(this.deps.db, {
      ...this.cardAt(where, `${SESSION_PERMISSION_ACTION}:${sessionId}:`),
      action: SESSION_PERMISSION_ACTION,
    })) {
      const by = { type: "bot" as const, id: bot.id, name: bot.name };
      const at = this.cardAt(where, blockId);
      await settleCard(this.deps, at, { decision: "denied", by }, { ifOpen: true });
    }
  }

  private cardAt({ session, bot, channel }: InThread, blockId: string) {
    const { workspaceId, id: channelId } = channel;
    return { workspaceId, channelId, threadRootId: session.threadRootId, botId: bot.id, blockId };
  }

  /**
   * Somebody pressed Approve or Deny on one of those cards. Anybody may post a block with this id,
   * so only one the session's own bot wrote, in the session's own channel, is the question.
   */
  private async answered(payload: InteractionReceived, authorBotId: string | null): Promise<void> {
    const rest = payload.block_id.startsWith(`${SESSION_PERMISSION_ACTION}:`)
      ? payload.block_id.slice(SESSION_PERMISSION_ACTION.length + 1)
      : "";
    const at = rest.indexOf(":");
    const sessionId = at < 0 ? "" : rest.slice(0, at);
    const permissionId = at < 0 ? "" : rest.slice(at + 1);
    if (!sessionId || !permissionId || payload.user.type !== "user") return;
    const session = await getSession(this.deps.db, sessionId);
    if (!session?.botId || session.botId !== authorBotId) return;
    if (session.channelId !== payload.channel_id) return;
    await this.deps.sessions.respondPermission(
      session,
      permissionId,
      payload.values.decision === "denied" ? "deny" : "allow",
      payload.user.id,
      { actor: { type: "user", id: payload.user.id }, meta: {} },
      { inThread: true },
    );
  }

  /**
   * The turn is over (spec §5.3 "finishes with a diff_card, Open in IDE, and a PR link"). What the
   * agent left behind is committed on the session's own branch, pushed when there is a connection
   * to push with, and opened as a pull request — through the same gates a person's commit goes
   * through, secret scan included (task 2.12). A later turn goes to the same branch and the same
   * pull request.
   *
   * A round that somebody stopped is not done: what it had written by then is committed on its
   * branch, so that it is not lost, and nothing is pushed (ADR-0213).
   */
  private async finished(sessionId: string, stopped: boolean): Promise<void> {
    const where = await this.inThread(sessionId);
    if (!where) return;
    const project = (await listProjects(this.deps.db, where.channel.workspaceId)).find(
      (row) => row.id === where.session.projectId,
    );
    if (!project) return;
    const ships = where.bot.spec.pullRequest !== false && !stopped;
    if (!ships && !where.session.worktree) {
      await this.post(where, [
        {
          type: "diff_card",
          sessionId,
          summary: stopped ? STOPPED : "Done. The work is in the session.",
          url: await this.sessionUrl(project, sessionId),
        },
      ]);
      return;
    }
    try {
      const link = await projectRunnerLink(this.deps.runners, project, where.session.userId);
      // Shipped as the session ran: a bot on a hosted runner pushes with what the workspace has
      // connected, never with its owner's own account (ADR-0196).
      const as = runsAs(where.session, link);
      const { worktree } = where.session;
      if (!worktree) {
        await this.leftBehind(where, project, link, as);
        return;
      }
      const said = where.session.title ?? "a change";
      const shipped = await ship(
        {
          policy: this.deps.policy,
          preflight: this.deps.preflight,
          connections: this.deps.connections,
          log: this.deps.log,
        },
        {
          project,
          link,
          userId: as,
          author: { name: where.bot.name, email: `${where.bot.handle}@bots.perch.local` },
          branch: worktree,
          message: `${said}\n\n${stopped ? "Stopped before it was done. " : ""}Opened from a chat by @${where.bot.handle}.`,
          ...(await this.pushConnection(where.bot, project, as, link)),
          push: ships,
          pullRequest: { title: said, body: `Asked for in Perch, done by @${where.bot.handle}.` },
          by: { actor: { type: "bot", id: where.bot.id }, meta: {} },
        },
      );
      if (stopped) {
        const left =
          shipped.changed === 0
            ? "It had changed nothing."
            : `What it had written is on ${shipped.branch}, and nothing was pushed.`;
        await this.post(where, [
          {
            type: "diff_card",
            sessionId,
            summary: STOPPED,
            text: shipped.refused ? (shipped.note ?? left) : left,
            url: await this.sessionUrl(project, sessionId),
          },
        ]);
        return;
      }
      const summary = shipped.refused
        ? NOT_SHIPPED
        : shipped.changed === 0
          ? NOTHING_CHANGED
          : `Done. ${shipped.changed} file${shipped.changed === 1 ? "" : "s"} on ${shipped.branch}.`;
      await this.post(where, [
        {
          type: "diff_card",
          sessionId,
          summary,
          ...(shipped.note ? { text: shipped.note } : {}),
          url: await this.sessionUrl(project, sessionId),
          ...(shipped.pullRequest
            ? { prUrl: shipped.pullRequest.url, prNumber: shipped.pullRequest.number }
            : {}),
        },
      ]);
    } catch (error) {
      const said = error instanceof PerchError ? error.message : "that change would not ship";
      this.deps.log.warn({ err: error, sessionId }, "an agent bot's work did not ship");
      await this.post(where, [{ type: "diff_card", sessionId, summary: NOT_SHIPPED, text: said }]);
    }
  }

  /**
   * The end of a session without a directory of its own: its project had no commit to start a branch
   * from, or it was opened before agent bots had one. It wrote where everybody does, and whose work
   * is whose there nobody can tell, so committing it is a person's to do.
   */
  private async leftBehind(
    where: InThread,
    project: Project,
    link: RunnerLink,
    as: string,
  ): Promise<void> {
    const raw = await runnerCall(link, "git.status", {
      workspace_id: project.workspaceId,
      user_id: as,
      project: project.id,
    });
    const changed = gitStatusResultSchema.parse(raw).files.length > 0;
    await this.post(where, [
      {
        type: "diff_card",
        sessionId: where.session.id,
        summary: changed ? NOT_SHIPPED : NOTHING_CHANGED,
        ...(changed ? { text: LEFT_BEHIND } : {}),
        url: await this.sessionUrl(project, where.session.id),
      },
    ]);
  }

  /**
   * What to push with: a connection for the repository's own host whose token the runner may hold
   * (ADR-0200: a member's own machine holds its owner's and nobody else's), the workspace's before a
   * person's. The bot may say which, by id or by provider, and then it is one of those. Failing
   * that it is the nearest there is, for the card: its token stays where it is, and the card says
   * which host it is for or whose machine this is (`ship`), which is more use than "no connection".
   */
  private async pushConnection(
    bot: Bot,
    project: Project,
    userId: string,
    link: RunnerLink,
  ): Promise<{ connectionId?: string }> {
    if (!project.repoUrl) return {};
    const { connections } = this.deps;
    const repoUrl = project.repoUrl;
    const said = bot.spec.connection;
    const rows = (await listConnections(this.deps.db, project.workspaceId, userId)).filter(
      (row) =>
        isUsable(row) &&
        (said ? row.id === said || row.provider === said : connections.hostsRepositories(row)),
    );
    const sameHost = rows.filter((row) => connections.isForRepository(row, repoUrl));
    const held: Connection[] = [];
    for (const row of sameHost) if (await connections.mayHold(row, link.id)) held.push(row);
    const first = (some: Connection[]) =>
      some.find((row) => row.ownerType === "workspace") ?? some[0];
    const chosen =
      first(held) ?? first(sameHost) ?? (said || rows.length === 1 ? rows[0] : undefined);
    return chosen ? { connectionId: chosen.id } : {};
  }

  /** What went wrong, said where it was asked rather than only in the session, with the way to it. */
  private async failed(sessionId: string, message: string): Promise<void> {
    const where = await this.inThread(sessionId);
    if (!where) return;
    const { workspaceId, projectId } = where.session;
    const project = await getProject(this.deps.db, workspaceId, projectId);
    await this.post(where, [
      {
        type: "diff_card",
        sessionId,
        summary: "That did not work out.",
        text: message,
        ...(project ? { url: await this.sessionUrl(project, sessionId) } : {}),
      },
    ]);
  }

  /** What is to be done with a session's directory, after what is being done with it now. */
  private next(sessionId: string, what: string, run: () => Promise<void>, of = sessionId): void {
    const turn = (this.busy.get(of) ?? Promise.resolve()).then(run).catch((error) => {
      this.deps.log.warn({ err: error, sessionId }, `agent bots: ${what} failed`);
    });
    this.busy.set(of, turn);
    void turn.then(() => {
      if (this.busy.get(of) === turn) this.busy.delete(of);
    });
  }

  /**
   * The same for the questions it has in a thread: a card is there before its answer is written into
   * it. Shipping what a round did takes long, and the next round's question does not wait for that.
   */
  private nextCard({ sessionId }: { sessionId: string }, run: () => Promise<void>): void {
    this.next(sessionId, "a permission", run, `cards of ${sessionId}`);
  }

  private guard(what: string, run: () => Promise<void>): void {
    void run().catch((error: unknown) => {
      // A card that fails is a card somebody does not see, never the session that caused it.
      this.deps.log.warn({ err: error }, `agent bots: ${what} failed`);
    });
  }

  start(): Unsubscribe {
    const offs: Unsubscribe[] = [
      this.deps.bus.subscribe("session.permission_requested", (event) => {
        this.nextCard(event.payload, () => this.askedPermission(event.payload));
      }),
      this.deps.bus.subscribe("session.permission_answered", (event) => {
        this.nextCard(event.payload, () => this.wasAnswered(event.payload));
      }),
      this.deps.bus.subscribe("session.status", (event) => {
        const { sessionId, status } = event.payload;
        if (!["idle", "stopped", "ended", "error"].includes(status)) return;
        this.nextCard({ sessionId }, () => this.withdrawn(sessionId));
      }),
      this.deps.bus.subscribe("session.done", (event) => {
        const { sessionId, stopped } = event.payload;
        this.next(sessionId, "finishing", () => this.finished(sessionId, stopped === true));
      }),
      this.deps.bus.subscribe("session.status", (event) => {
        const { sessionId, status } = event.payload;
        if (status !== "ended") return;
        this.next(sessionId, "giving back a directory", async () => {
          const session = await getSession(this.deps.db, sessionId);
          if (session?.botId) await this.giveBack(session);
        });
      }),
      this.deps.bus.subscribe("session.error", (event) => {
        this.guard("an error", () => this.failed(event.payload.sessionId, event.payload.message));
      }),
      this.deps.botEvents.subscribe((event) => {
        if (event.type !== "interaction.received") return;
        const payload = event.payload as InteractionReceived;
        if (payload.action !== SESSION_PERMISSION_ACTION) return;
        this.guard("an answer", () => this.answered(payload, event.botId));
      }),
    ];
    return () => {
      for (const off of offs) off();
    };
  }
}

/** Whether a project is the one a name or an id in a bot's spec means. */
function isCalled(project: Project, wanted: string): boolean {
  return wanted === project.id || wanted.toLowerCase() === project.name.toLowerCase();
}

/** What goes on a word: a letter of a script that puts spaces between its words, a digit, `_`, `-`. */
const IN_WORD = String.raw`(?:(?![\p{scx=Han}\p{scx=Hira}\p{scx=Kana}\p{scx=Hang}\p{scx=Thai}])\p{L}|[\p{N}_-])`;

/** Whether something said has this name in it as a word: `web` is not in `webapp`, or in `web-app`. */
function names(said: string, name: string): boolean {
  const literal = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<!${IN_WORD})${literal}(?!${IN_WORD})`, "iu").test(said);
}
