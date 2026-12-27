/**
 * Writing to somebody (spec §5.2 "DMs (1:1, group)"; ADR-0215): one person is a direct message, more
 * are a group, and whoever has talked before finds the conversation they had. A chunk of its own,
 * loaded when somebody asks for it.
 */
import "@perch/ui/i18n/chat";
import { Button, Dialog, t } from "@perch/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { NotLoaded } from "../components/not-loaded.tsx";
import { api, RequestFailed, unwrap } from "../lib/api.ts";
import { type ChannelRow, type MyWorkspace, membersQuery } from "../lib/queries.ts";
import { PeoplePicker } from "./people-picker.tsx";

export default function NewMessage(props: {
  workspace: MyWorkspace;
  myId: string;
  onClose: () => void;
}) {
  const { workspace } = props;
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const members = useQuery(membersQuery(workspace.id));
  const [chosen, setChosen] = useState<string[]>([]);
  const start = useMutation({
    mutationFn: async () =>
      unwrap(
        await api.POST("/api/workspaces/{ws}/channels", {
          params: { path: { ws: workspace.id } },
          body: { type: chosen.length === 1 ? "dm" : "group", members: chosen },
        }),
      ),
    onSuccess: async (room) => {
      // The page it leads to finds it, whether or not the list has been read again by then.
      queryClient.setQueryData<ChannelRow[]>(
        ["workspace", workspace.id, "channels"],
        (rooms) => rooms && [...rooms.filter((one) => one.id !== room.id), room],
      );
      props.onClose();
      await navigate({
        to: "/$workspace/home/$channel",
        params: { workspace: workspace.slug, channel: room.id },
      });
    },
  });
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) props.onClose();
      }}
      title={t("chat.newMessage")}
    >
      <form
        className="flex flex-col gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          if (chosen.length > 0) start.mutate();
        }}
      >
        {members.data ? (
          <PeoplePicker
            people={members.data.filter((one) => one.user_id !== props.myId)}
            chosen={chosen}
            onChange={setChosen}
            label={t("chat.peopleHere")}
            empty={t("chat.nobodyToWrite")}
          />
        ) : members.isError ? (
          <NotLoaded what={t("chat.peopleNotRead")} onRetry={() => void members.refetch()} />
        ) : (
          <p className="text-sm text-fg-muted">{t("common.loading")}</p>
        )}
        {start.error ? (
          <p role="alert" className="text-sm text-danger">
            {start.error instanceof RequestFailed ? start.error.message : t("common.error")}
          </p>
        ) : null}
        <Button
          type="submit"
          variant="primary"
          className="self-end max-md:min-h-touch"
          disabled={chosen.length === 0 || start.isPending}
        >
          {chosen.length > 1 ? t("chat.startGroup") : t("chat.startMessage")}
        </Button>
      </form>
    </Dialog>
  );
}
