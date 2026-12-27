/**
 * The policy over REST (spec §7.1 `.../policy`, `.../projects/{p}/policy`, `.../policy/evaluate`;
 * task 2.11).
 *
 * A policy is written, not configured: the document goes in and comes back as it was typed, with
 * what it parsed to beside it so a client can show the rules without a YAML parser. The dry run
 * answers the question every rule raises — "would this be allowed?" — without doing the thing.
 */
import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import { mergePolicies, type Policy, type PolicyRequest, parsePolicy } from "@perch/policy";
import { actorOf, authorize } from "../auth/authorize.ts";
import { currentUser, requireUser } from "../auth/middleware.ts";
import type { AppEnv, Deps } from "../context.ts";
import { PerchError } from "../errors.ts";
import { findChannelByName } from "../repos/channels.ts";
import { getProject } from "../services/projects.ts";
import { errorResponses, SESSION_OR_BEARER } from "./shared.ts";

const workspaceParam = z.object({ ws: z.uuid() });
const projectParam = z.object({ ws: z.uuid(), project: z.string().min(1) });

const policySchema = z
  .object({
    /** The document as it was written. Empty when nothing has been set. */
    yaml: z.string(),
    /** What it parsed to: the same rules, as JSON. */
    rules: z.record(z.string(), z.unknown()),
    /** For a project, its workspace's rules and its own, already merged. */
    effective: z.record(z.string(), z.unknown()),
    /** What in it holds nobody to anything: a channel there is none of, a rule that cannot be read. */
    notes: z.array(z.string()),
  })
  .openapi("Policy");

const writeBody = z.object({ yaml: z.string().max(100_000) }).openapi("WritePolicy");

const requestSchema = z
  .discriminatedUnion("kind", [
    z.object({
      kind: z.literal("git.push"),
      branch: z.string().min(1),
      force: z.boolean().optional(),
    }),
    z.object({ kind: z.literal("exec"), command: z.string().min(1).max(4_000) }),
    z.object({ kind: z.literal("fs.write"), path: z.string().min(1).max(1_000) }),
    z.object({
      kind: z.literal("model"),
      ref: z.string().min(1).max(200),
      profile: z.string().min(1).max(200).optional(),
      channel: z.string().min(1).max(200).optional(),
      project: z.string().min(1).max(200).optional(),
    }),
    z.object({
      kind: z.literal("budget"),
      of: z.enum(["dailyUsd", "perRunUsd", "perThreadUsd"]),
      usd: z.number().min(0),
    }),
    z.object({
      kind: z.literal("bot.mention"),
      channel: z.string().min(1).max(200).optional(),
      hop: z.number().int().min(1).optional(),
    }),
    /** Whether the one who asks may deploy there. */
    z.object({ kind: z.literal("deploy"), target: z.enum(["preview", "production"]) }),
  ])
  .openapi("PolicyRequest");

const evaluateBody = z
  .object({ request: requestSchema, project_id: z.uuid().optional() })
  .openapi("EvaluatePolicy");

const decisionSchema = z
  .object({
    allow: z.boolean(),
    /** Which rule refused it, when one did. */
    rule: z.string().nullable(),
    reason: z.string().nullable(),
  })
  .openapi("PolicyDecision");

const getRoute = createRoute({
  method: "get",
  path: "/api/workspaces/{ws}/policy",
  tags: ["policy"],
  summary: "What may happen in this workspace",
  middleware: [requireUser] as const,
  security: SESSION_OR_BEARER,
  request: { params: workspaceParam },
  responses: {
    200: { description: "The policy", content: { "application/json": { schema: policySchema } } },
    ...errorResponses(403, 404),
  },
});

const putRoute = createRoute({
  method: "put",
  path: "/api/workspaces/{ws}/policy",
  tags: ["policy"],
  summary: "Write the workspace's policy",
  middleware: [requireUser] as const,
  security: SESSION_OR_BEARER,
  request: {
    params: workspaceParam,
    body: { content: { "application/json": { schema: writeBody } } },
  },
  responses: {
    200: { description: "The policy", content: { "application/json": { schema: policySchema } } },
    ...errorResponses(403, 404, 422),
  },
});

const getProjectRoute = createRoute({
  method: "get",
  path: "/api/workspaces/{ws}/projects/{project}/policy",
  tags: ["policy"],
  summary: "What may happen in this project",
  middleware: [requireUser] as const,
  security: SESSION_OR_BEARER,
  request: { params: projectParam },
  responses: {
    200: { description: "The policy", content: { "application/json": { schema: policySchema } } },
    ...errorResponses(403, 404),
  },
});

