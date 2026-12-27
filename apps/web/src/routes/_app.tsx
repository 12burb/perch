import { t } from "@perch/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Outlet, redirect, useParams } from "@tanstack/react-router";
import { useEffect } from "react";
import { authClient } from "../lib/auth-client.ts";
import { instanceQuery, meQuery, workspacesQuery } from "../lib/queries.ts";
import { signInFirst } from "../lib/redirect.ts";
import { getSocket, refetchOnResync } from "../lib/ws.ts";
import { AppShell } from "../shell/app-shell.tsx";
import { PushToasts } from "../shell/push-toasts.tsx";

/** Everything behind sign-in renders inside the shell; the workspace comes from the URL when present. */
export const Route = createFileRoute("/_app")({
  beforeLoad: async ({ context, location }) => {
    const instance = await context.queryClient.ensureQueryData(instanceQuery);
    if (!instance.setup_complete) throw redirect({ to: "/setup" });
    const session = await authClient.getSession();
    if (!session.data) throw redirect(signInFirst(location));
    const [me, workspaces] = await Promise.all([
      context.queryClient.ensureQueryData(meQuery),
      context.queryClient.ensureQueryData(workspacesQuery),
    ]);
    return { me, workspaces };
  },
  component: AppLayout,
});

function AppLayout() {
  const params = useParams({ strict: false });
  const me = useQuery(meQuery).data;
  const workspaces = useQuery(workspacesQuery).data ?? [];
  const slug = "workspace" in params ? params.workspace : undefined;
  const workspace = workspaces.find((ws) => ws.slug === slug) ?? null;
  const queryClient = useQueryClient();
  useEffect(() => refetchOnResync(getSocket(), queryClient), [queryClient]);
  // What was said and had not arrived goes on being sent, whichever screen this is. A chunk of its
  // own: it has nothing to say to the first paint.
  const myId = me?.id;
  useEffect(() => {
    if (!myId) return;
    let close: (() => void) | null = null;
    let left = false;
    import("../chat/sending.ts").then(
      ({ openOutbox }) => {
        if (!left) close = openOutbox(myId);
      },
      () => {
        // Offline before it was ever loaded: the next page has it.
      },
    );
    return () => {
      left = true;
      close?.();
    };
  }, [myId]);
  if (!me) return <p className="p-4">{t("common.loading")}</p>;
  return (
    <AppShell me={me} workspace={workspace}>
      <Outlet />
      <PushToasts />
    </AppShell>
  );
}
