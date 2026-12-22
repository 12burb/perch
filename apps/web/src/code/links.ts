/**
 * Where a link into Code mode leads. Perch writes these links in several places — a session's card,
 * an unfurl, a work item's "Open session", an inbox row — and a link outlives the code that wrote
 * it (it sits in a message, or in somebody's inbox), so Code mode reads every shape there is: a
 * project by its key or by its id, and a session with no project named at all.
 */
import type { QueryClient } from "@tanstack/react-query";
import { sessionQuery } from "../lib/queries.ts";

/** The project a URL names: by its key, which is what the app writes, or by its id. */
export function projectNamed<T extends { id: string; key: string }>(
  projects: readonly T[] | undefined,
  name: string | undefined,
): T | undefined {
  if (!name) return undefined;
  return (
    projects?.find((project) => project.key === name) ??
    projects?.find((project) => project.id === name)
  );
}

/**
 * `/code?session=<id>` — an inbox row for a permission knows the session and not its project. The
 * answer is the project the session is in, or null when the link names no session this person can
 * open, which leaves them on the list of projects.
 */
export async function projectOfSession(
  queryClient: QueryClient,
  search: unknown,
): Promise<{ project: string; session: string } | null> {
  const session = (search as { session?: unknown } | undefined)?.session;
  if (typeof session !== "string" || !session) return null;
  try {
    const found = await queryClient.ensureQueryData(sessionQuery(session));
    return { project: found.project_id, session };
  } catch {
    return null;
  }
}