const putProjectRoute = createRoute({
  method: "put",
  path: "/api/workspaces/{ws}/projects/{project}/policy",
  tags: ["policy"],
  summary: "Write the project's policy",
  middleware: [requireUser] as const,
  security: SESSION_OR_BEARER,
  request: {
    params: projectParam,
    body: { content: { "application/json": { schema: writeBody } } },
  },
  responses: {
    200: { description: "The policy", content: { "application/json": { schema: policySchema } } },
    ...errorResponses(403, 404, 422),
  },
});

const evaluateRoute = createRoute({
  method: "post",
  path: "/api/workspaces/{ws}/policy/evaluate",
  tags: ["policy"],
  summary: "Would this be allowed? (a dry run: nothing happens)",
  middleware: [requireUser] as const,
  security: SESSION_OR_BEARER,
  request: {
    params: workspaceParam,
    body: { content: { "application/json": { schema: evaluateBody } } },
  },
  responses: {
    200: { description: "The answer", content: { "application/json": { schema: decisionSchema } } },
    ...errorResponses(403, 404, 422),
  },
});

export function registerPolicy(app: OpenAPIHono<AppEnv>, deps: Deps): void {
  const projectOf = async (ws: string, keyOrId: string) => {
    const project = await getProject(deps.db.db, ws, keyOrId);
    if (!project) throw PerchError.notFound("project");
    return project;
  };

  /** What a document says, by the names it has. One that will not parse says nothing. */
  const rulesOf = (yaml: string): Policy => {
    try {
      return parsePolicy(yaml);
    } catch {
      return {};
    }
  };

  const workspaceView = async (ws: string, userId: string) => {
    const { yaml, notes } = await deps.policy.documentFor({ workspaceId: ws }, userId);
    const rules: Record<string, unknown> = rulesOf(yaml);
    return { yaml, rules, effective: rules, notes };
  };

  const projectView = async (ws: string, projectId: string, userId: string) => {
    const { yaml, notes } = await deps.policy.documentFor({ workspaceId: ws, projectId }, userId);
    const above = await deps.policy.documentFor({ workspaceId: ws }, userId);
    const effective = mergePolicies(rulesOf(above.yaml), rulesOf(yaml));
    return { yaml, rules: rulesOf(yaml), effective, notes };
  };

  app.openapi(getRoute, async (c) => {
    const { ws } = c.req.valid("param");
    await authorize(c, deps, "workspace.read", { type: "workspace", id: ws });
    return c.json(await workspaceView(ws, currentUser(c).id), 200);
  });

  app.openapi(putRoute, async (c) => {
    const { ws } = c.req.valid("param");
    const { yaml } = c.req.valid("json");
    await authorize(c, deps, "workspace.update", { type: "workspace", id: ws });
    const { id } = currentUser(c);
    await deps.policy.write({ workspaceId: ws }, yaml, id, actorOf(c));
    return c.json(await workspaceView(ws, id), 200);
  });

  app.openapi(getProjectRoute, async (c) => {
    const { ws, project: key } = c.req.valid("param");
    await authorize(c, deps, "projects.read", { type: "workspace", id: ws });
    const project = await projectOf(ws, key);
    return c.json(await projectView(ws, project.id, currentUser(c).id), 200);
  });

  app.openapi(putProjectRoute, async (c) => {
    const { ws, project: key } = c.req.valid("param");
    const { yaml } = c.req.valid("json");
    // What holds everybody in a project is set by who may set what holds the workspace (ADR-0227).
    await authorize(c, deps, "workspace.update", { type: "workspace", id: ws });
    const project = await projectOf(ws, key);
    const { id } = currentUser(c);
    await deps.policy.write({ workspaceId: ws, projectId: project.id }, yaml, id, actorOf(c));
    return c.json(await projectView(ws, project.id, id), 200);
  });

  app.openapi(evaluateRoute, async (c) => {
    const { ws } = c.req.valid("param");
    const { request, project_id } = c.req.valid("json");
    const { role } = await authorize(c, deps, "workspace.read", { type: "workspace", id: ws });
    const project = project_id ? await projectOf(ws, project_id) : undefined;
    const channel =
      "channel" in request && request.channel
        ? await findChannelByName(deps.db.db, ws, request.channel)
        : null;
    const asked: PolicyRequest =
      request.kind === "deploy"
        ? { ...request, admin: role !== "member" }
        : { ...request, ...(channel ? { channelId: channel.id } : {}) };
    const decision = await deps.policy.evaluate(
      { workspaceId: ws, ...(project ? { project } : {}) },
      asked,
    );
    return c.json(
      decision.allow
        ? { allow: true, rule: null, reason: null }
        : { allow: false, rule: decision.rule, reason: decision.reason },
      200,
    );
  });
}
