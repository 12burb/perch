import type { QueryClient } from "@tanstack/react-query";
import { redirect } from "@tanstack/react-router";
import { authClient } from "./auth-client.ts";
import { instanceQuery, type Me, type MyWorkspace, meQuery, workspacesQuery } from "./queries.ts";
import { signInFirst } from "./redirect.ts";

const askPerch = () => authClient.getSession();

/**
 * Whether somebody is signed in, which only Perch can say. It throws when nobody said: a proxy's 502
 * while the api restarts, a 429 or no network is not "no".
 */
export async function signedIn(ask = askPerch): Promise<boolean> {
  const { data, error } = await ask();
  if (error) throw new Error(`whether you are signed in is not known (${error.status})`);
  return data !== null;
}

/**
 * What every page behind sign-in asks before it is shown. A tab that already knows who it belongs
 * to goes on when Perch does not answer: its pages say for themselves what they could not load.
 */
export async function enter(
  queryClient: QueryClient,
  location: { pathname: string; searchStr: string },
  ask = askPerch,
): Promise<{ me: Me; workspaces: MyWorkspace[] }> {
  const instance = await queryClient.ensureQueryData(instanceQuery);
  if (!instance.setup_complete) throw redirect({ to: "/setup" });
  const inside = await signedIn(ask).catch((error: unknown) => {
    const known = queryClient.getQueryData(meQuery.queryKey) !== undefined;
    if (known && queryClient.getQueryData(workspacesQuery.queryKey) !== undefined) return true;
    throw error;
  });
  if (!inside) throw redirect(signInFirst(location));
  const [me, workspaces] = await Promise.all([
    queryClient.ensureQueryData(meQuery),
    queryClient.ensureQueryData(workspacesQuery),
  ]);
  return { me, workspaces };
}
