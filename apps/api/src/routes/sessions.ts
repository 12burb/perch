/**
 * Sessions over REST (spec §7.1: POST .../projects/{p}/sessions, /api/sessions/{s} with turns,
 * permissions/{id}, cancel, events?after_seq; task 1.8, ADR-0074). Live updates travel on the WS
 * topic session:<id>; the events route replays the transcript from a seq.
 */
import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { CodingSession } from "@perch/db";
import {
  fileDiffSchema,
  permissionAnswerSchema,
  reasoningLevelSchema,
  sessionEventSchema,
  sessionModeSchema,
  sessionStatusSchema,
  userTurnSchema,
} from "@perch/events";
import { actorOf, authorize } from "../auth/authorize.ts";
import { currentUser, requireUser } from "../auth/middleware.ts";
import type { AppEnv, Deps } from "../context.ts";
import { PerchError } from "../errors.ts";
import { channelFor } from "../services/channels.ts";
import { getProject } from "../services/projects.ts";
import { codebaseContextFor } from "../services/repo-index.ts";
import { requireSessionOwner } from "../services/session-owner.ts";
import { errorResponses, SESSION_OR_BEARER } from "./shared.ts";

const projectParam = z.object({ ws: z.uuid(), project: z.uuid() });
const sessionParam = z.object({ s: z.uuid() });

const modelBody = z
  .object({
    provider: z.string().min(1).max(64),
    model_id: z.string().min(1).max(200),
    profile_id: z.uuid().optional(),
  })
  .openapi("ModelRef");

export const sessionSchema = z
  .object({
    id: z.uuid(),
    workspace_id: z.uuid(),
    project_id: z.uuid(),
    runner_id: z.uuid().nullable(),
    user_id: z.uuid(),
    /** The bot this session is for, when one opened it: on a hosted runner it runs as the bot. */
    bot_id: z.uuid().nullable(),
    engine: z.string(),
    /** Which program the engine runs: an ACP agent id, a CLI id; null means the runner's default. */
    agent: z.string().nullable(),
    engine_session_id: z.string().nullable(),
    model: modelBody,
    mode: sessionModeSchema,
    reasoning: reasoningLevelSchema,
    status: sessionStatusSchema,
    status_message: z.string().nullable(),
    title: z.string().nullable(),
    forked_from_id: z.uuid().nullable(),
    /** The work item this session is doing, when the board started it (task 3.13). */
    work_item_id: z.uuid().nullable(),
    /** The git worktree it works in, and its branch, when it has one of its own (task 3.14). */
    worktree: z.string().nullable(),
    branch: z.string().nullable(),
    cost_usd: z.number(),
    turns: z.number().int(),
    last_seq: z.number().int(),
    started_at: z.string(),
    ended_at: z.string().nullable(),
  })
  .openapi("Session");

export function sessionBody(row: CodingSession): z.infer<typeof sessionSchema> {
  return {
    id: row.id,
    workspace_id: row.workspaceId,
    project_id: row.projectId,
    runner_id: row.runnerId,
    user_id: row.userId,
    bot_id: row.botId,
    engine: row.engine,
    agent: row.agent,
    engine_session_id: row.engineSessionId,
    model: {
      provider: row.modelProvider,
      model_id: row.modelId,
      ...(row.modelProfileId ? { profile_id: row.modelProfileId } : {}),
    },
    mode: row.mode,
    reasoning: row.reasoning,
    status: row.status,
    status_message: row.statusMessage,
    title: row.title,
    forked_from_id: row.forkedFromId,
    work_item_id: row.workItemId,
    worktree: row.worktree,
    branch: row.branch,
    cost_usd: row.costUsd,
    turns: row.turns,
    last_seq: row.lastSeq,
    started_at: row.startedAt.toISOString(),
    ended_at: row.endedAt ? row.endedAt.toISOString() : null,
  };
}

const createBody = z
  .object({
    engine: z.string().min(1).max(64).optional(),
    /** Which ACP agent or CLI runs it; the runner's default otherwise (ADR-0081). */
    agent: z.string().min(1).max(64).optional(),
    model: modelBody.optional(),
    /** The brain to run on (task 1.15); without one, the workspace's default for code. */
    model_profile_id: z.uuid().optional(),
    mode: sessionModeSchema.optional(),
    /** How hard to think (task 2.18); the agent's own choice otherwise. */
    reasoning: reasoningLevelSchema.optional(),
    title: z.string().min(1).max(200).optional(),
    /** Sends the first turn right away. */
    prompt: z.string().min(1).max(100_000).optional(),
  })
  .openapi("CreateSession");

