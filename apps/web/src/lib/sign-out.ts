import { forgetDrafts } from "@perch/ui/composer";
import { endSession } from "./end-session.ts";
import { startFresh } from "./fresh-start.ts";
import { releaseForSignOut } from "./push.ts";
import { forgetWorkspace } from "./workspace.ts";
import { resetSocket } from "./ws.ts";

/**
 * Signs this person out here, and leaves nothing of theirs for whoever is next in this browser: not
 * their notifications, not the socket, not what they had half written. `forget` drops what the page
 * holds. When Perch does not say that the session has ended, the next page says that instead of
 * looking like the end of it (ADR-0215): the cookie still opens everything.
 */
export async function signOutHere(
  userId: string,
  forget: () => void,
  deps = { release: releaseForSignOut, hangUp: resetSocket, end: endSession, go: startFresh },
): Promise<void> {
  // While the session still works: this device stops receiving this person's notifications.
  await deps.release();
  deps.hangUp();
  forgetWorkspace();
  const ended = await deps.end();
  forget();
  forgetDrafts(userId);
  deps.go(ended ? "/sign-in" : "/sign-in?still=in", "replace");
}
