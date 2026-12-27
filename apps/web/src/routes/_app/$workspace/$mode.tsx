import { Avatar, Badge, type RailMode, t } from "@perch/ui";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, notFound, redirect, useSearch } from "@tanstack/react-router";
import { lazy, Suspense } from "react";
import { ChannelsMain } from "../../../chat/channels.tsx";
import { SearchMain } from "../../../chat/search.tsx";
import { projectOfSession } from "../../../code/links.ts";
import { ProjectsMain } from "../../../code/projects.tsx";
import { type InboxFilter, InboxMain, isFilter } from "../../../inbox/inbox.tsx";
import { membersQuery } from "../../../lib/queries.ts";
import { usePresence } from "../../../lib/ws.ts";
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
          <HomeMain workspaceId={workspace.id} />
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

/** Home also shows the people in the workspace, with live presence (task 0.10). */
function HomeMain(props: { workspaceId: string }) {
  const members = useQuery(membersQuery(props.workspaceId)).data ?? [];
  const presence = usePresence(props.workspaceId);
  const online = [...presence.values()].filter((status) => status === "online").length;
  return (
    <section aria-labelledby="members-heading" className="border-b border-border p-4">
      <div className="mb-2 flex items-center gap-2">
        <h2 id="members-heading" className="text-md font-semibold">
          {t("shell.home.members")}
        </h2>
        <span className="text-sm text-fg-muted" data-testid="online-count" aria-live="polite">
          {t("home.online", { count: online })}
        </span>
      </div>
      <ul aria-label={t("shell.home.members")} className="flex flex-wrap gap-2">
        {members.map((member) => {
          const status = presence.get(member.user_id);
          return (
            <li
              key={member.user_id}
              className="flex items-center gap-2 rounded border border-border px-2 py-1"
            >
              <span className="relative">
                <Avatar name={member.name} size="sm" />
                <span
                  aria-hidden="true"
                  className={`absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full border border-surface ${status === "online" ? "bg-success" : status === "away" ? "bg-warning" : "bg-fg-subtle"}`}
                />
              </span>
              <span className="text-sm">{member.name}</span>
              <Badge>{t(`home.role.${member.role}`)}</Badge>
              <span className="sr-only">{t(`home.presence.${status ?? "offline"}`)}</span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
