/**
 * What a failed query may say of itself (spec §1.6). drizzle puts the bound values into the error's
 * message, its stack and a field beside them, and the values are whatever was being written or
 * looked up: a session's token, a password-reset token, somebody's message. The statement carries
 * placeholders where they were and the driver says what went wrong, so those two are what is told;
 * the values never are. Everything that logs, prints or keeps an error's text goes through here.
 */

/** drizzle's DrizzleQueryError, by its shape: the driver's own error carries the same two fields. */
export type QueryError = Error & { query: string; params: unknown[] };

export function isQueryError(error: unknown): error is QueryError {
  if (!(error instanceof Error)) return false;
  const fields = error as { query?: unknown; params?: unknown };
  return typeof fields.query === "string" && Array.isArray(fields.params);
}

/** Whether Postgres said it: an error with a severity and an SQLSTATE. */
export function isDatabaseError(error: unknown): error is Error & { code: string } {
  if (!(error instanceof Error)) return false;
  const fields = error as { code?: unknown; severity?: unknown };
  return (
    typeof fields.severity === "string" &&
    typeof fields.code === "string" &&
    /^[0-9A-Z]{5}$/.test(fields.code)
  );
}

const STATEMENT = "Failed query: ";
const VALUES = "\nparams: ";

/** The values as drizzle's message has them, for whoever has the error to take them out of a text. */
export function quotedParams(error: QueryError): string {
  return `${VALUES.trim()} ${error.params}`;
}

/**
 * A text that may quote a failed query, without its values. They are the last thing in drizzle's
 * message and can hold anything, line breaks included, so whatever follows them goes too.
 */
export function withoutParams(text: string): string {
  const statement = text.indexOf(STATEMENT);
  if (statement < 0) return text;
  const values = text.indexOf(VALUES, statement);
  return values < 0 ? text : text.slice(0, values);
}

/** How much of a statement is worth repeating to a person: which one it was, not all of it. */
const STATEMENT_LENGTH = 200;

/** An error in one line for a person or a column: for a failed query the reason, then the statement. */
export function errorText(error: unknown): string {
  if (!isQueryError(error)) {
    return withoutParams(error instanceof Error ? error.message : String(error));
  }
  let why = error.cause instanceof Error ? errorText(error.cause) : "the query failed";
  // `invalid input syntax for type uuid: "…"`: the reason quotes the value that was refused.
  for (const value of error.params) why = why.replaceAll(`"${value}"`, "a value");
  if (!error.message.startsWith(STATEMENT)) return withoutParams(error.message);
  const statement = error.query.replace(/\s+/g, " ").trim();
  const shown =
    statement.length > STATEMENT_LENGTH ? `${statement.slice(0, STATEMENT_LENGTH)}…` : statement;
  return `${why} (${shown})`;
}