const turnBody = z
  .object({
    text: z.string().min(1).max(100_000),
    attachments: z.array(z.string()).max(32).optional(),
    mode: sessionModeSchema.optional(),
    /** This round only; the session's own level otherwise (task 2.18). */
    reasoning: reasoningLevelSchema.optional(),
  })
  .openapi("SessionTurn");

const eventRecordSchema = z
  .object({ seq: z.number().int(), ts: z.string(), event: sessionEventSchema })
  .openapi("SessionEventRecord");

const sessionErrors = errorResponses(403, 404, 409, 422, 451, 502);

const createSessionRoute = createRoute({
  method: "post",
  path: "/api/workspaces/{ws}/projects/{project}/sessions",
  tags: ["sessions"],
  summary: "Open an agent session in a project (optionally sending the first turn)",
  middleware: [requireUser] as const,
  security: SESSION_OR_BEARER,
  request: {
    params: projectParam,
    body: { content: { "application/json": { schema: createBody } } },
  },
  responses: {
    201: { description: "The session", content: { "application/json": { schema: sessionSchema } } },
    ...sessionErrors,
  },
});

/**
 * A run for the night (spec §5.7; task 3.17). It needs a channel because the whole promise is that
 * it reports somewhere: a background session with nowhere to say anything is a session nobody will
 * ever read.
 */
const backgroundBody = z
  .object({
    prompt: z.string().min(1).max(100_000),
    channel_id: z.uuid(),
    thread_root_id: z.uuid().optional(),
    engine: z.string().min(1).max(64).optional(),
    agent: z.string().min(1).max(64).optional(),
    /** Work in a git worktree of this name rather than in the project checkout (task 3.14). */
    worktree: z.string().min(1).max(200).optional(),
  })
  .openapi("StartBackgroundSession");

const backgroundStartedSchema = z
  .object({
    id: z.uuid(),
    /** The one card it keeps rewritten in the channel, so a caller can link straight to it. */
    card_message_id: z.uuid(),
  })
  .openapi("BackgroundSessionStarted");

const backgroundRoute = createRoute({
  method: "post",
  path: "/api/workspaces/{ws}/projects/{project}/sessions/background",
  tags: ["sessions"],
  summary: "Run a session unattended, reporting as one card in a channel",
  middleware: [requireUser] as const,
  security: SESSION_OR_BEARER,
  request: {
    params: projectParam,
    body: { content: { "application/json": { schema: backgroundBody } } },
  },
  responses: {
    201: {
      description: "The session and its card",
      content: { "application/json": { schema: backgroundStartedSchema } },
    },
    ...sessionErrors,
  },
});

const listSessionsRoute = createRoute({
  method: "get",
  path: "/api/workspaces/{ws}/projects/{project}/sessions",
  tags: ["sessions"],
  summary: "The project's sessions, newest first",
  middleware: [requireUser] as const,
  security: SESSION_OR_BEARER,
  request: { params: projectParam },
  responses: {
    200: {
      description: "Sessions",
      content: { "application/json": { schema: z.object({ sessions: z.array(sessionSchema) }) } },
    },
    ...errorResponses(403, 404),
  },
});

const getSessionRoute = createRoute({
  method: "get",
  path: "/api/sessions/{s}",
  tags: ["sessions"],
  summary: "A session",
  middleware: [requireUser] as const,
  security: SESSION_OR_BEARER,
  request: { params: sessionParam },
  responses: {
    200: { description: "The session", content: { "application/json": { schema: sessionSchema } } },
    ...errorResponses(403, 404),
  },
});

const sendTurnRoute = createRoute({
  method: "post",
  path: "/api/sessions/{s}/turns",
  tags: ["sessions"],
  summary: "Send a turn; the engine answers on the session's WS topic and in the events replay",
  middleware: [requireUser] as const,
  security: SESSION_OR_BEARER,
  request: {
    params: sessionParam,
    body: { content: { "application/json": { schema: turnBody } } },
  },
  responses: {
    202: {
      description: "The turn's seq and the session",
      content: {
        "application/json": {
          schema: z.object({ seq: z.number().int(), session: sessionSchema }),
        },
      },
    },
    ...sessionErrors,
  },
});

