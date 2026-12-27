import { createFileRoute, redirect } from "@tanstack/react-router";
import { connectOutcome, returnedTo } from "../lib/connect-outcome.ts";
import { signedIn } from "../lib/enter.ts";
import { workspacesQuery } from "../lib/queries.ts";
import { signInFirst } from "../lib/redirect.ts";
import { rememberedWorkspace } from "../lib/workspace.ts";

/**
 * Where a provider sends somebody back (task 2.14). The api says how it went and which workspace it
 * was for; this route finds that workspace's address and carries the outcome to its Connections card.
 */
export const Route = createFileRoute("/connections")({
  validateSearch: connectOutcome,
  beforeLoad: async ({ context, search, location }) => {
    if (!(await signedIn())) throw redirect(signInFirst(location));
    const workspaces = await context.queryClient.ensureQueryData(workspacesQuery);
    const { workspace, ...outcome } = search;
    const target = returnedTo(workspaces, workspace, rememberedWorkspace());
    if (!target) throw redirect({ to: "/welcome" });
    throw redirect({
      to: "/$workspace/settings",
      params: { workspace: target.slug },
      search: outcome,
    });
  },
  component: () => null,
});
