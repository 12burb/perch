import { type RailMode, t } from "@perch/ui";
import { createFileRoute, notFound, redirect, useSearch } from "@tanstack/react-router";
import { lazy, Suspense } from "react";
import { ChannelsMain } from "../../../chat/channels.tsx";
import { HomePeople } from "../../../chat/home-people.tsx";
import { SearchMain } from "../../../chat/search.tsx";
import { projectOfSession } from "../../../code/links.ts";
import { ProjectsMain } from "../../../code/projects.tsx";
import { type InboxFilter, InboxMain, isFilter } from "../../../inbox/inbox.tsx";
import { useAppShell } from "../../../shell/app-shell.tsx";
import { ModePage } from "../../../shell/mode-page.tsx";
import { WorkMain } from "../../../work/board.tsx";

const MODES: RailMode[] = ["home", "code", "work", "bots", "inbox", "search"];

/** On its own: its words are the settings page's, which no other mode needs. */
const BotsTab = lazy(async () => await import("../../../components/bots-tab.tsx"));

/** One route for the six rail tabs. */
export const Route = createFileRoute("/_app/$workspace/$mode")({
  beforeLoad: async ({ params, search, context }) => {
    if (!MODES.includes(params.mode as RailMode)) throw notFound();
    if (params.mode === "code") {
      const found = await projectOfSession(context.queryClient, search);
      if (found) {
        throw redirect({
          to: "/$workspace/code/$project",
          params: { workspace: params.workspace, project: found.project },
          search: { session: found.session },
          replace: true,
        });
      }
    }
    return { mode: params.mode as RailMode };
  },
  component: ModeRoute,
});

function ModeRoute() {
  const { mode } = Route.useRouteContext();
  const { shell, workspace, startMessage } = useAppShell();
  // The Inbox's four sections are the same queue asked for differently, and the ask is in the URL.
  const search = useSearch({ strict: false }) as { filter?: string };
  const filter: InboxFilter = isFilter(search.filter) ? search.filter : "needs-you";
  if (!workspace) return null;
  return (
    <ModePage title={t(`ui.mode.${mode}`)} subtitle={workspace.name} shell={shell}>
      {mode === "home" ? (
        <>
          <ChannelsMain
            workspaceId={workspace.id}
            workspaceSlug={workspace.slug}
            onNewMessage={startMessage}
          />
          <HomePeople workspaceId={workspace.id} />
        </>
      ) : null}
      {mode === "code" ? (
        <ProjectsMain
          workspaceId={workspace.id}
          workspaceSlug={workspace.slug}
          canAdmin={workspace.role !== "member"}
        />
      ) : null}
      {mode === "search" ? (
        <SearchMain workspaceId={workspace.id} workspaceSlug={workspace.slug} />
      ) : null}
      {mode === "inbox" ? <InboxMain filter={filter} /> : null}
      {mode === "work" ? (
        <WorkMain workspaceId={workspace.id} workspaceSlug={workspace.slug} />
      ) : null}
      {mode === "bots" ? (
        <Suspense fallback={<p className="p-4 text-sm text-fg-subtle">{t("common.loading")}</p>}>
          <BotsTab workspaceId={workspace.id} workspaceSlug={workspace.slug} />
        </Suspense>
      ) : null}
    </ModePage>
  );
}
