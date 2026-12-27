import "@perch/ui/i18n/code";
import { Button, t } from "@perch/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api, unwrap } from "../lib/api.ts";
import type { ProjectRow } from "../lib/queries.ts";

/**
 * Why `.perch/project.json` does not hold as it is written (ADR-0216): it cannot be read, or it lets
 * more run without asking than anybody here has agreed to, which reading it again does.
 */
export function ConfigNotice(props: {
  workspaceId: string;
  project: Pick<ProjectRow, "id" | "config_error">;
}) {
  const queryClient = useQueryClient();
  const read = useMutation({
    mutationFn: async () =>
      unwrap(
        await api.POST("/api/workspaces/{ws}/projects/{project}/config/reload", {
          params: { path: { ws: props.workspaceId, project: props.project.id } },
        }),
      ),
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: ["workspace", props.workspaceId, "projects"] }),
  });
  const { config_error: why } = props.project;
  if (!why) return null;
  return (
    <div
      role="status"
      data-testid="config-notice"
      className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2 text-sm"
    >
      <p className="min-w-0 flex-1 break-words">{why}</p>
      <Button size="sm" variant="ghost" disabled={read.isPending} onClick={() => read.mutate()}>
        {t("projects.readConfig")}
      </Button>
      {read.isError ? (
        <p role="alert" className="w-full text-danger">
          {read.error.message}
        </p>
      ) : null}
    </div>
  );
}
