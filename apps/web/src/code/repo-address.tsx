/**
 * Where a project says its repository is, and the one form that changes it (ADR-0200).
 *
 * Pull requests and deploys go by this address, and a connection is asked whether it is for it. A
 * push goes to the checkout's own remote, which is changed in a terminal and not from here; the
 * hint says so, because the two are easily taken for one.
 */
import "@perch/ui/i18n/code";
import { Button, Field, Input, t } from "@perch/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useId, useState } from "react";
import { Loaded } from "../components/loaded.tsx";
import { api, RequestFailed, unwrap } from "../lib/api.ts";
import { projectsQuery } from "../lib/queries.ts";

/** Why an address was not saved. The api's own words are for a client that sends `repo_url`. */
function refusal(error: unknown): string {
  if (!(error instanceof RequestFailed)) return t("common.error");
  return error.details?.field === "repo_url" ? t("repo.refused") : error.message;
}

export function RepoAddressForm(props: {
  workspaceId: string;
  projectId: string;
  /** What the project says now; empty when it never said. */
  address: string;
  hint: string;
  /** Saved, or let go: only for a form that can be put away again. */
  onDone?: () => void;
}) {
  const id = useId();
  const queryClient = useQueryClient();
  const [address, setAddress] = useState(props.address);
  const save = useMutation({
    mutationFn: async (repoUrl: string) =>
      unwrap(
        await api.PATCH("/api/workspaces/{ws}/projects/{project}", {
          params: { path: { ws: props.workspaceId, project: props.projectId } },
          body: { repo_url: repoUrl },
        }),
      ),
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["workspace", props.workspaceId, "projects"] }),
        // Another repository's pull requests are not this one's until they have been read again.
        queryClient.resetQueries({
          queryKey: ["pull-requests", props.workspaceId, props.projectId],
        }),
      ]);
      props.onDone?.();
    },
  });
  return (
    <form
      data-testid="repo-address-form"
      className="flex w-full max-w-prose flex-col items-start gap-2"
      onSubmit={(event: FormEvent) => {
        event.preventDefault();
        if (address.trim()) save.mutate(address.trim());
      }}
    >
      <div className="w-full">
        <Field
          id={id}
          label={t("projects.repoUrl")}
          hint={props.hint}
          error={save.isError ? refusal(save.error) : null}
        >
          {(control) => (
            <Input
              {...control}
              value={address}
              required
              maxLength={2048}
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              autoFocus={props.onDone !== undefined}
              onChange={(event) => setAddress(event.target.value)}
            />
          )}
        </Field>
      </div>
      <div className="flex items-center gap-2">
        <Button type="submit" size="sm" disabled={save.isPending}>
          {t("common.save")}
        </Button>
        {props.onDone ? (
          <Button type="button" size="sm" variant="ghost" onClick={props.onDone}>
            {t("common.cancel")}
          </Button>
        ) : null}
      </div>
    </form>
  );
}

/** The address in the Git panel, for everybody who can open the project: they may change it too. */
export function RepoAddress(props: { workspaceId: string; projectId: string }) {
  const projects = useQuery(projectsQuery(props.workspaceId));
  const project = (projects.data ?? []).find((row) => row.id === props.projectId);
  // Null until it was opened once: closing it hands the focus back to the button it came from.
  const [editing, setEditing] = useState<boolean | null>(null);
  if (!project) {
    return projects.isError ? <Loaded query={projects}>{() => null}</Loaded> : null;
  }
  if (editing) {
    return (
      <RepoAddressForm
        workspaceId={props.workspaceId}
        projectId={props.projectId}
        address={project.repo_url ?? ""}
        hint={t("repo.hint")}
        onDone={() => setEditing(false)}
      />
    );
  }
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
      <span className="text-fg-muted">{t("repo.title")}</span>
      <span data-testid="repo-address" className="min-w-0 break-all font-mono">
        {project.repo_url ?? t("repo.none")}
      </span>
      <Button
        size="sm"
        variant="ghost"
        autoFocus={editing === false}
        onClick={() => setEditing(true)}
      >
        {project.repo_url ? t("repo.change") : t("repo.add")}
      </Button>
    </div>
  );
}
