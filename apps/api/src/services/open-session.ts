/** Opening a session with its first turn, as REST and Perch's own MCP server both do it. */
import type { CodingSession, Db } from "@perch/db";
import type { Logger } from "pino";
import { PerchError } from "../errors.ts";
import { codebaseContextFor, type RepoIndexService } from "./repo-index.ts";
import type { SessionService } from "./sessions.ts";

export async function openSession(
  deps: { db: Db; sessions: SessionService; repoIndex: RepoIndexService; log: Logger },
  input: Parameters<SessionService["create"]>[0],
  prompt: string | undefined,
): Promise<CodingSession> {
  const { sessions } = deps;
  const { userId, by } = input;
  const session = await sessions.create(input);
  if (!prompt) return session;
  try {
    // A first turn is a turn: `@codebase` in it reaches the engine the same way (task 2.17).
    const context = await codebaseContextFor(deps, session, userId, prompt);
    const turn = { text: prompt };
    const sent = await sessions.sendTurn(session, userId, turn, {
      by,
      ...(context ? { context } : {}),
    });
    return sent.session;
  } catch (error) {
    // The session exists; a first turn that could not start is on it as an error.
    if (!(error instanceof PerchError)) throw error;
    return (await sessions.get(session.id)) ?? session;
  }
}