const permissionRoute = createRoute({
  method: "post",
  path: "/api/sessions/{s}/permissions/{id}",
  tags: ["sessions"],
  summary: "Answer a permission request (allow once, always this session, deny)",
  middleware: [requireUser] as const,
  security: SESSION_OR_BEARER,
  request: {
    params: z.object({ s: z.uuid(), id: z.string().min(1).max(200) }),
    body: {
      content: { "application/json": { schema: z.object({ answer: permissionAnswerSchema }) } },
    },
  },
  responses: {
    200: { description: "The session", content: { "application/json": { schema: sessionSchema } } },
    ...sessionErrors,
  },
});

const cancelRoute = createRoute({
  method: "post",
  path: "/api/sessions/{s}/cancel",
  tags: ["sessions"],
  summary: "Cancel the running round",
  middleware: [requireUser] as const,
  security: SESSION_OR_BEARER,
  request: { params: sessionParam },
  responses: {
    200: {
      description: "Whether a round was running",
      content: { "application/json": { schema: z.object({ cancelled: z.boolean() }) } },
    },
    ...sessionErrors,
  },
});

const renameRoute = createRoute({
  method: "patch",
  path: "/api/sessions/{s}",
  tags: ["sessions"],
  summary: "Rename a session, or change how hard it thinks",
  middleware: [requireUser] as const,
  security: SESSION_OR_BEARER,
  request: {
    params: sessionParam,
    body: {
      content: {
        "application/json": {
          schema: z
            .object({
              title: z.string().max(200).nullable().optional(),
              reasoning: reasoningLevelSchema.optional(),
            })
            .openapi("PatchSession"),
        },
      },
    },
  },
  responses: {
    200: { description: "The session", content: { "application/json": { schema: sessionSchema } } },
    ...errorResponses(403, 404, 422),
  },
});

const forkRoute = createRoute({
  method: "post",
  path: "/api/sessions/{s}/fork",
  tags: ["sessions"],
  summary: "Fork a session: a new session with the transcript so far",
  middleware: [requireUser] as const,
  security: SESSION_OR_BEARER,
  request: { params: sessionParam },
  responses: {
    201: { description: "The fork", content: { "application/json": { schema: sessionSchema } } },
    ...sessionErrors,
  },
});

const eventsRoute = createRoute({
  method: "get",
  path: "/api/sessions/{s}/events",
  tags: ["sessions"],
  summary: "Replay the transcript after a seq",
  middleware: [requireUser] as const,
  security: SESSION_OR_BEARER,
  request: {
    params: sessionParam,
    query: z.object({
      after_seq: z.coerce.number().int().nonnegative().default(0),
      limit: z.coerce.number().int().min(1).max(1000).default(500),
    }),
  },
  responses: {
    200: {
      description: "Events after the seq, in order, and the session's latest seq",
      content: {
        "application/json": {
          schema: z.object({ events: z.array(eventRecordSchema), last_seq: z.number().int() }),
        },
      },
    },
    ...errorResponses(403, 404),
  },
});

const checkpointSchema = z
  .object({ turn: z.number().int().positive(), git_ref: z.string(), created_at: z.string() })
  .openapi("SessionCheckpoint");

const diffSchema = z
  .object({
    turn: z.number().int().positive().nullable(),
    from_turn: z.number().int().nonnegative(),
    to_turn: z.number().int().positive().nullable(),
    files: z.array(fileDiffSchema),
    /** Whether other files changed too, which are too large to be shown with these (ADR-0216). */
    truncated: z.boolean(),
  })
  .openapi("SessionDiff");

const decisionSchema = z
  .object({
    path: z.string().min(1).max(4096),
    hunk: z.number().int().nonnegative(),
    header: z.string().max(200).optional(),
    action: z.enum(["accept", "reject"]),
  })
  .openapi("DiffDecision");

