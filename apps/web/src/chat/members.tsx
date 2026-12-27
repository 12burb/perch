/**
 * Who is in a channel (spec §5.2 "channel header with topic/pins/members"; ADR-0215): the list, which
 * may be as long as the workspace, and for somebody who is in it the way to add a person or take one
 * out. A private channel has no other way in. A chunk of its own, loaded from the header.
 */
import "@perch/ui/i18n/chat";
import { BotBadge, Button, Dialog, t } from "@perch/ui";
import { VirtualList } from "@perch/ui/virtual-list";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { NotLoaded } from "../components/not-loaded.tsx";
import { api, RequestFailed, unwrap } from "../lib/api.ts";
import {
  type ChannelMemberRow,
  type ChannelRow,
  channelMembersQuery,
  membersQuery,
} from "../lib/queries.ts";
import { PeoplePicker } from "./people-picker.tsx";
import { roomName } from "./rooms.ts";

export default function Members(props: {
  workspaceId: string;
  channel: ChannelRow;
  myId: string;
  onClose: () => void;
}) {
  const { workspaceId, channel } = props;
  const queryClient = useQueryClient();
  const inside = useQuery(channelMembersQuery(workspaceId, channel.id));
  const everybody = useQuery(membersQuery(workspaceId));
  const [chosen, setChosen] = useState<string[]>([]);
  // A DM is between two people; a room that was put away takes nobody in.
  const changes = channel.member && !channel.archived && channel.type !== "dm";
  const again = () =>
    queryClient.invalidateQueries({ queryKey: ["workspace", workspaceId, "channels"] });
  const path = { ws: workspaceId, channel: channel.id };

  const add = useMutation({
    mutationFn: async (people: string[]) => {
      for (const user_id of people) {
        unwrap(
          await api.POST("/api/workspaces/{ws}/channels/{channel}/members", {
            params: { path },
            body: { user_id },
          }),
        );
        setChosen((left) => left.filter((one) => one !== user_id));
      }
    },
    onSettled: again,
  });
  const remove = useMutation({
    mutationFn: async (user: string) =>
      unwrap(
        await api.DELETE("/api/workspaces/{ws}/channels/{channel}/members/{user}", {
          params: { path: { ...path, user } },
        }),
      ),
    onSettled: again,
  });
  const failed = add.error ?? remove.error;
  const here = new Set((inside.data ?? []).map((row) => row.member_id));
  const outside = (everybody.data ?? []).filter((one) => !here.has(one.user_id));

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) props.onClose();
      }}
      title={t("chat.membersOf", { name: roomName(channel) })}
    >
      <div className="flex flex-col gap-4">
        {inside.data ? (
          <VirtualList
            rows={inside.data}
            label={t("chat.membersHeading")}
            keyOf={(row) => row.member_id}
            estimateSize={44}
            readOnly={!changes}
            className="max-h-[40vh]"
          >
            {(row) => (
              <MemberLine
                row={row}
                busy={remove.isPending}
                onRemove={
                  changes && row.member_type === "user" && row.member_id !== props.myId
                    ? () => remove.mutate(row.member_id)
                    : undefined
                }
              />
            )}
          </VirtualList>
        ) : inside.isError ? (
          <NotLoaded what={t("chat.peopleNotRead")} onRetry={() => void inside.refetch()} />
        ) : (
          <p className="text-sm text-fg-muted">{t("common.loading")}</p>
        )}
        {changes && inside.data && everybody.data ? (
          <form
            aria-label={t("chat.addPeople")}
            className="flex flex-col gap-3 border-t border-border pt-3"
            onSubmit={(event) => {
              event.preventDefault();
              if (chosen.length > 0) add.mutate(chosen);
            }}
          >
            <h3 className="text-sm font-semibold">{t("chat.addPeople")}</h3>
            <PeoplePicker
              people={outside}
              chosen={chosen}
              onChange={setChosen}
              label={t("chat.peopleOutside")}
              empty={t("chat.everybodyIn")}
            />
            {outside.length > 0 ? (
              <Button
                type="submit"
                variant="primary"
                className="self-end max-md:min-h-touch"
                disabled={chosen.length === 0 || add.isPending}
              >
                {t("chat.add", { count: chosen.length })}
              </Button>
            ) : null}
          </form>
        ) : null}
        {failed ? (
          <p role="alert" className="text-sm text-danger">
            {failed instanceof RequestFailed ? failed.message : t("common.error")}
          </p>
        ) : null}
      </div>
    </Dialog>
  );
}

function MemberLine(props: {
  row: ChannelMemberRow;
  busy: boolean;
  onRemove: (() => void) | undefined;
}) {
  const name = props.row.name ?? t("chat.someone");
  return (
    <div data-testid="member" className="flex min-h-touch items-center gap-2 px-1 text-md">
      <span className="min-w-0 truncate">{name}</span>
      {props.row.member_type === "bot" ? <BotBadge /> : null}
      {props.onRemove ? (
        <Button
          size="compact"
          variant="ghost"
          className="ml-auto"
          disabled={props.busy}
          aria-label={t("chat.takeOutOf", { name })}
          onClick={props.onRemove}
        >
          {t("chat.takeOut")}
        </Button>
      ) : null}
    </div>
  );
}
