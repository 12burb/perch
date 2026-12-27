/**
 * Why a Perch did not start, for the person who started it: the api and supervisor containers, `perch`
 * and the desktop app all say it in a sentence. A stack trace says it to whoever wrote the code, and
 * is kept for what is a fault of the code.
 */
import { errorText, NewerDatabase, withoutParams } from "@perch/db";
import { EnvError } from "./env.ts";
import { PortTaken } from "./server.ts";

/** Postgres's own refusals: the login, the database that is not there, no room, shutting down. */
const POSTGRES = /^(28|3D|53|57)/;

/** The sentence, or null when nobody but a developer could do anything about it. */
export function whyNotStarted(error: unknown): string | null {
  // Drizzle's errors quote the query and have what the driver said as their cause.
  for (let one = error; one instanceof Error; one = one.cause) {
    if (one instanceof EnvError || one instanceof NewerDatabase || one instanceof PortTaken) {
      return one.message;
    }
    const code = String((one as NodeJS.ErrnoException).code ?? "");
    if (/^E[A-Z]+$/.test(code) || (one.name === "PostgresError" && POSTGRES.test(code))) {
      return one.message || code;
    }
  }
  return null;
}

/** A fault of the code as it is printed: with its stack, and without what a query was given (ADR-0224). */
export function faultOf(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const stack = error.stack ?? "";
  const at = stack.lastIndexOf(error.message);
  const frames = at < 0 ? `\n${withoutParams(stack)}` : stack.slice(at + error.message.length);
  return `${error.name}: ${errorText(error)}${frames}`;
}
