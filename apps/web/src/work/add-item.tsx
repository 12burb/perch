import "@perch/ui/i18n/work";
import { Button, Field, Input, t } from "@perch/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { api, RequestFailed, unwrap } from "../lib/api.ts";
import { botsQuery, cyclesQuery, membersQuery } from "../lib/queries.ts";
import { refreshWork } from "./live.ts";
import { peopleOf } from "./people.ts";
import { readQuickAdd } from "./quick-add.ts";

/**
 * One line that becomes an item (spec §4 "quick-add"), in the cycle and the module that are on screen
 * unless it names another cycle. It says what it made, since a filter or another layout may not show
 * it, and what it could not read.
 */
export function AddItem(props: {
  workspaceId: string;
  projectId: string;
  cycleId?: string | undefined;
  moduleId?: string | undefined;
  onOpen: (item: { id: string }) => void;
}) {
  const { workspaceId, projectId } = props;
  const queryClient = useQueryClient();
  const add = useMutation({
    mutationFn: async (line: string) => {
      // Who is here and which cycles there are, as of now: only a line that names one asks.
      const named = /(^|\s)(@|cycle:)/i.test(line);
      const [members, bots, cycles] = named
        ? await Promise.all([
            queryClient.fetchQuery(membersQuery(workspaceId)),
            queryClient.fetchQuery(botsQuery(workspaceId)),
            queryClient.fetchQuery(cyclesQuery(workspaceId, projectId)),
          ])
        : [[], [], { cycles: [] }];
      const read = readQuickAdd(line, peopleOf(members, bots), cycles.cycles);
      const { assignee } = read;
      const item = unwrap(
        await api.POST("/api/workspaces/{ws}/projects/{project}/work-items", {
          params: { path: { ws: workspaceId, project: projectId } },
          body: {
            title: read.title,
            ...(read.priority ? { priority: read.priority } : {}),
            ...(assignee ? { assignee: { type: assignee.type, id: assignee.id } } : {}),
            ...(read.cycle || props.cycleId ? { cycle_id: read.cycle?.id ?? props.cycleId } : {}),
            ...(props.moduleId ? { module_id: props.moduleId } : {}),
          },
        }),
      );
      return { item, unknown: read.unknown };
    },
    onSuccess: ({ item }) => refreshWork(queryClient, workspaceId, item),
  });
  const [line, setLine] = useState("");
  const [empty, setEmpty] = useState(false);

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!line.trim() || !projectId) return;
    // A line of nothing but `p1` says how urgent, and not what.
    const wordless = readQuickAdd(line, [], []).title === "";
    setEmpty(wordless);
    if (!wordless) {
      // The next line may be under way by the time this one is an item.
      add.mutate(line, { onSuccess: () => setLine((now) => (now === line ? "" : now)) });
    }
  }

  const failed = add.error;
  const error = empty
    ? t("work.add.empty")
    : failed instanceof RequestFailed
      ? failed.message
      : failed && t("common.error");
  return (
    <form onSubmit={onSubmit} className="flex max-w-xl flex-wrap items-start gap-2">
      <div className="min-w-0 flex-1">
        <Field id="work-title" label={t("work.title")} hint={t("work.add.hint")} error={error}>
          {(control) => (
            <Input
              {...control}
              required
              maxLength={300}
              autoComplete="off"
              value={line}
              onChange={(event) => setLine(event.currentTarget.value)}
            />
          )}
        </Field>
      </div>
      <Button type="submit" variant="primary" className="mt-6" disabled={add.isPending}>
        {t("work.add")}
      </Button>
      <p role="status" className="w-full text-sm text-fg-muted" data-testid="work-added">
        {add.data ? (
          <>
            {t("work.added")}{" "}
            <button
              type="button"
              className="font-mono underline"
              onClick={() => add.data && props.onOpen(add.data.item)}
            >
              {add.data.item.identifier}
            </button>
            {add.data.unknown.length > 0
              ? ` · ${t("work.add.unknown", { words: add.data.unknown.join(", ") })}`
              : null}
          </>
        ) : null}
      </p>
    </form>
  );
}
