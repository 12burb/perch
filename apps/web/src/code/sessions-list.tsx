/**
 * Code mode's Sessions section (task 1.12): the open project's sessions, newest first, and a small
 * form to start one: the engine, the brain to run on (task 1.15), and which agent or CLI runs it
 * when the runner's default is not wanted.
 */
import "@perch/ui/i18n/code";
import { Button, Field, Input, SidebarItem, SidebarSection, t } from "@perch/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useEffect, useId, useState } from "react";
import { api, unwrap } from "../lib/api.ts";
import { meQuery, modelProfilesQuery, sessionsQuery } from "../lib/queries.ts";
import { getSocket } from "../lib/ws.ts";

const ENGINES = ["acp", "opencode", "cli-harness"] as const;

/** The brain that is none: the engine's own model, on its own login. */
const OWN_CHOICE = "own";

/** Refetches the list as its sessions start, wait on somebody and stop, whoever runs them. */
export function useLiveSessions(workspaceId: string, projectId: string): void {
  const queryClient = useQueryClient();
  useEffect(() => {
    const socket = getSocket();
    socket.subscribe(`ws:${workspaceId}`);
    return socket.onEvent((envelope) => {
      if (envelope.topic !== `ws:${workspaceId}` || !envelope.type.startsWith("session.")) return;
      void queryClient.invalidateQueries({ queryKey: ["sessions", workspaceId, projectId] });
    });
  }, [queryClient, workspaceId, projectId]);
}

export function SessionsSection(props: {
  workspaceId: string;
  projectId: string;
  activeSessionId: string | null;
  onOpen: (sessionId: string) => void;
}) {
  useLiveSessions(props.workspaceId, props.projectId);
  const sessions = useQuery(sessionsQuery(props.workspaceId, props.projectId));
  const me = useQuery(meQuery);
  const brains = useQuery(modelProfilesQuery(props.workspaceId));
  const queryClient = useQueryClient();
  const ids = useId();
  const [creating, setCreating] = useState(false);
  const [engine, setEngine] = useState<(typeof ENGINES)[number]>("acp");
  const [agent, setAgent] = useState("");
  const [brain, setBrain] = useState("");
  const create = useMutation({
    mutationFn: async () =>
      unwrap(
        await api.POST("/api/workspaces/{ws}/projects/{project}/sessions", {
          params: { path: { ws: props.workspaceId, project: props.projectId } },
          body: {
            engine,
            ...(brain === OWN_CHOICE
              ? { model: { provider: "engine", model_id: "default" } }
              : brain
                ? { model_profile_id: brain }
                : {}),
            ...(agent.trim() ? { agent: agent.trim() } : {}),
          },
        }),
      ),
    onSuccess: (created) => {
      void queryClient.invalidateQueries({
        queryKey: ["sessions", props.workspaceId, props.projectId],
      });
      setCreating(false);
      setAgent("");
      setBrain("");
      props.onOpen(created.id);
    },
  });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    create.mutate();
  };
  return (
    <SidebarSection title={t("session.title")}>
      <li className="px-2 py-1">
        {creating ? (
          <form
            className="flex flex-col gap-2"
            onSubmit={submit}
            aria-label={t("session.newTitle")}
          >
            <Field
              id={`${ids}-engine`}
              label={t("session.engine")}
              // What this engine cannot do is said where it is picked (ADR-0204).
              {...(engine === "cli-harness" ? { hint: t("session.engineAlone") } : {})}
            >
              {(control) => (
                <select
                  {...control}
                  className="h-8 w-full rounded border border-border bg-surface px-2 text-sm"
                  value={engine}
                  onChange={(event) => setEngine(event.target.value as (typeof ENGINES)[number])}
                >
                  {ENGINES.map((option) => (
                    <option key={option} value={option}>
                      {option}
                    </option>
                  ))}
                </select>
              )}
            </Field>
            {(brains.data ?? []).length > 0 ? (
              <Field
                id={`${ids}-brain`}
                label={t("session.brain")}
                {...(engine === "opencode" ? {} : { hint: t("session.brainHint") })}
              >
                {(control) => (
                  <select
                    {...control}
                    className="h-8 w-full rounded border border-border bg-surface px-2 text-sm"
                    value={brain}
                    onChange={(event) => setBrain(event.target.value)}
                  >
                    <option value="">{t("session.brainDefault")}</option>
                    <option value={OWN_CHOICE}>{t("session.brainOwn")}</option>
                    {(brains.data ?? []).map((profile) => (
                      <option
                        key={profile.id}
                        value={profile.id}
                        disabled={profile.credential_removed}
                      >
                        {profile.credential_removed
                          ? t("session.brainRemoved", { name: profile.name })
                          : profile.name}
                      </option>
                    ))}
                  </select>
                )}
              </Field>
            ) : null}
            <Field
              id={`${ids}-agent`}
              label={t("session.agentField")}
              hint={t("session.agentHint")}
            >
              {(control) => (
                <Input
                  {...control}
                  value={agent}
                  onChange={(event) => setAgent(event.target.value)}
                  className="h-8"
                />
              )}
            </Field>
            {create.error ? (
              <p role="alert" className="text-danger text-xs">
                {create.error.message}
              </p>
            ) : null}
            <div className="flex gap-2">
              <Button type="submit" size="sm" disabled={create.isPending}>
                {t("session.start")}
              </Button>
              <Button type="button" size="sm" variant="ghost" onClick={() => setCreating(false)}>
                {t("common.cancel")}
              </Button>
            </div>
          </form>
        ) : (
          <Button type="button" size="sm" variant="secondary" onClick={() => setCreating(true)}>
            {t("session.new")}
          </Button>
        )}
      </li>
      {(sessions.data ?? []).length === 0 ? (
        <li className="px-2 py-1 text-fg-subtle text-sm">{t("shell.code.sessionsEmpty")}</li>
      ) : (
        (sessions.data ?? []).map((session) => (
          <SidebarItem
            key={session.id}
            label={session.title ?? t("session.untitled")}
            active={session.id === props.activeSessionId}
            onSelect={() => props.onOpen(session.id)}
            muted={session.status === "ended"}
            trailing={
              session.status === "needs_you" || session.status === "running" ? (
                <span className="text-xs">
                  {t(
                    // It needs its owner and nobody else, as its pane says (ADR-0196).
                    session.status === "needs_you" && me.data && session.user_id !== me.data.id
                      ? "session.status.waiting"
                      : `session.status.${session.status}`,
                  )}
                </span>
              ) : undefined
            }
          />
        ))
      )}
    </SidebarSection>
  );
}