const inlineEditRoute = createRoute({
  method: "post",
  path: "/api/workspaces/{ws}/projects/{project}/inline-edit",
  tags: ["sessions"],
  summary: "Rewrite a selection with the project's agent (⌘K)",
  middleware: [requireUser] as const,
  security: SESSION_OR_BEARER,
  request: {
    params: projectParam,
    body: {
      content: {
        "application/json": {
          schema: z
            .object({
              path: z.string().min(1).max(4096),
              selection: z.string().min(1).max(100_000),
              instruction: z.string().min(1).max(4000),
              language: z.string().max(64).optional(),
            })
            .openapi("InlineEdit"),
        },
      },
    },
  },
  responses: {
    200: {
      description:
        "The replacement for the selection; empty when the agent had nothing to put there",
      content: {
        "application/json": {
          schema: z.object({ replacement: z.string(), session_id: z.uuid() }),
        },
      },
    },
    ...errorResponses(403, 404, 409, 422, 451, 502),
  },
});

const checkpointsRoute = createRoute({
  method: "get",
  path: "/api/sessions/{s}/checkpoints",
  tags: ["sessions"],
  summary: "The checkpoints taken before each turn",
  middleware: [requireUser] as const,
  security: SESSION_OR_BEARER,
  request: { params: sessionParam },
  responses: {
    200: {
      description: "Checkpoints, oldest first",
      content: {
        "application/json": { schema: z.object({ checkpoints: z.array(checkpointSchema) }) },
      },
    },
    ...errorResponses(403, 404),
  },
});

const diffRoute = createRoute({
  method: "get",
  path: "/api/sessions/{s}/diff",
  tags: ["sessions"],
  summary: "The diff of one turn, or of the whole session",
  middleware: [requireUser] as const,
  security: SESSION_OR_BEARER,
  request: {
    params: sessionParam,
    query: z.object({ turn: z.coerce.number().int().positive().optional() }),
  },
  responses: {
    200: {
      description:
        "One FileDiff per changed file: a turn's checkpoint to the next (or to the tree now), or the first checkpoint to now",
      content: { "application/json": { schema: diffSchema } },
    },
    ...errorResponses(403, 404, 409, 502),
  },
});

const applyRoute = createRoute({
  method: "post",
  path: "/api/sessions/{s}/diff/apply",
  tags: ["sessions"],
  summary: "Accept or reject hunks of a diff",
  middleware: [requireUser] as const,
  security: SESSION_OR_BEARER,
  request: {
    params: sessionParam,
    body: {
      content: {
        "application/json": {
          schema: z
            .object({
              turn: z.number().int().positive().optional(),
              decisions: z.array(decisionSchema).min(1).max(500),
            })
            .openapi("ApplyDiff"),
        },
      },
    },
  },
  responses: {
    200: {
      description: "The files the rejected hunks were taken back out of",
      content: { "application/json": { schema: z.object({ files: z.array(z.string()) }) } },
    },
    ...errorResponses(403, 404, 409, 422, 502),
  },
});

const restoreRoute = createRoute({
  method: "post",
  path: "/api/sessions/{s}/checkpoints/{turn}/restore",
  tags: ["sessions"],
  summary: "Put the project back to before a turn",
  middleware: [requireUser] as const,
  security: SESSION_OR_BEARER,
  request: {
    params: z.object({ s: z.uuid(), turn: z.coerce.number().int().positive() }),
  },
  responses: {
    200: {
      description: "The checkpoint restored and the files it changed",
      content: {
        "application/json": {
          schema: z.object({
            turn: z.number().int().positive(),
            git_ref: z.string(),
            files: z.array(z.string()),
          }),
        },
      },
    },
    ...errorResponses(403, 404, 409, 502),
  },
});

