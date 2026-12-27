import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { AppEnv, Deps } from "../context.ts";
import { ownOrigins } from "../env.ts";
import { demoDepsFrom, seedDemo } from "../services/demo.ts";
import { completeSetup } from "../services/setup.ts";
import { projectDeps } from "./projects.ts";
import { errorResponses } from "./shared.ts";

const setupBodySchema = z
  .object({
    admin: z.object({
      name: z.string().trim().min(1).max(80),
      email: z.email(),
      // What better-auth takes: a longer one would be refused after it had been accepted here.
      password: z.string().min(10).max(128),
    }),
    workspace: z.object({ name: z.string().trim().min(1).max(80) }),
    public_url: z.url(),
    telemetry: z.boolean().default(false),
  })
  .openapi("SetupRequest");

const setupRoute = createRoute({
  method: "post",
  path: "/api/setup",
  tags: ["system"],
  summary:
    "Complete first-run setup: the admin account, the first workspace, the public URL, telemetry",
  request: { body: { content: { "application/json": { schema: setupBodySchema } } } },
  responses: {
    201: {
      description: "Setup complete; the admin is signed in (session cookie)",
      content: {
        "application/json": {
          schema: z
            .object({ user_id: z.uuid(), workspace_slug: z.string() })
            .openapi("SetupResult"),
        },
      },
    },
    ...errorResponses(409, 422),
  },
});

export function registerSetup(app: OpenAPIHono<AppEnv>, deps: Deps): void {
  app.openapi(setupRoute, async (c) => {
    const body = c.req.valid("json");
    const result = await completeSetup(
      { db: deps.db.db, bus: deps.bus, auth: deps.auth, publicUrl: deps.env.publicUrl },
      {
        admin: body.admin,
        workspace: body.workspace,
        // The wizard was opened at this machine's other name: that is this instance all the same.
        publicUrl: ownOrigins(deps.env).includes(body.public_url.replace(/\/$/, ""))
          ? deps.env.publicUrl
          : body.public_url,
        telemetry: body.telemetry,
      },
    );
    // The demo workspace (spec §4 first run, PERCH_DEMO_WORKSPACE): channels, bots and a project
    // from a starter stack. It waits for a runner, so it runs behind the response rather than in
    // front of it — a wizard that hangs for two minutes is a worse first run than an empty one.
    if (deps.env.demoWorkspace) {
      void seedDemo(demoDepsFrom(projectDeps(deps), deps.bots), {
        workspaceId: result.workspaceId,
        userId: result.userId,
        by: { actor: { type: "user", id: result.userId }, meta: {} },
      }).catch((error: unknown) => {
        deps.log.warn({ err: error }, "seeding the demo workspace failed");
      });
    }
    c.set("userId", result.userId);
    for (const cookie of result.headers.getSetCookie())
      c.header("set-cookie", cookie, { append: true });
    return c.json({ user_id: result.userId, workspace_slug: result.workspaceSlug }, 201);
  });
}
