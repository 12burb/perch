/**
 * How long a connection may say nothing. Bun ends one after ten seconds unless it is told otherwise,
 * and a request is as quiet as its answer is slow: a dev server compiling its first page, a model
 * thinking, an event stream with nothing to say.
 */
import type { Server } from "bun";
import type { Context } from "hono";

/** For every request on both listeners: the longest Bun takes, in seconds. */
export const IDLE_TIMEOUT_S = 255;

/**
 * Lets this one request be quiet for as long as it likes. For an answer that somebody else gives in
 * their own time, and only once the caller is known to be let in: a connection nobody ends is
 * otherwise a stranger's to hold.
 */
export function mayStayQuiet(c: Context): void {
  const server = serverOf(c);
  if (server) server.timeout(c.req.raw, 0);
}

/** The Bun server a request came in on, which is what Hono has for its environment; none in a test. */
export function serverOf(c: Context): Server<unknown> | undefined {
  const env = c.env as { server?: unknown } | undefined;
  const server = (env?.server ?? env) as Partial<Server<unknown>> | undefined;
  return typeof server?.timeout === "function" ? (server as Server<unknown>) : undefined;
}
