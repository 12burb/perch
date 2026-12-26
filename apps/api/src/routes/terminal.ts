/**
 * The terminal socket for a project (spec §5.1, task 1.7, ADR-0073): GET
 * /api/workspaces/{ws}/projects/{project}/terminal upgrades to a WebSocket that relays one shell:
 * the api asks the project's runner for pty.open (reattaching to `pty_id` when the browser has one),
 * opens the runner's stream for the token, and forwards frames both ways. Browser → api frames:
 * {t:"i", d} input, {t:"r", cols, rows} resize. Api → browser: {t:"open", pty_id, reattached},
 * {t:"o", d} output, {t:"x"} the shell ended, {t:"e", message} a failure.
 *
 * It lasts as long as what let it in (ADR-0199). The socket closes with 1008 when its session or api
 * token ends, and the shell waits out its grace period as after any dropped connection: the person is
 * still a member. When they are not, the shell and everything in it ends too, at once.
 */

import type { OpenAPIHono } from "@hono/zod-openapi";
import type { Project } from "@perch/db";
import {
  JSON_RPC_ERRORS,
  type PtyOpenResult,
  ptyOpenResultSchema,
  type RunnerLink,
} from "@perch/events";
import type { Context, MiddlewareHandler } from "hono";
import type { WSContext } from "hono/ws";
import { z } from "zod";
import { authorize } from "../auth/authorize.ts";
import { type Credential, type HeldCredential, requireLiveCredential } from "../auth/credential.ts";
import { crossOriginUpgrade } from "../auth/edge.ts";
import { currentUser, requireUser } from "../auth/middleware.ts";
import type { AppEnv, Deps } from "../context.ts";
import { PerchError } from "../errors.ts";
import { findMembership } from "../repos/workspaces.ts";
import { envBesideCredentials } from "../services/project-env.ts";
import { getProject, projectRunnerLink } from "../services/projects.ts";
import { runnerError } from "../services/runners.ts";
import type { WsServer } from "../ws/server.ts";
import { projectDeps } from "./projects.ts";

const querySchema = z.object({
  pty_id: z.string().min(1).max(64).optional(),
  cols: z.coerce.number().int().min(2).max(500).default(80),
  rows: z.coerce.number().int().min(2).max(300).default(24),
});

const clientFrame = z.discriminatedUnion("t", [
  z.object({ t: z.literal("i"), d: z.string() }),
  z.object({
    t: z.literal("r"),
    cols: z.number().int().min(2).max(500),
    rows: z.number().int().min(2).max(300),
  }),
]);

type Target = {
  project: Project;
  link: RunnerLink;
  userId: string;
  credential: Credential;
  query: z.infer<typeof querySchema>;
};

/** A terminal somebody has open, or is opening. */
type OpenTerminal = {
  target: Target;
  /** The shell, once the runner has said which. */
  ptyId: () => string | null;
  /** Its person has left the workspace. */
  leave: () => void;
};

/**
 * How old a look at the credential may be when a key is pressed, and how long a key waits for one.
 * Every other op asks afresh and is told when nobody could say (ws/server.ts). A query a keystroke is
 * more than typing is worth, and a key thrown away leaves a line with a hole in it for the shell to
 * run, so while the database is away the keys go through.
 */
const KEYSTROKE_LOOK_MS = 1_000;

function send(ws: WSContext<unknown>, frame: Record<string, unknown>): void {
  if (ws.readyState === 1) ws.send(JSON.stringify(frame));
}

/**
 * Ends every shell a person has in a workspace on one runner: open, waiting to be reopened, and the
 * tmux sessions behind them. A runner from before `pty.end` is asked for the ones known by id.
 */
async function endShells(
  link: RunnerLink,
  who: { workspaceId: string; userId: string },
  ptyIds: readonly string[],
): Promise<void> {
  const ctx = { workspace_id: who.workspaceId, user_id: who.userId };
  try {
    await link.call("pty.end", ctx);
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code !== JSON_RPC_ERRORS.methodNotFound) throw error;
    for (const pty_id of ptyIds) await link.call("pty.close", { ...ctx, pty_id });
  }
}

