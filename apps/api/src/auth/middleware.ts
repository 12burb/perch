/**
 * Request authentication (spec §7.1): a session cookie (web) or `Authorization: Bearer <api token>`
 * (SDKs, the MCP server). Sets the current user on the context; `requireUser` guards routes.
 */
import type { MiddlewareHandler } from "hono";
import type { AppEnv, Deps } from "../context.ts";
import { PerchError } from "../errors.ts";
import { findUserById } from "../repos/users.ts";
import { resolveApiToken } from "../services/tokens.ts";
import { profileOf } from "../services/users.ts";

export function authenticate(
  deps: Pick<Deps, "db" | "auth">,
  /**
   * On a preview's address a bearer that is no token of Perch's is the previewed app's own. It says
   * nothing about who is looking, and the session beside it still does (ADR-0209).
   */
  options: { appBearer?: boolean } = {},
): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const header = c.req.header("authorization");
    const token = header?.startsWith("Bearer ") ? header.slice("Bearer ".length).trim() : null;
    if (token !== null && (token.startsWith("pat_") || !options.appBearer)) {
      if (token.startsWith("pat_")) {
        const resolved = await resolveApiToken(deps.db.db, token);
        if (resolved) {
          const user = await findUserById(deps.db.db, resolved.userId);
          if (user) {
            c.set("user", user);
            c.set("userId", user.id);
            c.set("authKind", "token");
            c.set("credential", {
              kind: "token",
              id: resolved.id,
              expiresAt: resolved.expiresAt,
            });
            c.set("tokenScopes", resolved.scopes);
            if (resolved.workspaceId) c.set("tokenWorkspaceId", resolved.workspaceId);
          }
        }
      }
      return next();
    }
    const session = await deps.auth.api.getSession({ headers: c.req.raw.headers });
    if (session) {
      const { id: authUserId, email, name } = session.user;
      const user = await profileOf(deps.db.db, { authUserId, email, name });
      if (user) {
        c.set("user", user);
        c.set("userId", user.id);
        c.set("authKind", "session");
        c.set("credential", { kind: "session", id: session.session.id });
      }
    }
    return next();
  };
}

/** Routes that need a signed-in user. Unauthenticated calls get the §7.8 forbidden shape. */
export const requireUser: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (!c.get("user")) {
    throw PerchError.forbidden("authentication required", { reason: "unauthenticated" });
  }
  await next();
};

export function currentUser(c: { get: (key: "user") => AppEnv["Variables"]["user"] }) {
  const user = c.get("user");
  if (!user) throw PerchError.forbidden("authentication required", { reason: "unauthenticated" });
  return user;
}
