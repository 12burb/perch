import { Button, Field, Input, t } from "@perch/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { type FormEvent, useState } from "react";
import { RunnerList } from "../../../components/runner-list.tsx";
import { TokenHint } from "../../../components/runner-status.tsx";
import { api, RequestFailed, unwrap } from "../../../lib/api.ts";
import { useAppShell } from "../../../shell/app-shell.tsx";
import { ModePage } from "../../../shell/mode-page.tsx";

/**
 * The Environments page (spec §3.2, task 1.3): the workspace's runners with live status, a form that
 * registers a machine of your own and shows the connect command once, and removal.
 */
export const Route = createFileRoute("/_app/$workspace/environments")({ component: Environments });

function message(err: unknown): string {
  return err instanceof RequestFailed ? err.message : t("common.error");
}

function Environments() {
  const { shell, workspace, me } = useAppShell();
  if (!workspace) return null;
  return (
    <ModePage title={t("environments.title")} subtitle={t("environments.subtitle")} shell={shell}>
      <div className="flex flex-col gap-8 p-4">
        <RunnerList
          workspaceId={workspace.id}
          myId={me.id}
          canAdmin={workspace.role !== "member"}
        />
        <ConnectSection workspaceId={workspace.id} />
      </div>
    </ModePage>
  );
}

function ConnectSection(props: { workspaceId: string }) {
  const queryClient = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  const [command, setCommand] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const connect = useMutation({
    mutationFn: async (body: { name: string }) =>
      unwrap(
        await api.POST("/api/workspaces/{ws}/runners/connect", {
          params: { path: { ws: props.workspaceId } },
          body,
        }),
      ),
    onSuccess: async (created) => {
      setError(null);
      setCopied(false);
      setCommand(created.command);
      await queryClient.invalidateQueries({
        queryKey: ["workspace", props.workspaceId, "runners"],
      });
    },
    onError: (err) => setError(message(err)),
  });
  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const name = String(new FormData(form).get("name") ?? "").trim();
    connect.mutate({ name }, { onSuccess: () => form.reset() });
  }
  async function copy() {
    if (!command) return;
    try {
      await navigator.clipboard.writeText(command);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }
  return (
    <section aria-labelledby="connect-heading" className="flex max-w-2xl flex-col gap-3">
      <h2 id="connect-heading" className="text-md font-semibold">
        {t("environments.connectHeading")}
      </h2>
      <form onSubmit={onSubmit} className="flex flex-col gap-3">
        <Field id="machine-name" label={t("environments.machineName")} error={error}>
          {(control) => (
            <Input {...control} name="name" required maxLength={80} autoComplete="off" />
          )}
        </Field>
        <div>
          <Button type="submit" variant="primary" disabled={connect.isPending}>
            {t("environments.connect")}
          </Button>
        </div>
      </form>
      {command ? (
        <div className="flex flex-col gap-2">
          <h3 id="command-heading" className="text-sm font-semibold">
            {t("environments.commandHeading")}
          </h3>
          <pre className="whitespace-pre-wrap break-all rounded border border-border bg-raised p-3 text-sm">
            <code data-testid="connect-command">{command}</code>
          </pre>
          <p className="text-sm text-fg-muted">
            {t("environments.commandHint")} <TokenHint />
          </p>
          <div className="flex items-center gap-2">
            <Button onClick={() => void copy()}>{t("environments.copy")}</Button>
            {copied ? (
              <span role="status" className="text-sm text-fg-muted">
                {t("environments.copied")}
              </span>
            ) : null}
            <Button variant="ghost" onClick={() => setCommand(null)}>
              {t("environments.done")}
            </Button>
          </div>
        </div>
      ) : null}
    </section>
  );
}
