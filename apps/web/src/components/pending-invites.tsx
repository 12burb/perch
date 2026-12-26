import "@perch/ui/i18n/settings";
import { Badge, Button, t } from "@perch/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { api, RequestFailed } from "../lib/api.ts";
import { shownRows } from "../lib/paged.ts";
import { invitesQuery } from "../lib/queries.ts";
import { getSocket } from "../lib/ws.ts";

/**
 * The invites nobody has used yet, and the way to take one back (ADR-0199). An invite is a way into
 * the workspace for a week, so whoever may send one can see every one that is out, whoever sent it.
 */

/** Read again when an invite is made or withdrawn, and when somebody joins, leaves or changes role. */
export function useLiveInvites(workspaceId: string) {
  const queryClient = useQueryClient();
  useEffect(() => {
    const socket = getSocket();
    socket.subscribe(`ws:${workspaceId}`);
    return socket.onEvent((envelope) => {
      if (envelope.topic !== `ws:${workspaceId}`) return;
      const people = envelope.type.startsWith("member.");
      if (!people && !envelope.type.startsWith("invite.")) return;
      const read = (what: string) =>
        queryClient.invalidateQueries({ queryKey: ["workspace", workspaceId, what] });
      void read("invites");
      if (people) void read("members");
    });
  }, [queryClient, workspaceId]);
}

export function PendingInvites(props: { workspaceId: string }) {
  useLiveInvites(props.workspaceId);
  const queryClient = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  const [pages, setPages] = useState(1);
  const invites = useQuery(invitesQuery(props.workspaceId));
  const shown = shownRows(invites.data ?? [], pages);
  const cancel = useMutation({
    mutationFn: async (id: string) => {
      const result = await api.DELETE("/api/workspaces/{ws}/invites/{invite}", {
        params: { path: { ws: props.workspaceId, invite: id } },
      });
      if (result.error) throw new RequestFailed(result.response.status, result.error);
    },
    onMutate: () => setError(null),
    onError: (err: unknown) =>
      setError(err instanceof RequestFailed ? err.message : t("common.error")),
    // Refused or not, the list is read again: the usual refusal is that somebody just used it.
    onSettled: () =>
      queryClient.invalidateQueries({ queryKey: ["workspace", props.workspaceId, "invites"] }),
  });
  return (
    <section aria-labelledby="pending-invites-heading" className="flex flex-col gap-2">
      <h3 id="pending-invites-heading" className="text-sm font-semibold">
        {t("invites.pending")}
      </h3>
      {error ? (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      ) : null}
      {invites.isError ? <p className="text-sm text-danger">{t("common.error")}</p> : null}
      {invites.isSuccess && shown.rows.length === 0 ? (
        <p className="text-sm text-fg-muted">{t("invites.none")}</p>
      ) : null}
      {shown.rows.length > 0 ? (
        <ul aria-labelledby="pending-invites-heading" className="flex flex-col">
          {shown.rows.map((invite) => (
            <li
              key={invite.id}
              data-testid="pending-invite"
              className="flex flex-wrap items-center gap-2 border-t border-border py-2 text-sm"
            >
              <span className="min-w-0 break-all font-medium">{invite.email}</span>
              <Badge>{t(`home.role.${invite.role}`)}</Badge>
              <span className="text-fg-muted">
                {invite.invited_by ? `${t("invites.by", { name: invite.invited_by.name })} · ` : ""}
                {t("invites.until", { when: new Date(invite.expires_at).toLocaleDateString() })}
              </span>
              <Button
                size="sm"
                variant="secondary"
                className="ml-auto"
                aria-label={t("invites.cancelFor", { email: invite.email })}
                disabled={cancel.isPending}
                onClick={() => cancel.mutate(invite.id)}
              >
                {t("common.cancel")}
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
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