export function registerSessions(app: OpenAPIHono<AppEnv>, deps: Deps): void {
  const sessions = deps.sessions;

  /** Loads a session and authorizes the action in its workspace (strangers see nothing). */
  async function load(
    c: Parameters<typeof authorize>[0],
    id: string,
    action: "sessions.read" | "sessions.update" | "sessions.create",
  ): Promise<CodingSession> {
    const session = await sessions.get(id);
    if (!session) throw PerchError.notFound("session");
    await authorize(c, deps, action, { type: "workspace", id: session.workspaceId });
    return session;
  }

  app.openapi(createSessionRoute, async (c) => {
    const { ws, project: projectId } = c.req.valid("param");
    const body = c.req.valid("json");
    await authorize(c, deps, "sessions.create", { type: "workspace", id: ws });
    const project = await getProject(deps.db.db, ws, projectId);
    if (!project) throw PerchError.notFound("project");
    const user = currentUser(c);
    const by = actorOf(c);
    let session = await sessions.create({
      project,
      userId: user.id,
      ...(body.engine ? { engine: body.engine } : {}),
      ...(body.agent ? { agent: body.agent } : {}),
      ...(body.model
        ? {
            model: {
              provider: body.model.provider,
              modelId: body.model.model_id,
              ...(body.model.profile_id ? { profileId: body.model.profile_id } : {}),
            },
          }
        : {}),
      ...(body.model_profile_id ? { modelProfileId: body.model_profile_id } : {}),
      ...(body.mode ? { mode: body.mode } : {}),
      ...(body.reasoning ? { reasoning: body.reasoning } : {}),
      title: body.title ?? null,
      by,
    });
    if (body.prompt) {
      try {
        // A first turn is a turn: `@codebase` in it reaches the engine the same way (task 2.17).
        const context = await codebaseContextFor(
          { db: deps.db.db, repoIndex: deps.repoIndex, log: deps.log },
          session,
          user.id,
          body.prompt,
        );
        const sent = await sessions.sendTurn(
          session,
          user.id,
          { text: body.prompt },
          { by, ...(context ? { context } : {}) },
        );
        session = sent.session;
      } catch (error) {
        // The session exists; a first turn that could not start is on it as an error.
        if (!(error instanceof PerchError)) throw error;
        session = (await sessions.get(session.id)) ?? session;
      }
    }
    return c.json(sessionBody(session), 201);
  });

  app.openapi(backgroundRoute, async (c) => {
    const { ws, project: projectId } = c.req.valid("param");
    const body = c.req.valid("json");
    await authorize(c, deps, "sessions.create", { type: "workspace", id: ws });
    const project = await getProject(deps.db.db, ws, projectId);
    if (!project) throw PerchError.notFound("project");
    // The caller's own view of the channel (spec §2.1), as for a message: the card is posted there.
    const channel = await channelFor(deps, ws, body.channel_id, currentUser(c).id);
    const started = await deps.background.start({
      project,
      prompt: body.prompt,
      userId: currentUser(c).id,
      by: actorOf(c),
      channelId: channel.id,
      ...(body.thread_root_id ? { threadRootId: body.thread_root_id } : {}),
      ...(body.engine ? { engine: body.engine } : {}),
      ...(body.agent ? { agent: body.agent } : {}),
      ...(body.worktree ? { worktree: body.worktree } : {}),
    });
    return c.json({ id: started.sessionId, card_message_id: started.cardMessageId }, 201);
  });

  app.openapi(listSessionsRoute, async (c) => {
    const { ws, project: projectId } = c.req.valid("param");
    await authorize(c, deps, "sessions.read", { type: "workspace", id: ws });
    const project = await getProject(deps.db.db, ws, projectId);
    if (!project) throw PerchError.notFound("project");
    const rows = await sessions.list(ws, projectId);
    return c.json({ sessions: rows.map(sessionBody) }, 200);
  });

  app.openapi(getSessionRoute, async (c) => {
    const { s } = c.req.valid("param");
    const session = await load(c, s, "sessions.read");
    return c.json(sessionBody(session), 200);
  });

  app.openapi(sendTurnRoute, async (c) => {
    const { s } = c.req.valid("param");
    const body = c.req.valid("json");
    const session = await load(c, s, "sessions.update");
    const user = currentUser(c);
    // Asked before the index is read for a turn that will not be sent.
    requireSessionOwner(session, user.id);
    // `@codebase` (spec §5.7; task 2.17): the index puts real places in front of the engine, each
    // citing its file and lines. It rides beside the turn, never inside it, so the transcript keeps
    // what the person typed (ADR-0110).
    const context = await codebaseContextFor(
      { db: deps.db.db, repoIndex: deps.repoIndex, log: deps.log },
      session,
      user.id,
      body.text,
    );
    const turn = userTurnSchema.parse({
      text: body.text,
      ...(body.attachments ? { attachments: body.attachments } : {}),
    });
    const sent = await sessions.sendTurn(session, user.id, turn, {
      ...(body.mode ? { mode: body.mode } : {}),
      by: actorOf(c),
      ...(context ? { context } : {}),
      ...(body.reasoning ? { reasoning: body.reasoning } : {}),
    });
    return c.json({ seq: sent.seq, session: sessionBody(sent.session) }, 202);
  });

  app.openapi(permissionRoute, async (c) => {
    const { s, id } = c.req.valid("param");
    const { answer } = c.req.valid("json");
    const session = await load(c, s, "sessions.update");
    const user = currentUser(c);
    const updated = await sessions.respondPermission(session, id, answer, user.id, actorOf(c));
    return c.json(sessionBody(updated), 200);
  });

  app.openapi(cancelRoute, async (c) => {
    const { s } = c.req.valid("param");
    const session = await load(c, s, "sessions.update");
    const result = await sessions.cancel(session);
    return c.json(result, 200);
  });

  app.openapi(renameRoute, async (c) => {
    const { s } = c.req.valid("param");
    const body = c.req.valid("json");
    let session = await load(c, s, "sessions.update");
    // A name is anybody's to give; how the engine behaves is its owner's (ADR-0196).
    if (body.reasoning) {
      session = await sessions.setReasoning(session, currentUser(c).id, body.reasoning);
    }
    if (body.title !== undefined) {
      const title = body.title?.trim();
      session = await sessions.rename(session, title ? title : null);
    }
    return c.json(sessionBody(session), 200);
  });

  app.openapi(forkRoute, async (c) => {
    const { s } = c.req.valid("param");
    const session = await load(c, s, "sessions.create");
    const user = currentUser(c);
    const fork = await sessions.fork(session, user.id, actorOf(c));
    return c.json(sessionBody(fork), 201);
  });

  app.openapi(inlineEditRoute, async (c) => {
    const { ws, project: projectId } = c.req.valid("param");
    const body = c.req.valid("json");
    await authorize(c, deps, "sessions.create", { type: "workspace", id: ws });
    const project = await getProject(deps.db.db, ws, projectId);
    if (!project) throw PerchError.notFound("project");
    const result = await sessions.inlineEdit({
      project,
      userId: currentUser(c).id,
      path: body.path,
      selection: body.selection,
      instruction: body.instruction,
      ...(body.language ? { language: body.language } : {}),
      by: actorOf(c),
    });
    return c.json({ replacement: result.replacement, session_id: result.sessionId }, 200);
  });

  app.openapi(checkpointsRoute, async (c) => {
    const session = await load(c, c.req.valid("param").s, "sessions.read");
    const rows = await sessions.checkpoints(session);
    return c.json(
      {
        checkpoints: rows.map((row) => ({
          turn: row.turn,
          git_ref: row.gitRef,
          created_at: row.createdAt.toISOString(),
        })),
      },
      200,
    );
  });

  app.openapi(diffRoute, async (c) => {
    const session = await load(c, c.req.valid("param").s, "sessions.read");
    const { turn } = c.req.valid("query");
    const diff = await sessions.diff(session, currentUser(c).id, turn ?? null);
    return c.json(
      {
        turn: diff.turn,
        from_turn: diff.fromTurn,
        to_turn: diff.toTurn,
        files: diff.files,
        truncated: diff.truncated,
      },
      200,
    );
  });

  app.openapi(applyRoute, async (c) => {
    const session = await load(c, c.req.valid("param").s, "sessions.update");
    const body = c.req.valid("json");
    const result = await sessions.applyDecisions(
      session,
      currentUser(c).id,
      body.turn ?? null,
      body.decisions,
      actorOf(c),
    );
    return c.json(result, 200);
  });

  app.openapi(restoreRoute, async (c) => {
    const { s, turn } = c.req.valid("param");
    const session = await load(c, s, "sessions.update");
    const result = await sessions.restore(session, currentUser(c).id, turn, actorOf(c));
    return c.json({ turn: result.turn, git_ref: result.gitRef, files: result.files }, 200);
  });

  app.openapi(eventsRoute, async (c) => {
    const { s } = c.req.valid("param");
    const { after_seq, limit } = c.req.valid("query");
    const session = await load(c, s, "sessions.read");
    const events = await sessions.events(session.id, after_seq, limit);
    const latest = await sessions.get(session.id);
    return c.json(
      {
        events: events.map((e) => ({ seq: e.seq, ts: e.ts.toISOString(), event: e.event })),
        last_seq: latest?.lastSeq ?? session.lastSeq,
      },
      200,
    );
  });
}
