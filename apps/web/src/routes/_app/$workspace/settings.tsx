import { Button, Field, Input, t } from "@perch/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { type FormEvent, useState } from "react";
import { AuditSection } from "../../../components/audit-section.tsx";
import { BotsSection } from "../../../components/bots-section.tsx";
import { BrainsSection } from "../../../components/brains-section.tsx";
import { ConnectionsSection } from "../../../components/connections-section.tsx";
import { MembersSection, ROLES, type Role } from "../../../components/members-section.tsx";
import { PendingInvites } from "../../../components/pending-invites.tsx";
import { PolicySection } from "../../../components/policy-section.tsx";
import { UsageSection } from "../../../components/usage-section.tsx";
import { WebhooksSection } from "../../../components/webhooks-section.tsx";
import { api, RequestFailed, unwrap } from "../../../lib/api.ts";
import { connectOutcome } from "../../../lib/connect-outcome.ts";
import { useAppShell } from "../../../shell/app-shell.tsx";
import { ModePage } from "../../../shell/mode-page.tsx";

export const Route = createFileRoute("/_app/$workspace/settings")({
  // A provider's callback lands on /connections and is sent here with how it went (task 2.14).
  validateSearch: connectOutcome,
  component: WorkspaceSettings,
});

function message(err: unknown): string {
  return err instanceof RequestFailed ? err.message : t("common.error");
}

function WorkspaceSettings() {
  const { shell, workspace, me } = useAppShell();
  if (!workspace) return null;
  const canAdmin = workspace.role !== "member";
  return (
    <ModePage title={t("settings.workspace")} subtitle={workspace.name} shell={shell}>
      <div className="flex flex-col gap-8 p-4">
        <GeneralSection
          workspaceId={workspace.id}
          name={workspace.name}
          slug={workspace.slug}
          canAdmin={canAdmin}
        />
        <MembersSection
          workspaceId={workspace.id}
          workspaceName={workspace.name}
          myId={me.id}
          myRole={workspace.role}
        />
        <BrainsSection workspaceId={workspace.id} canAdmin={canAdmin} />
        <UsageSection workspaceId={workspace.id} canAdmin={canAdmin} />
        <BotsSection
          workspaceId={workspace.id}
          workspaceSlug={workspace.slug}
          canAdmin={canAdmin}
          myId={me.id}
        />
        <ConnectionsSection workspaceId={workspace.id} canAdmin={canAdmin} />
        {canAdmin ? <WebhooksSection workspaceId={workspace.id} /> : null}
        <PolicySection workspaceId={workspace.id} canAdmin={canAdmin} />
        {canAdmin ? <InviteSection workspaceId={workspace.id} myRole={workspace.role} /> : null}
        {canAdmin ? <AuditSection workspaceId={workspace.id} /> : null}
      </div>
    </ModePage>
  );
}

function GeneralSection(props: {
  workspaceId: string;
  name: string;
  slug: string;
  canAdmin: boolean;
}) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [error, setError] = useState<string | null>(null);
  const update = useMutation({
    mutationFn: async (body: { name: string; slug: string }) =>
      unwrap(
        await api.PATCH("/api/workspaces/{ws}", {
          params: { path: { ws: props.workspaceId } },
          body,
        }),
      ),
    onSuccess: async (ws) => {
      setError(null);
      await queryClient.invalidateQueries({ queryKey: ["workspaces"] });
      if (ws.slug !== props.slug) {
        await navigate({ to: "/$workspace/settings", params: { workspace: ws.slug } });
      }
    },
    onError: (err) => setError(message(err)),
  });
  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    update.mutate({
      name: String(data.get("name") ?? "").trim(),
      slug: String(data.get("slug") ?? "").trim(),
    });
  }
  return (
    <section aria-labelledby="general-heading" className="flex max-w-lg flex-col gap-3">
      <h2 id="general-heading" className="text-md font-semibold">
        {t("settings.general")}
      </h2>
      <form onSubmit={onSubmit} className="flex flex-col gap-3">
        <Field id="ws-name" label={t("home.workspaceName")}>
          {(control) => (
            <Input
              {...control}
              name="name"
              defaultValue={props.name}
              required
              maxLength={80}
              disabled={!props.canAdmin}
            />
          )}
        </Field>
        <Field id="ws-slug" label={t("settings.slug")} hint={t("settings.slugHint")} error={error}>
          {(control) => (
            <Input
              {...control}
              name="slug"
              defaultValue={props.slug}
              required
              maxLength={40}
              pattern="[a-z0-9][a-z0-9-]*"
              disabled={!props.canAdmin}
            />
          )}
        </Field>
        {props.canAdmin ? (
          <div className="flex items-center gap-3">
            <Button type="submit" variant="primary" disabled={update.isPending}>
              {t("common.save")}
            </Button>
            {update.isSuccess ? (
              <span role="status" className="text-sm text-success">
                {t("settings.saved")}
              </span>
            ) : null}
          </div>
        ) : (
          <p className="text-sm text-fg-muted">{t("settings.readOnly")}</p>
        )}
      </form>
    </section>
  );
}

function InviteSection(props: { workspaceId: string; myRole: Role }) {
  const queryClient = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  const [link, setLink] = useState<string | null>(null);
  const invite = useMutation({
    mutationFn: async (body: { email: string; role: Role }) =>
      unwrap(
        await api.POST("/api/workspaces/{ws}/invites", {
          params: { path: { ws: props.workspaceId } },
          body,
        }),
      ),
    onSuccess: (created) => {
      setError(null);
      setLink(created.accept_url);
      void queryClient.invalidateQueries({
        queryKey: ["workspace", props.workspaceId, "invites"],
      });
    },
    onError: (err) => setError(message(err)),
  });
  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    invite.mutate(
      {
        email: String(data.get("email") ?? "").trim(),
        role: String(data.get("role") ?? "member") as Role,
      },
      { onSuccess: () => form.reset() },
    );
  }
  return (
    <section aria-labelledby="invite-heading" className="flex max-w-lg flex-col gap-3">
      <h2 id="invite-heading" className="text-md font-semibold">
        {t("settings.invite")}
      </h2>
      <form onSubmit={onSubmit} className="flex flex-col gap-3">
        <Field id="invite-email" label={t("auth.email")} error={error}>
          {(control) => (
            <Input {...control} name="email" type="email" required autoComplete="off" />
          )}
        </Field>
        <Field id="invite-role" label={t("settings.role")}>
          {(control) => (
            <select
              {...control}
              name="role"
              defaultValue="member"
              className="h-8 w-full rounded border border-border bg-surface px-2"
            >
              {ROLES.filter((role) => role !== "owner" || props.myRole === "owner").map((role) => (
                <option key={role} value={role}>
                  {t(`home.role.${role}`)}
                </option>
              ))}
            </select>
          )}
        </Field>
        <Button type="submit" variant="primary" disabled={invite.isPending}>
          {t("settings.sendInvite")}
        </Button>
      </form>
      {link ? (
        <div className="rounded border border-warning p-3">
          <p className="text-sm">{t("settings.inviteLinkHint")}</p>
          <output className="mt-1 block break-all font-mono text-sm" data-testid="invite-link">
            {link}
          </output>
        </div>
      ) : null}
      <PendingInvites workspaceId={props.workspaceId} />
    </section>
  );
}
