/**
 * Outbound webhooks over REST (spec §7.1 `.../webhooks/outbound`; ADR-0221): where a workspace's
 * events are posted. An admin's, like the inbound ones, because it is the workspace's news that leaves.
 */
import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { OutboundWebhook } from "@perch/db";
import { actorOf, authorize } from "../auth/authorize.ts";
import { currentUser, requireUser } from "../auth/middleware.ts";
import type { AppEnv, Deps } from "../context.ts";
import { PerchError } from "../errors.ts";
import { OUTBOUND_EVENTS } from "../services/outbound-webhooks.ts";
import { errorResponses, SESSION_OR_BEARER } from "./shared.ts";

const wsParam = z.object({ ws: z.uuid() });
const oneParam = wsParam.extend({ id: z.uuid() });

const webhookSchema = z
  .object({
    id: z.uuid(),
    url: z.string(),
    events: z.array(z.string()),
    /** Off when somebody switched it off, or when Perch did after it stopped answering. */
    enabled: z.boolean(),
    last_delivery_at: z.string().nullable(),
    /** What went wrong last, when nothing has arrived since. */
    last_error: z.string().nullable(),
    created_at: z.string(),
  })
  .openapi("OutboundWebhook");

function view(row: OutboundWebhook) {
  return {
    id: row.id,
    url: row.url,
    events: row.events,
    enabled: row.enabled,
    last_delivery_at: row.lastDeliveryAt?.toISOString() ?? null,
    last_error: row.lastError,
    created_at: row.createdAt.toISOString(),
  };
}

const listRoute = createRoute({
  method: "get",
  path: "/api/workspaces/{ws}/webhooks/outbound",
  tags: ["connections"],
  summary: "Where this workspace's events are posted",
  middleware: [requireUser] as const,
  security: SESSION_OR_BEARER,
  request: { params: wsParam },
  responses: {
    200: {
      description: "The endpoints",
      content: { "application/json": { schema: z.object({ webhooks: z.array(webhookSchema) }) } },
    },
    ...errorResponses(403, 404),
  },
});

const createRouteDef = createRoute({
  method: "post",
  path: "/api/workspaces/{ws}/webhooks/outbound",
  tags: ["connections"],
  summary: "Post events to an address; the secret they are signed with is shown exactly once",
  middleware: [requireUser] as const,
  security: SESSION_OR_BEARER,
  request: {
    params: wsParam,
    body: {
      content: {
        "application/json": {
          schema: z
            .object({
              url: z.url({ protocol: /^https?$/ }).max(2_000),
              events: z.array(z.enum(OUTBOUND_EVENTS)).min(1).max(OUTBOUND_EVENTS.length),
            })
            .openapi("CreateOutboundWebhook"),
        },
      },
    },
  },
  responses: {
    201: {
      description: "The endpoint, and its secret",
      content: {
        "application/json": { schema: z.object({ webhook: webhookSchema, secret: z.string() }) },
      },
    },
    ...errorResponses(403, 404, 409, 422),
  },
});

const patchRoute = createRoute({
  method: "patch",
  path: "/api/workspaces/{ws}/webhooks/outbound/{id}",
  tags: ["connections"],
  summary: "Switch an endpoint off, or on again",
  middleware: [requireUser] as const,
  security: SESSION_OR_BEARER,
  request: {
    params: oneParam,
    body: {
      content: {
        "application/json": {
          schema: z.object({ enabled: z.boolean() }).openapi("PatchOutboundWebhook"),
        },
      },
    },
  },
  responses: {
    200: {
      description: "The endpoint",
      content: { "application/json": { schema: webhookSchema } },
    },
    ...errorResponses(403, 404, 422),
  },
});

const deleteRoute = createRoute({
  method: "delete",
  path: "/api/workspaces/{ws}/webhooks/outbound/{id}",
  tags: ["connections"],
  summary: "Stop posting to an address",
  middleware: [requireUser] as const,
  security: SESSION_OR_BEARER,
  request: { params: oneParam },
  responses: { 204: { description: "Gone" }, ...errorResponses(403, 404) },
});

export function registerOutboundWebhooks(app: OpenAPIHono<AppEnv>, deps: Deps): void {
  app.openapi(listRoute, async (c) => {
    const { ws } = c.req.valid("param");
    await authorize(c, deps, "connections.admin", { type: "workspace", id: ws });
    return c.json({ webhooks: (await deps.outboundWebhooks.list(ws)).map(view) }, 200);
  });

  app.openapi(createRouteDef, async (c) => {
    const { ws } = c.req.valid("param");
    const { url, events } = c.req.valid("json");
    await authorize(c, deps, "connections.admin", { type: "workspace", id: ws });
    const { webhook, secret } = await deps.outboundWebhooks.create({
      workspaceId: ws,
      url,
      events,
      createdBy: currentUser(c).id,
      by: actorOf(c),
    });
    return c.json({ webhook: view(webhook), secret }, 201);
  });

  app.openapi(patchRoute, async (c) => {
    const { ws, id } = c.req.valid("param");
    const { enabled } = c.req.valid("json");
    await authorize(c, deps, "connections.admin", { type: "workspace", id: ws });
    const row = await deps.outboundWebhooks.setEnabled(ws, id, enabled, actorOf(c));
    if (!row) throw PerchError.notFound("webhook");
    return c.json(view(row), 200);
  });

  app.openapi(deleteRoute, async (c) => {
    const { ws, id } = c.req.valid("param");
    await authorize(c, deps, "connections.admin", { type: "workspace", id: ws });
    if (!(await deps.outboundWebhooks.remove(ws, id, actorOf(c)))) {
      throw PerchError.notFound("webhook");
    }
    return c.body(null, 204);
  });
}
