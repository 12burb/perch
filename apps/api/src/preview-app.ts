/**
 * What the preview listener serves (ADR-0197): path-mode previews, and nothing else of Perch. A
 * previewed page is somebody's program running in the viewer's browser, and an origin is what a
 * browser keeps programs apart by, so this is a second port and no route here answers for the first
 * one's: no `/api`, no sign-in, no web app, whatever the Host says.
 */
import { Hono } from "hono";
import { clientAddress, ProxyTrust, previewHostGuard } from "./auth/edge.ts";
import type { AppEnv, Deps } from "./context.ts";
import { errorHandler, PerchError } from "./errors.ts";
import { requestLogger } from "./logging.ts";
import { registerPathPreviews } from "./routes/preview.ts";
import type { WsServer } from "./ws/server.ts";

export function createPreviewApp(deps: Deps, ws?: WsServer): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  // The same edge as Perch's own listener (ADR-0172): one log line that never holds a token, the
  // names this instance answers to, and whose address a request came from.
  app.use("*", requestLogger(deps.log));
  app.use(
    "*",
    previewHostGuard(deps.env, () => deps.previews.origin),
  );
  app.use("*", clientAddress(new ProxyTrust(deps.env.trustedProxies)));
  app.onError(errorHandler);
  app.notFound((c) => {
    const error = PerchError.notFound("preview", { path: c.req.path });
    return c.json(error.toBody(c.get("requestId") ?? "unknown"), 404);
  });
  registerPathPreviews(app, deps, ws);
  return app;
}
