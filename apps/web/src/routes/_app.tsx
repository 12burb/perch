import { t } from "@perch/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Outlet, useParams } from "@tanstack/react-router";
import { useEffect } from "react";
import { enter } from "../lib/enter.ts";
import { meQuery, workspacesQuery } from "../lib/queries.ts";
import { getSocket, refetchOnResync } from "../lib/ws.ts";
import { AppShell } from "../shell/app-shell.tsx";
import { PushToasts } from "../shell/push-toasts.tsx";

/** Everything behind sign-in renders inside the shell; the workspace comes from the URL when present. */
export const Route = createFileRoute("/_app")({
  beforeLoad: ({ context, location }) => enter(context.queryClient, location),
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
  if (!me) return <p className="p-4">{t("common.loading")}</p>;
  return (
    <AppShell me={me} workspace={workspace}>
      <Outlet />
      <PushToasts />
    </AppShell>
  );
}
