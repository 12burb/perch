/**
 * Whose session it is, and whom its engine runs as (ADR-0196).
 *
 * An engine runs with somebody's uid, home, CLI logins and connections. Whoever can make it act can
 * act as that person, so making it act is the owner's alone; everybody else in the workspace reads
 * the transcript, stops a round, and forks to continue as themselves.
 */
import type { CodingSession } from "@perch/db";
import type { RunnerLink } from "@perch/events";
import { PerchError } from "../errors.ts";

/** Refuses everybody but the session's owner: a turn, an answer, a restore, a change of settings. */
export function requireSessionOwner(session: Pick<CodingSession, "userId">, userId: string): void {
  if (session.userId === userId) return;
  throw PerchError.forbidden(
    "only the person whose session this is may do that; to go on as yourself, fork it (and stop its round first, if one is running)",
    { reason: "session_owner", owner_id: session.userId },
  );
}

/**
 * Whom a session is on its runner. A bot's session is asked for by whoever is in the thread, so on
 * a hosted runner, where every id gets a uid and a home of its own (ADR-0171), it runs as the bot:
 * no person's files, logins or personal connections are there to be asked for. A runner on
 * somebody's own machine serves only that person, so there it runs as the bot's owner, and only the
 * owner answers its prompts.
 */
export function runsAs(
  session: { userId: string; botId?: string | null | undefined },
  link: RunnerLink,
): string {
  return session.botId && link.info.kind === "hosted" ? session.botId : session.userId;
}