export function registerTerminal(app: OpenAPIHono<AppEnv>, deps: Deps, wsServer: WsServer): void {
  const services = projectDeps(deps);
  // The upgrade factory sees the request only; the resolved target rides beside it.
  const targets = new WeakMap<Request, Target>();
  const terminals = new Set<OpenTerminal>();

  /** Asked for and not waited on: a machine that is slow or gone keeps nobody from being removed. */
  const end = (link: RunnerLink, who: { workspaceId: string; userId: string }, ptyIds: string[]) =>
    void endShells(link, who, ptyIds).catch((error: unknown) => {
      // Somebody's own machine serves nobody else, so it has none of this person's to end.
      if ((error as { code?: unknown } | null)?.code === JSON_RPC_ERRORS.forbidden) return;
      deps.log.warn({ err: error, runnerId: link.id, ...who }, "a leaver's shells were not ended");
    });

  deps.bus.subscribe("member.removed", (event) => {
    const { workspaceId, userId } = event.payload;
    const theirs = [...terminals].filter(
      ({ target }) => target.userId === userId && target.project.workspaceId === workspaceId,
    );
    for (const terminal of theirs) terminal.leave();
    // Every runner of the workspace, whether or not a drawer is open: a shell outlives its drawer.
    for (const { link } of deps.runners.forWorkspace(workspaceId)) {
      const known = theirs
        .filter(({ target }) => target.link.id === link.id)
        .map(({ ptyId }) => ptyId())
        .filter((id) => id !== null);
      end(link, { workspaceId, userId }, known);
    }
  });

  const upgrade = wsServer.upgradeWebSocket((c: Context<AppEnv>) => {
    const target = targets.get(c.req.raw);
    const log = c.get("log");
    let stream: Awaited<ReturnType<NonNullable<RunnerLink["openStream"]>>> | null = null;
    let opened: PtyOpenResult | null = null;
    let credential: HeldCredential | null = null;
    /** What closed it from this side: the credential ended, or the person has left. */
    let over: "credential" | "left" | null = null;
    let closedByClient = false;
    /** On the list from the first line to the last: until the socket has gone and nothing is starting. */
    let terminal: OpenTerminal | null = null;
    let starting = false;
    const settle = () => {
      if (closedByClient && !starting && terminal) terminals.delete(terminal);
    };
    /** Frames are acted on one at a time, in the order they came: these are somebody's keystrokes. */
    let acting: Promise<void> = Promise.resolve();

    async function act(frame: z.infer<typeof clientFrame>): Promise<void> {
      if (!target || !(await credential?.good(KEYSTROKE_LOOK_MS))) return;
      if (frame.t === "i") {
        stream?.send(frame.d);
      } else if (opened) {
        void target.link
          .call("pty.resize", {
            workspace_id: target.project.workspaceId,
            user_id: target.userId,
            pty_id: opened.pty_id,
            cols: frame.cols,
            rows: frame.rows,
          })
          .catch(() => {});
      }
    }

    return {
      onOpen(_evt, ws) {
        if (!target) {
          ws.close(1011, "no terminal target");
          return;
        }
        const { project, link, userId, query } = target;
        const cut = (why: "credential" | "left", reason: string) => {
          // Leaving is the one that ends the shell too, whichever of the two came first.
          if (over !== "left") over = why;
          credential?.release();
          if (ws.readyState === 1) ws.close(1008, reason);
          stream?.close();
        };
        const leave = () => cut("left", "you are no longer a member of this workspace");
        terminal = { target, leave, ptyId: () => opened?.pty_id ?? null };
        starting = true;
        // On the list before anything else is asked: whatever ends from here on is heard. What
        // ended between the check at the door and this line is what the two looks below find.
        terminals.add(terminal);
        credential = deps.credentials.hold(target.credential, () =>
          cut("credential", "the session or token this was opened with has ended"),
        );
        const held = credential;
        (async () => {
          if (!(await findMembership(deps.db.db, project.workspaceId, userId))) leave();
          if (over || !(await held.good())) return;
          const projectEnv = await envBesideCredentials(
            { db: deps.db.db, vault: deps.vault },
            project,
          );
          if (!link.openStream) throw new Error("this runner cannot open streams");
          if (over) return;
          const raw = await link.call("pty.open", {
            workspace_id: project.workspaceId,
            user_id: userId,
            cols: query.cols,
            rows: query.rows,
            cwd: `${project.workspaceId}/${project.id}`,
            user: userId,
            ...(query.pty_id ? { pty_id: query.pty_id } : {}),
            // The project's own environment, so what is started here has what it needs (task 2.13).
            ...(Object.keys(projectEnv).length > 0 ? { env: projectEnv } : {}),
          });
          const result = ptyOpenResultSchema.parse(raw);
          opened = result;
          // They were removed while it was starting: ending their shells then did not find this one.
          if (over === "left") {
            end(link, { workspaceId: project.workspaceId, userId }, [result.pty_id]);
            return;
          }
          const s = await link.openStream(result.stream_token);
          if (closedByClient || over) {
            s.close();
            return;
          }
          stream = s;
          send(ws, { t: "open", pty_id: result.pty_id, reattached: result.reattached });
          s.onMessage((data) => send(ws, { t: "o", d: data }));
          s.onClose(() => {
            send(ws, { t: "x" });
            if (ws.readyState === 1) ws.close(1000, "shell ended");
          });
        })()
          .catch((error: unknown) => {
            const perch = runnerError(error);
            log.warn({ err: error, projectId: project.id }, "terminal failed to open");
            send(ws, { t: "e", message: perch.message, code: perch.code });
            if (ws.readyState === 1) ws.close(1011, perch.code);
          })
          .finally(() => {
            starting = false;
            settle();
          });
      },
      onMessage(evt) {
        if (!target || typeof evt.data !== "string") return;
        let frame: z.infer<typeof clientFrame>;
        try {
          frame = clientFrame.parse(JSON.parse(evt.data));
        } catch {
          return;
        }
        acting = acting
          .then(() => act(frame))
          .catch((error: unknown) => {
            log.warn({ err: error, projectId: target.project.id }, "a terminal frame was dropped");
          });
      },
      onClose() {
        closedByClient = true;
        settle();
        credential?.release();
        // The runner keeps the shell for its grace period; a reload reattaches by pty_id.
        stream?.close();
      },
    };
  });

  const handler: MiddlewareHandler<AppEnv> = async (c, next) => {
    const ws = c.req.param("ws") ?? "";
    const projectId = c.req.param("project") ?? "";
    if (!z.uuid().safeParse(ws).success || !z.uuid().safeParse(projectId).success) {
      throw PerchError.notFound("project");
    }
    const query = querySchema.parse(Object.fromEntries(new URL(c.req.url).searchParams));
    await authorize(c, deps, "projects.update", { type: "workspace", id: ws });
    const project = await getProject(deps.db.db, ws, projectId);
    if (!project) throw PerchError.notFound("project");
    const user = currentUser(c);
    const link = await projectRunnerLink(services, project, user.id);
    const credential = c.get("credential");
    if (!credential) throw PerchError.forbidden("authentication required");
    targets.set(c.req.raw, { project, link, userId: user.id, credential, query });
    return upgrade(c, next);
  };

  // A shell is the most a page could get from a session cookie: only Perch's own pages open one.
  app.get(
    "/api/workspaces/:ws/projects/:project/terminal",
    requireUser,
    crossOriginUpgrade(deps.env),
    requireLiveCredential(deps.credentials),
    handler,
  );
}
