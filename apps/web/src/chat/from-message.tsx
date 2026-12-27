/**
 * What a message can become (spec §5.2 hover toolbar, §5.7 "Create work item on any message";
 * ADR-0215): an item on a project's board, which keeps the thread it came out of, or something said to
 * one of your own sessions. Both ask for a project first. A chunk of their own, loaded from the
 * toolbar.
 */
import "@perch/ui/i18n/chat";
import { Button, Dialog, Field, Input, t } from "@perch/ui";
import { useMutation, useQuery } from "@tanstack/react-query";
import { type ReactNode, useId, useState } from "react";
import { AppLink } from "../components/app-link.tsx";
import { NotLoaded } from "../components/not-loaded.tsx";
import { api, RequestFailed, unwrap } from "../lib/api.ts";
import {
  type MessageRow,
  type ProjectRow,
  projectsQuery,
  type SessionRow,
  sessionsQuery,
} from "../lib/queries.ts";
import { lineOf, wordsOf } from "./line.ts";

type Common = {
  workspaceId: string;
  workspaceSlug: string;
  /** The project the channel is about, which is the likely one. */
  projectId: string | null;
  message: MessageRow;
  onClose: () => void;
};

const SELECT = "h-8 w-full rounded border border-border bg-surface px-2 text-md max-md:min-h-touch";
/** How much of a message a title has room for. */
const TITLE = 120;

/** The dialog, the project it is about, and what is asked once there is one. */
function ForProject(props: {
  title: string;
  common: Common;
  children: (project: ProjectRow) => ReactNode;
}) {
  const { common } = props;
  const id = useId();
  const projects = useQuery(projectsQuery(common.workspaceId));
  const [chosen, setChosen] = useState(common.projectId);
  const project = projects.data?.find((one) => one.id === chosen) ?? projects.data?.[0];
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) common.onClose();
      }}
      title={props.title}
    >
      <div className="flex flex-col gap-3">
        <blockquote className="line-clamp-3 border-l-2 border-border pl-2 text-sm text-fg-muted">
          {lineOf(common.message)}
        </blockquote>
        {projects.isError && !projects.data ? (
          <NotLoaded what={t("chat.projectsNotRead")} onRetry={() => void projects.refetch()} />
        ) : !projects.data ? (
          <p className="text-sm text-fg-muted">{t("common.loading")}</p>
        ) : project ? (
          <>
            <Field id={`${id}-project`} label={t("chat.project")}>
              {(control) => (
                <select
                  {...control}
                  className={SELECT}
                  value={project.id}
                  onChange={(event) => setChosen(event.target.value)}
                >
                  {projects.data?.map((one) => (
                    <option key={one.id} value={one.id}>
                      {one.name}
                    </option>
                  ))}
                </select>
              )}
            </Field>
            {props.children(project)}
          </>
        ) : (
          <p role="status" className="text-sm text-fg-muted">
            {t("chat.noProjects")}
          </p>
        )}
      </div>
    </Dialog>
  );
}

function Failed(props: { error: Error | null }) {
  if (!props.error) return null;
  return (
    <p role="alert" className="text-sm text-danger">
      {props.error instanceof RequestFailed ? props.error.message : t("common.error")}
    </p>
  );
}

/** It is done, and here is where it went. */
function Done(props: { words: string; href: string; action: string; onClose: () => void }) {
  return (
    <div className="flex flex-wrap items-center gap-3">
      <p role="status" className="text-md">
        {props.words}
      </p>
      <AppLink
        href={props.href}
        className="flex items-center text-accent underline max-md:min-h-touch"
        onClick={props.onClose}
      >
        {props.action}
      </AppLink>
    </div>
  );
}

export function WorkItemFrom(props: Common) {
  return (
    <ForProject title={t("chat.workItem")} common={props}>
      {(project) => <WorkItemForm key={project.id} {...props} project={project} />}
    </ForProject>
  );
}

