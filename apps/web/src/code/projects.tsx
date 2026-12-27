import "@perch/ui/i18n/code";
import { Badge, Button, EmptyState, Field, Input, t } from "@perch/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { type ChangeEvent, type FormEvent, useId, useState } from "react";
import { useConfirm } from "../components/confirm.tsx";
import { Loaded } from "../components/loaded.tsx";
import { api, RequestFailed, unwrap } from "../lib/api.ts";
import { useLiveProjects } from "../lib/live-projects.ts";
import { useLiveRunners } from "../lib/live-runners.ts";
import { shownRows } from "../lib/paged.ts";
import {
  connectionsQuery,
  deployKeyQuery,
  meQuery,
  type ProjectRow,
  projectEnvQuery,
  projectsQuery,
  runnersQuery,
  templatesQuery,
} from "../lib/queries.ts";

/**
 * Projects in Code mode (spec §5.1, task 1.4): the workspace's projects with their live setup status,
 * and a form that creates one empty, clones a repository (public, with a token, through a connected
 * service, or with the workspace deploy key), or uploads files into a fresh one.
 */

function message(err: unknown): string {
  return err instanceof RequestFailed ? err.message : t("common.error");
}

const STATUS_TONE: Record<ProjectRow["status"], "neutral" | "success" | "danger" | "warning"> = {
  pending: "neutral",
  setting_up: "warning",
  ready: "success",
  error: "danger",
};

