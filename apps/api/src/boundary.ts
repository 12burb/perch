/**
 * What a request has to be before a handler sees it: what its route's schema says, and text Postgres
 * can keep. A `text` or `jsonb` column takes no zero byte, so one in a title or a message would be an
 * error of the database's, a 500 that names nothing. It is refused here, for every route that has a
 * schema, with the name of the field.
 */
import type { Context } from "hono";
import type { ZodError } from "zod";
import type { AppEnv } from "./context.ts";
import { fromZodError, PerchError } from "./errors.ts";

type Checked = { target?: string } & (
  | { success: true; data: unknown }
  | { success: false; error: ZodError }
);

/** What somebody looks for in a query is made findable instead (`lookedFor`): nothing is kept of it. */
const LOOKED_FOR: ReadonlySet<string> = new Set(["q", "glob"]);

/** Where in a value there is a zero byte: `blocks.0.text`. Null when nowhere. */
export function zeroByteIn(value: unknown, at = ""): string | null {
  if (typeof value === "string") return value.includes("\0") ? at : null;
  if (typeof value !== "object" || value === null || value instanceof Blob) return null;
  for (const [key, one] of Object.entries(value)) {
    const path = at ? `${at}.${key}` : key;
    const found = key.includes("\0") ? at || "a name" : zeroByteIn(one, path);
    if (found !== null) return found;
  }
  return null;
}

export function zeroByteError(field: string): PerchError {
  return PerchError.validation(
    `${field} has a zero byte in it, which is not text; take it out, or send the thing as a file`,
    { field, reason: "zero_byte" },
  );
}

/**
 * Where there is a rule of its own. A file of a project may hold any byte there is; one in an
 * environment variable is refused by the name of the variable, with what to do instead (`checkEnv`); and
 * a message is what somebody pasted or a bot's tool printed, and is said with the byte replaced, as half
 * an emoji is (`storable`).
 */
const OWN_RULE =
  /\/(projects\/[^/]+\/(fs\/write|env)|channels\/[^/]+\/messages|messages\/[^/]+(\/interactions)?|bot\/chat\.(postMessage|update))$/;

/** The api's `defaultHook`: what every route's schema has read goes by here. */
export function shapeAndText(result: Checked, c: Context<AppEnv>) {
  const error = result.success ? textError(result, c) : fromZodError(result.error, "request");
  return error ? c.json(error.toBody(c.get("requestId") ?? "unknown"), 422) : undefined;
}

function textError({ target, data }: { target?: string; data: unknown }, c: Context<AppEnv>) {
  if (target === "json" && OWN_RULE.test(c.req.path)) return null;
  const kept =
    target === "query" && typeof data === "object" && data !== null
      ? Object.fromEntries(Object.entries(data).filter(([key]) => !LOOKED_FOR.has(key)))
      : data;
  const field = zeroByteIn(kept);
  return field === null ? null : zeroByteError(field);
}
