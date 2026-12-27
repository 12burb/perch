import "@perch/ui/i18n/settings";
import { Badge, Button, t } from "@perch/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { api, RequestFailed, unwrap } from "../lib/api.ts";
import { shownRows } from "../lib/paged.ts";
import { type Member, membersQuery } from "../lib/queries.ts";
import { useConfirm } from "./confirm.tsx";
import { Loaded } from "./loaded.tsx";

export const ROLES = ["owner", "admin", "member"] as const;
export type Role = (typeof ROLES)[number];

function message(err: unknown): string {
  return err instanceof RequestFailed ? err.message : t("common.error");
}

export function MembersSection(props: {
  workspaceId: string;
  workspaceName: string;
  myId: string;
  myRole: Role;
}) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [error, setError] = useState<string | null>(null);
  const list = useQuery(membersQuery(props.workspaceId));
  const members = list.data ?? [];
  const { ask, question } = useConfirm();
  const [pages, setPages] = useState(1);
  const shown = shownRows(members, pages);
  const invalidate = () =>
    queryClient.invalidateQueries({ queryKey: ["workspace", props.workspaceId] });
  const changeRole = useMutation({
    mutationFn: async (input: { userId: string; role: Role }) =>
      unwrap(
        await api.PATCH("/api/workspaces/{ws}/members/{user}", {
          params: { path: { ws: props.workspaceId, user: input.userId } },
          body: { role: input.role },
        }),
      ),
    onSuccess: () => {
      setError(null);
      void invalidate();
    },
    onError: (err) => setError(message(err)),
  });
  const remove = useMutation({
    mutationFn: async (userId: string) => {
      const result = await api.DELETE("/api/workspaces/{ws}/members/{user}", {
        params: { path: { ws: props.workspaceId, user: userId } },
      });
      if (result.error) throw new RequestFailed(result.response.status, result.error);
      return userId;
    },
    onSuccess: async (userId) => {
      setError(null);
      if (userId === props.myId) {
        await queryClient.invalidateQueries({ queryKey: ["workspaces"] });
        await navigate({ to: "/" });
      } else {
        void invalidate();
      }
    },
    onError: (err) => setError(message(err)),
  });
  const canAdmin = props.myRole !== "member";
  const canTouch = (member: Member) =>
    canAdmin &&
    member.user_id !== props.myId &&
    (props.myRole === "owner" || member.role !== "owner");
  return (
    <section aria-labelledby="members-heading" className="flex flex-col gap-3">
      <h2 id="members-heading" className="text-md font-semibold">
        {t("shell.home.members")}
      </h2>
      {error ? (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      ) : null}
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          {/* Named, so a screen reader (and a test) can tell this table from the audit log's. */}
          <caption className="sr-only">{t("shell.home.members")}</caption>
          <thead>
            <tr className="text-left text-fg-muted">
              <th scope="col" className="py-1 pr-3 font-medium">
                {t("settings.memberName")}
              </th>
              <th scope="col" className="py-1 pr-3 font-medium">
                {t("auth.email")}
              </th>
              <th scope="col" className="py-1 pr-3 font-medium">
                {t("settings.role")}
              </th>
              <th scope="col" className="py-1 font-medium">
                <span className="sr-only">{t("settings.actions")}</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {shown.rows.map((member) => (
              <tr key={member.user_id} className="border-t border-border">
                <td className="py-2 pr-3">
                  {member.name} <span className="text-fg-muted">@{member.handle}</span>
                  {member.user_id === props.myId ? (
                    <Badge className="ml-2">{t("settings.you")}</Badge>
                  ) : null}
                </td>
                <td className="py-2 pr-3">{member.email}</td>
                <td className="py-2 pr-3">
                  {canTouch(member) ? (
                    <select
                      aria-label={t("settings.roleOf", { name: member.name })}
                      value={member.role}
                      onChange={(event) =>
                        changeRole.mutate({
                          userId: member.user_id,
                          role: event.target.value as Role,
                        })
                      }
                      className="h-8 rounded border border-border bg-surface px-2"
                    >
                      {ROLES.filter((role) => role !== "owner" || props.myRole === "owner").map(
                        (role) => (
                          <option key={role} value={role}>
                            {t(`home.role.${role}`)}
                          </option>
                        ),
                      )}
                    </select>
                  ) : (
                    <Badge>{t(`home.role.${member.role}`)}</Badge>
                  )}
                </td>
                <td className="py-2 text-right">
                  {canTouch(member) ? (
                    <Button
                      variant="danger"
                      size="sm"
                      onClick={() =>
                        ask({
                          title: t("settings.removeTitle", { name: member.name }),
                          words: t("settings.removeWords"),
                          action: t("settings.removeConfirm"),
                          onConfirm: () => remove.mutate(member.user_id),
                        })
                      }
                      aria-label={t("settings.remove", { name: member.name })}
                    >
                      {t("settings.removeShort")}
                    </Button>
                  ) : member.user_id === props.myId ? (
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() =>
                        ask({
                          title: t("settings.leaveTitle", { name: props.workspaceName }),
                          words: t("settings.leaveWords"),
                          action: t("settings.leave"),
                          onConfirm: () => remove.mutate(member.user_id),
                        })
                      }
                    >
                      {t("settings.leave")}
                    </Button>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <Loaded query={list}>{() => null}</Loaded>
      {question}
      {shown.hidden > 0 ? (
        <Button
          variant="secondary"
          size="sm"
          className="self-start"
          onClick={() => setPages(pages + 1)}
        >
          {t("ui.showMore", { count: shown.hidden })}
        </Button>
      ) : null}
    </section>
  );
}
