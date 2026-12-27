/**
 * The people in the workspace, in Home, with who is here right now (task 0.10; ADR-0215). There may
 * be as many as the instance has accounts, so the list renders its window.
 */
import "@perch/ui/i18n/chat";
import { Avatar, Badge, t } from "@perch/ui";
import { VirtualList } from "@perch/ui/virtual-list";
import { useQuery } from "@tanstack/react-query";
import { NotLoaded } from "../components/not-loaded.tsx";
import { membersQuery } from "../lib/queries.ts";
import { usePresence } from "../lib/ws.ts";

const DOT = { online: "bg-success", away: "bg-warning", offline: "bg-fg-subtle" };

export function HomePeople(props: { workspaceId: string }) {
  const members = useQuery(membersQuery(props.workspaceId));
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
      {members.data ? (
        <VirtualList
          rows={members.data}
          label={t("shell.home.members")}
          keyOf={(member) => member.user_id}
          estimateSize={36}
          readOnly
          className="max-h-60"
        >
          {(member) => {
            const status = presence.get(member.user_id) ?? "offline";
            return (
              <div className="flex min-h-9 items-center gap-2 px-1">
                <span className="relative shrink-0">
                  <Avatar name={member.name} size="sm" />
                  <span
                    aria-hidden="true"
                    className={`absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full border border-surface ${DOT[status]}`}
                  />
                </span>
                <span className="min-w-0 truncate text-sm">{member.name}</span>
                <Badge>{t(`home.role.${member.role}`)}</Badge>
                <span className="sr-only">{t(`home.presence.${status}`)}</span>
              </div>
            );
          }}
        </VirtualList>
      ) : members.isError ? (
        <NotLoaded
          what={t("chat.peopleNotRead")}
          className="py-2"
          onRetry={() => void members.refetch()}
        />
      ) : (
        <p className="text-sm text-fg-subtle">{t("common.loading")}</p>
      )}
    </section>
  );
}