function WorkItemForm(props: Common & { project: ProjectRow }) {
  const { project, message } = props;
  const id = useId();
  const [title, setTitle] = useState(() => lineOf(message).slice(0, TITLE));
  const create = useMutation({
    mutationFn: async () =>
      unwrap(
        await api.POST("/api/workspaces/{ws}/projects/{project}/work-items", {
          params: { path: { ws: props.workspaceId, project: project.id } },
          body: { title: title.trim(), description: wordsOf(message), thread_root_id: message.id },
        }),
      ),
  });
  if (create.data) {
    return (
      <Done
        words={t("chat.workItemMade", { identifier: create.data.identifier })}
        href={`/${props.workspaceSlug}/work?project=${project.id}&item=${create.data.id}`}
        action={t("chat.workItemOpen")}
        onClose={props.onClose}
      />
    );
  }
  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (title.trim()) create.mutate();
      }}
    >
      <Field id={`${id}-title`} label={t("chat.workItemTitle")}>
        {(control) => (
          <Input
            {...control}
            required
            maxLength={300}
            value={title}
            className="max-md:min-h-touch"
            onChange={(event) => setTitle(event.target.value)}
          />
        )}
      </Field>
      <Failed error={create.error} />
      <Button
        type="submit"
        variant="primary"
        className="self-end max-md:min-h-touch"
        disabled={create.isPending || !title.trim()}
      >
        {t("chat.workItemCreate")}
      </Button>
    </form>
  );
}

export function ShareToSession(props: Common & { myId: string; from: string }) {
  return (
    <ForProject title={t("chat.share")} common={props}>
      {(project) => <ShareForm key={project.id} {...props} project={project} />}
    </ForProject>
  );
}

/** What the session is told: whose words these are, and that they are quoted. */
export function sharedText(message: MessageRow, from: string, note: string): string {
  const said = t("chat.sharedFrom", {
    name: message.author_name ?? t("chat.someone"),
    place: from,
  });
  const quoted = (wordsOf(message) || lineOf(message)).replace(/^/gm, "> ");
  return [note.trim(), `${said}\n\n${quoted}`].filter(Boolean).join("\n\n");
}

function ShareForm(props: Common & { myId: string; from: string; project: ProjectRow }) {
  const { project } = props;
  const id = useId();
  const sessions = useQuery(sessionsQuery(props.workspaceId, project.id));
  const [chosen, setChosen] = useState("");
  const [note, setNote] = useState("");
  // A session answers to its owner alone (ADR-0196), so nobody else's is offered.
  const mine = (sessions.data ?? []).filter(
    (one: SessionRow) => one.user_id === props.myId && one.status !== "ended",
  );
  const session = mine.find((one) => one.id === chosen) ?? mine[0];
  const send = useMutation({
    mutationFn: async (sessionId: string) => {
      unwrap(
        await api.POST("/api/sessions/{s}/turns", {
          params: { path: { s: sessionId } },
          body: { text: sharedText(props.message, props.from, note) },
        }),
      );
      return sessionId;
    },
  });
  if (send.data) {
    return (
      <Done
        words={t("chat.shared")}
        href={`/${props.workspaceSlug}/code/${project.key}?session=${send.data}`}
        action={t("chat.sharedOpen")}
        onClose={props.onClose}
      />
    );
  }
  if (sessions.isError && !sessions.data) {
    return <NotLoaded what={t("chat.sessionsNotRead")} onRetry={() => void sessions.refetch()} />;
  }
  if (!sessions.data) return <p className="text-sm text-fg-muted">{t("common.loading")}</p>;
  if (!session) {
    return (
      <Done
        words={t("chat.noSessions")}
        href={`/${props.workspaceSlug}/code/${project.key}`}
        action={t("chat.projectOpen", { name: project.name })}
        onClose={props.onClose}
      />
    );
  }
  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        send.mutate(session.id);
      }}
    >
      <Field id={`${id}-session`} label={t("chat.session")}>
        {(control) => (
          <select
            {...control}
            className={SELECT}
            value={session.id}
            onChange={(event) => setChosen(event.target.value)}
          >
            {mine.map((one) => (
              <option key={one.id} value={one.id}>
                {one.title ?? t("chat.sessionUntitled")}
              </option>
            ))}
          </select>
        )}
      </Field>
      <Field id={`${id}-note`} label={t("chat.shareNote")}>
        {(control) => (
          <Input
            {...control}
            value={note}
            maxLength={2000}
            autoComplete="off"
            className="max-md:min-h-touch"
            onChange={(event) => setNote(event.target.value)}
          />
        )}
      </Field>
      <Failed error={send.error} />
      <Button
        type="submit"
        variant="primary"
        className="self-end max-md:min-h-touch"
        disabled={send.isPending}
      >
        {t("chat.shareSend")}
      </Button>
    </form>
  );
}