export function ProjectList(props: {
  workspaceId: string;
  workspaceSlug: string;
  canDelete: boolean;
}) {
  useLiveProjects(props.workspaceId);
  const queryClient = useQueryClient();
  const projects = useQuery(projectsQuery(props.workspaceId));
  const [error, setError] = useState<string | null>(null);
  const remove = useMutation({
    mutationFn: async (projectId: string) => {
      const result = await api.DELETE("/api/workspaces/{ws}/projects/{project}", {
        params: { path: { ws: props.workspaceId, project: projectId } },
      });
      if (result.error) throw new RequestFailed(result.response.status, result.error);
      return projectId;
    },
    onSuccess: async () => {
      setError(null);
      await queryClient.invalidateQueries({
        queryKey: ["workspace", props.workspaceId, "projects"],
      });
    },
    onError: (err) => setError(message(err)),
  });
  const { ask, question } = useConfirm();
  const rows = projects.data ?? [];
  // Which of them are on somebody's own machine, where only that person can open them (ADR-0205).
  const elsewhere = rows.some((row) => row.runner_id !== null);
  const runners = useQuery({ ...runnersQuery(props.workspaceId), enabled: elsewhere }).data ?? [];
  const machineOf = (project: ProjectRow) =>
    runners.find((one) => one.id === project.runner_id && one.kind !== "hosted");
  const [pages, setPages] = useState(1);
  const shown = shownRows(rows, pages);
  if (rows.length === 0) {
    return (
      <Loaded query={projects}>
        {() => <EmptyState title={t("projects.empty")} hint={t("projects.emptyHint")} />}
      </Loaded>
    );
  }
  return (
    // Not a named landmark: the sidebar's Projects section already is one (axe landmark-unique).
    <section className="flex flex-col gap-3">
      <h2 className="text-md font-semibold">{t("projects.title")}</h2>
      {error ? (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      ) : null}
      <div>
        <table className="w-full table-fixed text-sm break-words">
          <thead>
            <tr className="text-left text-fg-muted">
              <th scope="col" className="py-1 pr-3 font-medium">
                {t("projects.name")}
              </th>
              <th scope="col" className="py-1 pr-3 font-medium">
                {t("projects.status")}
              </th>
              <th scope="col" className="hidden py-1 pr-3 font-medium sm:table-cell">
                {t("projects.branchColumn")}
              </th>
              <th scope="col" className="hidden py-1 pr-3 font-medium sm:table-cell">
                {t("projects.engine")}
              </th>
              <th scope="col" className="py-1 pr-3 font-medium">
                <span className="sr-only">{t("settings.actions")}</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {shown.rows.map((project) => (
              <tr key={project.id} className="border-t border-border" data-testid="project-row">
                <td className="py-2 pr-3">
                  {project.status === "ready" ? (
                    <Link
                      to="/$workspace/code/$project"
                      params={{ workspace: props.workspaceSlug, project: project.key }}
                      className="font-medium hover:underline"
                      aria-label={t("projects.open", { name: project.name })}
                    >
                      {project.name}
                    </Link>
                  ) : (
                    <span className="font-medium">{project.name}</span>
                  )}
                  <span className="ml-2 text-fg-muted">{project.key}</span>
                  {machineOf(project) ? (
                    <span className="ml-2 text-fg-muted" data-testid="project-machine">
                      {t("projects.on", { name: machineOf(project)?.name ?? "" })}
                    </span>
                  ) : null}
                </td>
                <td className="py-2 pr-3">
                  <Badge tone={STATUS_TONE[project.status]} data-testid="project-status">
                    {t(`projects.status.${project.status}`)}
                  </Badge>
                  {project.status_message ? (
                    <p className="mt-1 text-xs text-fg-muted" data-testid="project-message">
                      {project.status_message}
                    </p>
                  ) : null}
                </td>
                <td className="hidden py-2 pr-3 sm:table-cell">
                  {project.default_branch}
                  {project.head ? (
                    <span className="ml-1 font-mono text-fg-muted">{project.head.slice(0, 7)}</span>
                  ) : null}
                </td>
                <td className="hidden py-2 pr-3 sm:table-cell">{project.default_engine}</td>
                <td className="py-2 text-right">
                  {props.canDelete ? (
                    <Button
                      variant="danger"
                      size="sm"
                      aria-label={t("projects.deleteOf", { name: project.name })}
                      disabled={remove.isPending}
                      onClick={() =>
                        ask({
                          title: t("projects.deleteTitle", { name: project.name }),
                          words: t("projects.deleteWords"),
                          action: t("projects.deleteConfirm"),
                          onConfirm: () => remove.mutate(project.id),
                        })
                      }
                    >
                      {t("projects.delete")}
                    </Button>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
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
      {question}
    </section>
  );
}

type Source = "empty" | "clone" | "upload" | "template";
type Auth = "none" | "token" | "connection" | "deploy_key";

function DeployKeyCard(props: { workspaceId: string; canRotate: boolean }) {
  const queryClient = useQueryClient();
  const key = useQuery(deployKeyQuery(props.workspaceId));
  const [copied, setCopied] = useState(false);
  const rotate = useMutation({
    mutationFn: async () =>
      unwrap(
        await api.POST("/api/workspaces/{ws}/deploy-key/rotate", {
          params: { path: { ws: props.workspaceId } },
        }),
      ),
    onSuccess: async () => {
      setCopied(false);
      await queryClient.invalidateQueries({
        queryKey: ["workspace", props.workspaceId, "deploy-key"],
      });
    },
  });
  const { ask, question } = useConfirm();
  async function copy() {
    if (!key.data) return;
    try {
      await navigator.clipboard.writeText(key.data.public_key);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }
  return (
    <div className="flex flex-col gap-2 rounded border border-border bg-raised p-3">
      <h3 className="text-sm font-semibold">{t("projects.deployKeyHeading")}</h3>
      <Loaded query={key}>
        {(data) => (
          <pre className="whitespace-pre-wrap break-all text-xs">
            <code data-testid="deploy-key">{data.public_key}</code>
          </pre>
        )}
      </Loaded>
      <p className="text-xs text-fg-muted">
        {t("projects.deployKeyHint")}
        {key.data ? <span className="ml-1 font-mono">{key.data.fingerprint}</span> : null}
      </p>
      <div className="flex items-center gap-2">
        <Button size="sm" disabled={!key.data} onClick={() => void copy()}>
          {t("common.copy")}
        </Button>
        {copied ? (
          <span role="status" className="text-sm text-fg-muted">
            {t("projects.copied")}
          </span>
        ) : null}
        {props.canRotate ? (
          <Button
            size="sm"
            variant="ghost"
            disabled={rotate.isPending}
            onClick={() =>
              ask({
                title: t("projects.rotateTitle"),
                words: t("projects.rotateWords"),
                action: t("projects.rotateKey"),
                onConfirm: () => rotate.mutate(),
              })
            }
          >
            {t("projects.rotateKey")}
          </Button>
        ) : null}
      </div>
      {rotate.error ? (
        <p role="alert" className="text-sm text-danger">
          {message(rotate.error)}
        </p>
      ) : null}
      {question}
    </div>
  );
}

/** How many answers in a row may be lost, half a second apart, before the wait is given up. */
const LOST_ANSWERS = 60;

/**
 * Until the project's setup has ended, one way or the other. How long that may take is the api's to
 * say, and it does end it: a first project waits for the runner image (ADR-0205). `onWait` hears
 * what it is waiting for. A wait that long outlives a network that goes for a moment: only the api's own
 * word that there is no such project, or a silence, ends it.
 */
async function waitUntilReady(
  workspaceId: string,
  projectId: string,
  onWait: (message: string | null) => void,
): Promise<ProjectRow> {
  let lost = 0;
  for (;;) {
    let project: ProjectRow | null = null;
    try {
      project = unwrap(
        await api.GET("/api/workspaces/{ws}/projects/{project}", {
          params: { path: { ws: workspaceId, project: projectId } },
        }),
      );
      lost = 0;
    } catch (error) {
      const refused = error instanceof RequestFailed && error.status < 500;
      if (refused || ++lost > LOST_ANSWERS) throw error;
    }
    if (project?.status === "ready") return project;
    if (project?.status === "error") throw new Error(project.status_message ?? t("common.error"));
    if (project) onWait(project.status_message);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

/** Makes a file input pick a folder. Every browser knows it, and React's types do not. */
const PICKS_A_FOLDER = { webkitdirectory: "" };

/** Files on their way into a project, each at the path it gets there. */
type Upload = { path: string; file: File };

/**
 * A chosen folder as a project: what is in it, where it is in it. The folder's own name is left off,
 * since the project is that folder, and so is its `.git`, which the runner keeps for itself.
 */
export function folderUploads(files: readonly File[]): Upload[] {
  return files
    .map((file) => ({
      // A phone's browser that picks files all the same says no path.
      path: file.webkitRelativePath.split("/").slice(1).join("/") || file.name,
      file,
    }))
    .filter(({ path }) => path.split("/")[0] !== ".git");
}

/** What one request holds before the next begins: the api takes 128 MB, and a folder can be more. */
const UPLOAD_BYTES = 32 * 1024 * 1024;

/** The devcontainer goes in the last one: its command runs once it is there, and needs the others. */
export function uploadBatches(uploads: readonly Upload[]): Upload[][] {
  const batches: Upload[][] = [];
  let size = Number.POSITIVE_INFINITY;
  const isLast = ({ path }: Upload) => /^\.devcontainer(\/devcontainer)?\.json$/.test(path);
  const ordered = [...uploads.filter((one) => !isLast(one)), ...uploads.filter(isLast)];
  for (const upload of ordered) {
    if (size + upload.file.size > UPLOAD_BYTES) {
      batches.push([]);
      size = 0;
    }
    batches.at(-1)?.push(upload);
    size += upload.file.size;
  }
  return batches;
}

/** Each file is one multipart part named `file`; its filename carries the path inside the project. */
function uploadForm(uploads: readonly Upload[]): FormData {
  const form = new FormData();
  for (const { path, file } of uploads) form.append("file", file, path);
  return form;
}

export function NewProjectSection(props: { workspaceId: string; canRotateKey: boolean }) {
  useLiveRunners(props.workspaceId);
  const queryClient = useQueryClient();
  const [source, setSource] = useState<Source>("empty");
  const [auth, setAuth] = useState<Auth>("none");
  const [connectionId, setConnectionId] = useState("");
  const [templateId, setTemplateId] = useState("");
  const [machineId, setMachineId] = useState("");
  const [files, setFiles] = useState<Upload[]>([]);
  const [folder, setFolder] = useState<Upload[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const invalidate = () =>
    queryClient.invalidateQueries({ queryKey: ["workspace", props.workspaceId, "projects"] });
  // The services this workspace is connected to (task 1.16): cloning through one is how a private
  // repository arrives without anybody pasting a token into Perch a second time.
  const connections = useQuery(connectionsQuery(props.workspaceId));
  // The machines this person has connected themselves: a project goes on one when they say so, and to
  // the workspace's runner otherwise (ADR-0205).
  const me = useQuery(meQuery).data;
  const machines = (useQuery(runnersQuery(props.workspaceId)).data ?? []).filter(
    (one) => one.kind !== "hosted" && me !== undefined && one.owner_user_id === me.id,
  );
  // The starter stacks (task 4.8): the same list for every workspace, so it is fetched once.
  const templates = useQuery(templatesQuery());

  const create = useMutation({
    mutationFn: async (form: FormData) => {
      const name = String(form.get("name") ?? "").trim();
      const branch = String(form.get("branch") ?? "").trim();
      const where = machineId ? { runner_id: machineId } : {};
      if (source === "clone") {
        const token = String(form.get("token") ?? "");
        const authBody =
          auth === "token"
            ? { kind: "token" as const, token }
            : auth === "connection"
              ? { kind: "connection" as const, connection_id: connectionId }
              : auth === "deploy_key"
                ? { kind: "deploy_key" as const }
                : undefined;
        return unwrap(
          await api.POST("/api/workspaces/{ws}/projects/clone", {
            params: { path: { ws: props.workspaceId } },
            body: {
              name,
              repo_url: String(form.get("repo_url") ?? "").trim(),
              ...(branch ? { branch } : {}),
              ...(authBody ? { auth: authBody } : {}),
              ...where,
            },
          }),
        );
      }
      if (source === "template") {
        return unwrap(
          await api.POST("/api/workspaces/{ws}/projects/template", {
            params: { path: { ws: props.workspaceId } },
            body: {
              name,
              template: templateId || (templates.data?.[0]?.id ?? ""),
              ...(branch ? { default_branch: branch } : {}),
              ...where,
            },
          }),
        );
      }
      const created = unwrap(
        await api.POST("/api/workspaces/{ws}/projects", {
          params: { path: { ws: props.workspaceId } },
          body: {
            name,
            source,
            ...(source === "empty" && branch ? { default_branch: branch } : {}),
            ...where,
          },
        }),
      );
      const uploads = [...folder, ...files];
      if (source === "upload" && uploads.length > 0) {
        await invalidate();
        const uploading = t("projects.uploading", { count: uploads.length });
        setNotice(uploading);
        await waitUntilReady(props.workspaceId, created.id, (why) => setNotice(why ?? uploading));
        setNotice(uploading);
        for (const batch of uploadBatches(uploads)) {
          unwrap(
            await api.POST("/api/workspaces/{ws}/projects/{project}/files", {
              params: { path: { ws: props.workspaceId, project: created.id } },
              // openapi-fetch serializes the typed body; the wire format is multipart.
              body: { file: [] },
              bodySerializer: () => uploadForm(batch),
            }),
          );
        }
        setNotice(t("projects.uploaded", { count: uploads.length }));
      }
      return created;
    },
    onSuccess: async () => {
      setError(null);
      setFiles([]);
      setFolder([]);
      await invalidate();
    },
    onError: (err) => {
      setNotice(null);
      setError(err instanceof Error ? err.message : message(err));
    },
  });

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    setNotice(null);
    create.mutate(new FormData(form), { onSuccess: () => form.reset() });
  }
  function onFiles(event: ChangeEvent<HTMLInputElement>) {
    const chosen = Array.from(event.currentTarget.files ?? []);
    setFiles(chosen.map((file) => ({ path: file.name, file })));
  }
  function onFolder(event: ChangeEvent<HTMLInputElement>) {
    setFolder(folderUploads(Array.from(event.currentTarget.files ?? [])));
  }

  const sources: Source[] = ["empty", "template", "clone", "upload"];
  const auths: Auth[] = ["none", "token", "connection", "deploy_key"];
  const authKey = (value: Auth) => (value === "deploy_key" ? "deployKey" : value);
  return (
    <section aria-labelledby="new-project-heading" className="flex max-w-2xl flex-col gap-3">
      <h2 id="new-project-heading" className="text-md font-semibold">
        {t("projects.newHeading")}
      </h2>
      <form onSubmit={onSubmit} className="flex flex-col gap-3">
        <Field id="project-name" label={t("projects.name")}>
          {(control) => (
            <Input {...control} name="name" required maxLength={80} autoComplete="off" />
          )}
        </Field>
        <fieldset className="flex flex-col gap-1">
          <legend className="mb-1 text-sm font-medium">{t("projects.source")}</legend>
          <div className="flex flex-wrap gap-4">
            {sources.map((value) => (
              <label key={value} className="flex items-center gap-2 text-sm">
                <input
                  type="radio"
                  name="source"
                  value={value}
                  checked={source === value}
                  onChange={() => {
                    setSource(value);
                    // The pickers come back empty, so nothing they no longer show is sent.
                    setFiles([]);
                    setFolder([]);
                  }}
                />
                {t(`projects.source.${value}`)}
              </label>
            ))}
          </div>
        </fieldset>
        {source === "empty" ? (
          <Field id="project-default-branch" label={t("projects.defaultBranch")}>
            {(control) => (
              <Input
                {...control}
                name="branch"
                placeholder={t("projects.branchPlaceholder")}
                maxLength={200}
                autoComplete="off"
              />
            )}
          </Field>
        ) : null}
        {source === "clone" ? (
          <>
            <Field
              id="project-repo-url"
              label={t("projects.repoUrl")}
              hint={t("projects.repoUrlHint")}
            >
              {(control) => (
                <Input {...control} name="repo_url" required maxLength={2048} autoComplete="off" />
              )}
            </Field>
            <Field id="project-branch" label={t("projects.branch")}>
              {(control) => <Input {...control} name="branch" maxLength={200} autoComplete="off" />}
            </Field>
            <Field id="project-auth" label={t("projects.auth")}>
              {(control) => (
                <select
                  {...control}
                  name="auth"
                  value={auth}
                  onChange={(event) => setAuth(event.currentTarget.value as Auth)}
                  className="min-h-row rounded border border-border bg-surface px-2 text-md"
                >
                  {auths.map((value) => (
                    <option key={value} value={value}>
                      {t(`projects.auth.${authKey(value)}`)}
                    </option>
                  ))}
                </select>
              )}
            </Field>
            {auth === "token" ? (
              <Field id="project-token" label={t("projects.token")} hint={t("projects.tokenHint")}>
                {(control) => (
                  <Input {...control} name="token" type="password" required autoComplete="off" />
                )}
              </Field>
            ) : null}
            {auth === "connection" ? (
              <Field
                id="project-connection"
                label={t("projects.connection")}
                hint={t("projects.connectionHint")}
              >
                {(control) => (
                  <select
                    {...control}
                    name="connection_id"
                    required
                    value={connectionId}
                    onChange={(event) => setConnectionId(event.currentTarget.value)}
                    className="min-h-row rounded border border-border bg-surface px-2 text-md"
                  >
                    <option value="">{t("projects.connectionPick")}</option>
                    {(connections.data ?? []).map((row) => (
                      <option key={row.id} value={row.id}>
                        {row.provider_name} · {row.account ?? row.provider}
                      </option>
                    ))}
                  </select>
                )}
              </Field>
            ) : null}
            {auth === "connection" ? <Loaded query={connections}>{() => null}</Loaded> : null}
            {auth === "deploy_key" ? (
              <DeployKeyCard workspaceId={props.workspaceId} canRotate={props.canRotateKey} />
            ) : null}
          </>
        ) : null}
        {source === "template" ? (
          <Field
            id="project-template"
            label={t("projects.template")}
            hint={t("projects.templateHint")}
          >
            {(control) => (
              <select
                {...control}
                name="template"
                required
                value={templateId}
                onChange={(event) => setTemplateId(event.currentTarget.value)}
                className="min-h-row rounded border border-border bg-surface px-2 text-md"
              >
                <option value="">{t("projects.templatePick")}</option>
                {(templates.data ?? []).map((one) => (
                  <option key={one.id} value={one.id}>
                    {one.name} — {one.description}
                  </option>
                ))}
              </select>
            )}
          </Field>
        ) : null}
        {source === "template" ? <Loaded query={templates}>{() => null}</Loaded> : null}
        {source === "upload" ? (
          <>
            <Field id="project-folder" label={t("projects.folder")} hint={t("projects.folderHint")}>
              {(control) => (
                <input
                  {...control}
                  type="file"
                  name="folder"
                  {...PICKS_A_FOLDER}
                  onChange={onFolder}
                  className="text-sm"
                />
              )}
            </Field>
            <Field id="project-files" label={t("projects.files")} hint={t("projects.filesHint")}>
              {(control) => (
                <input
                  {...control}
                  type="file"
                  name="files"
                  multiple
                  onChange={onFiles}
                  className="text-sm"
                />
              )}
            </Field>
          </>
        ) : null}
        {machines.length > 0 ? (
          <Field id="project-runner" label={t("projects.runsOn")} hint={t("projects.runsOnHint")}>
            {(control) => (
              <select
                {...control}
                name="runner_id"
                value={machineId}
                onChange={(event) => setMachineId(event.currentTarget.value)}
                className="min-h-row rounded border border-border bg-surface px-2 text-md"
              >
                <option value="">{t("projects.runsOnWorkspace")}</option>
                {machines.map((one) => (
                  <option key={one.id} value={one.id} disabled={!one.connected}>
                    {one.connected ? one.name : t("projects.runsOnOffline", { name: one.name })}
                  </option>
                ))}
              </select>
            )}
          </Field>
        ) : null}
        {error ? (
          <p role="alert" className="text-sm text-danger">
            {error}
          </p>
        ) : null}
        {notice ? (
          <p role="status" className="text-sm text-fg-muted">
            {notice}
          </p>
        ) : null}
        <div>
          <Button type="submit" variant="primary" disabled={create.isPending}>
            {create.isPending ? t("projects.creating") : t("projects.create")}
          </Button>
        </div>
      </form>
    </section>
  );
}

/** Code mode's main column until the editor lands: the projects and the form. */
/**
 * A project's environment (spec §5.7 "encrypted per-project env"; task 2.13). Keys and where they
 * came from: the values are write-only, here as everywhere else.
 */
function EnvCard(props: { workspaceId: string }) {
  const queryClient = useQueryClient();
  const id = useId();
  const projects = useQuery(projectsQuery(props.workspaceId)).data ?? [];
  const ready = projects.filter((one) => one.status === "ready");
  const [chosen, setChosen] = useState("");
  const projectId = chosen || (ready[0]?.id ?? "");
  const vars = useQuery(projectEnvQuery(props.workspaceId, projectId));
  const rows = vars.data ?? [];
  const { ask, question } = useConfirm();
  const [key, setKey] = useState("");
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);

  const write = useMutation({
    mutationFn: async (body: { vars: { key: string; value: string }[]; remove?: string[] }) =>
      unwrap(
        await api.PUT("/api/workspaces/{ws}/projects/{project}/env", {
          params: { path: { ws: props.workspaceId, project: projectId } },
          body,
        }),
      ),
    onSuccess: async () => {
      setError(null);
      setKey("");
      setValue("");
      await queryClient.invalidateQueries({
        queryKey: ["workspace", props.workspaceId, "project", projectId, "env"],
      });
    },
    onError: (err: unknown) =>
      setError(err instanceof RequestFailed ? err.message : t("common.error")),
  });

  if (ready.length === 0) return null;
  return (
    <section aria-labelledby="env-heading" className="flex flex-col gap-2">
      <h2 id="env-heading" className="text-md font-semibold">
        {t("env.title")}
      </h2>
      <p className="max-w-prose text-sm text-fg-muted">{t("env.hint")}</p>
      <div className="flex flex-wrap items-center gap-2">
        <label htmlFor={`${id}-project`} className="text-sm font-medium">
          {t("env.project")}
        </label>
        <select
          id={`${id}-project`}
          className="h-8 rounded border border-border bg-surface px-2 text-md"
          value={projectId}
          onChange={(event) => setChosen(event.target.value)}
        >
          {ready.map((one) => (
            <option key={one.id} value={one.id}>
              {one.name}
            </option>
          ))}
        </select>
      </div>
      {rows.length === 0 ? (
        <Loaded query={vars}>
          {() => <p className="text-sm text-fg-subtle">{t("env.empty")}</p>}
        </Loaded>
      ) : (
        <ul aria-label={t("env.title")} className="flex flex-col gap-1">
          {rows.map((one) => (
            <li
              key={one.key}
              data-testid="env-var"
              className="flex items-center gap-2 rounded border border-border px-2 py-1 text-sm"
            >
              <span className="font-mono">{one.key}</span>
              <span className="text-fg-muted">
                {t(`env.source.${one.source}` as "env.source.manual")}
              </span>
              <Button
                size="sm"
                variant="ghost"
                className="ml-auto"
                aria-label={t("env.remove", { key: one.key })}
                disabled={write.isPending}
                onClick={() =>
                  ask({
                    title: t("env.removeTitle", { key: one.key }),
                    words: t("env.removeWords"),
                    action: t("projects.delete"),
                    onConfirm: () => write.mutate({ vars: [], remove: [one.key] }),
                  })
                }
              >
                {t("projects.delete")}
              </Button>
            </li>
          ))}
        </ul>
      )}
      {question}
      <form
        aria-label={t("env.title")}
        className="flex flex-wrap items-end gap-2"
        onSubmit={(event: FormEvent) => {
          event.preventDefault();
          write.mutate({ vars: [{ key: key.trim(), value }] });
        }}
      >
        <Field id={`${id}-key`} label={t("env.key")}>
          {(control) => (
            <Input
              {...control}
              className="w-48 font-mono"
              value={key}
              required
              onChange={(event) => setKey(event.target.value)}
            />
          )}
        </Field>
        <Field id={`${id}-value`} label={t("env.value")}>
          {(control) => (
            <Input
              {...control}
              type="password"
              className="w-64"
              value={value}
              onChange={(event) => setValue(event.target.value)}
            />
          )}
        </Field>
        <Button type="submit" size="sm" variant="primary" disabled={write.isPending}>
          {write.isPending ? t("env.adding") : t("env.add")}
        </Button>
      </form>
      {error ? (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      ) : null}
    </section>
  );
}

export function ProjectsMain(props: {
  workspaceId: string;
  workspaceSlug: string;
  canAdmin: boolean;
}) {
  return (
    <div className="flex flex-col gap-8 p-4">
      <ProjectList
        workspaceId={props.workspaceId}
        workspaceSlug={props.workspaceSlug}
        canDelete={props.canAdmin}
      />
      <EnvCard workspaceId={props.workspaceId} />
      <NewProjectSection workspaceId={props.workspaceId} canRotateKey={props.canAdmin} />
    </div>
  );
}
