/**
 * The Git panel (spec §4 "drawer: terminal, console, git, problems"; §5.1; task 1.20).
 *
 * What changed, what to include, a message you can write or have written for you, and the two
 * buttons that get it somewhere else: Push, and Open PR. Everything runs on the project's runner;
 * the credentials for the last two come from a connection and are minted for that one call.
 */
import "@perch/ui/i18n/code";
import { Badge, Button, Field, Input, t } from "@perch/ui";
import { VirtualList } from "@perch/ui/virtual-list";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useId, useMemo, useState } from "react";
import { type Checked, Checklist, checkedRows } from "../components/checklist.tsx";
import { Loaded } from "../components/loaded.tsx";
import { api, RequestFailed, unwrap } from "../lib/api.ts";
import { connectionsQuery, gitBranchesQuery, gitStatusQuery } from "../lib/queries.ts";
import { type Dropped, useDiscardQuestion } from "./discard.tsx";
import { refreshAfterGit } from "./git-refresh.ts";
import { RepoAddress } from "./repo-address.tsx";

function message(error: unknown): string {
  return error instanceof RequestFailed ? error.message : t("common.error");
}

/** What the scanner found, when a commit was stopped by one (task 2.12). */
export type SecretFinding = { name: string; path: string; line: number; sample: string };

export function findingsIn(error: unknown): SecretFinding[] {
  if (!(error instanceof RequestFailed) || error.code !== "policy_violation") return [];
  const found = error.details?.findings;
  if (!Array.isArray(found)) return [];
  return found.filter(
    (one): one is SecretFinding =>
      typeof one === "object" &&
      one !== null &&
      typeof (one as SecretFinding).path === "string" &&
      typeof (one as SecretFinding).name === "string",
  );
}

/** What a refusal is about, a change or a branch, when an admin may let it past (ADR-0227). */
function refusalIn(error: unknown): { change: string; branch: string } | null {
  if (!(error instanceof RequestFailed) || error.code !== "policy_violation") return null;
  const { rule, change, branch } = error.details ?? {};
  if (typeof rule !== "string") return null;
  return {
    change: typeof change === "string" ? change : "",
    branch: typeof branch === "string" ? branch : "",
  };
}

/** Letting one refused thing past, with the reason that goes in the audit log. */
function OverrideForm(props: {
  canAdmin: boolean;
  label: string;
  pending: boolean;
  onOverride: (reason: string) => void;
}) {
  const id = useId();
  const [reason, setReason] = useState("");
  if (!props.canAdmin) {
    return <p className="text-sm text-fg-muted">{t("git.override.member")}</p>;
  }
  return (
    <form
      className="flex flex-wrap items-end gap-2"
      onSubmit={(event: FormEvent) => {
        event.preventDefault();
        if (reason.trim().length >= 3) props.onOverride(reason.trim());
      }}
    >
      <Field id={id} label={t("git.override.reason")} hint={t("git.override.hint")}>
        {(control) => (
          <Input
            {...control}
            value={reason}
            maxLength={500}
            onChange={(event) => setReason(event.target.value)}
            className="w-64 max-w-full"
          />
        )}
      </Field>
      <Button
        type="submit"
        size="sm"
        variant="danger"
        disabled={props.pending || reason.trim().length < 3}
      >
        {props.label}
      </Button>
    </form>
  );
}

/** The letter git uses for a change, as a word. */
function statusLabel(file: { index: string; working_tree: string }): string {
  const code = (file.working_tree.trim() || file.index.trim() || "?").toUpperCase();
  const key = ["M", "A", "D", "R", "?"].includes(code) ? code : "M";
  return t(`git.status.${key}` as "git.status.M");
}

/** What a sync did to the bots this repository defines, in one line. */
function botsNote(synced: { added: string[]; updated: string[]; removed: string[] }): string {
  return t("git.botsSynced", {
    added: synced.added.length,
    updated: synced.updated.length,
    removed: synced.removed.length,
  });
}

export function GitPanel(props: {
  workspaceId: string;
  projectId: string;
  /** Whether they may let a refusal past, which the api asks again. */
  canAdmin?: boolean;
}) {
  const queryClient = useQueryClient();
  const status = useQuery(gitStatusQuery(props.workspaceId, props.projectId));
  const branches = useQuery(gitBranchesQuery(props.workspaceId, props.projectId));
  const connections = useQuery(connectionsQuery(props.workspaceId));
  /** The files somebody ticked; null while nobody has, which is everything (docs/git.md). */
  const [ticked, setTicked] = useState<string[] | null>(null);
  const [text, setText] = useState("");
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [blocked, setBlocked] = useState<SecretFinding[]>([]);
  /** The change that was refused, which is the one an admin lets past, and no other. */
  const [refused, setRefused] = useState("");
  /** What the policy said to a push, and of which branch: another may be checked out by now. */
  const [held, setHeld] = useState<{ why: string; branch: string } | null>(null);
  /** Bot directories the last sync could not read (task 3.1). */
  const [botErrors, setBotErrors] = useState<{ handle: string; error: string }[]>([]);
  /** What preflight said of the last push, whether it went or not (task 3.21). */
  const [checked, setChecked] = useState<{
    passed: boolean;
    went: boolean;
    rows: Checked[];
  } | null>(null);
  const [connectionId, setConnectionId] = useState("");
  const [newBranch, setNewBranch] = useState("");
  const [prTitle, setPrTitle] = useState("");
  const messageId = useId();
  const branchId = useId();
  const prId = useId();

  const files = useMemo(() => status.data?.files ?? [], [status.data]);
  const paths = useMemo(() => files.map((file) => file.path), [files]);
  // A file that is not changed any more is not part of the choice, and the rest of it stands. What
  // is left of a choice can be nothing: that is not "everything", however it came about.
  const selected = useMemo(() => {
    if (!ticked) return null;
    const all = new Set(ticked);
    return paths.filter((path) => all.has(path));
  }, [ticked, paths]);
  const chosen = selected ?? paths;
  const only = selected ? { paths: selected } : {};

  const refresh = (options: Parameters<typeof refreshAfterGit>[3] = {}) =>
    refreshAfterGit(queryClient, props.workspaceId, props.projectId, options);

  const draft = useMutation({
    mutationFn: async () =>
      unwrap(
        await api.POST("/api/workspaces/{ws}/projects/{project}/git/message", {
          params: { path: { ws: props.workspaceId, project: props.projectId } },
          body: only,
        }),
      ),
    onSuccess: (drafted) => {
      setText(drafted.message);
      setError(null);
    },
    onError: (err: unknown) => setError(message(err)),
  });

  const commit = useMutation({
    mutationFn: async (override?: { reason: string; change: string }) =>
      unwrap(
        await api.POST("/api/workspaces/{ws}/projects/{project}/git/commit", {
          params: { path: { ws: props.workspaceId, project: props.projectId } },
          body: { message: text.trim(), ...only, ...(override ? { override } : {}) },
        }),
      ),
    onSuccess: async (made) => {
      setNote(t("git.committed", { commit: made.commit.slice(0, 7) }));
      setError(null);
      setBlocked([]);
      setText("");
      setTicked(null);
      await refresh();
    },
    onError: (err: unknown) => {
      // A commit stopped by the scanner is a card, not a line of red text (spec §5.7; task 2.12).
      const found = findingsIn(err);
      setBlocked(found);
      setRefused(refusalIn(err)?.change ?? "");
      setError(found.length > 0 ? null : message(err));
    },
  });

  /** A push that is starting: what the last one said is not about it. */
  const pushing = () => {
    setNote(null);
    setError(null);
    setChecked(null);
  };
  const wentWith = (preflight: { passed: boolean; rows: unknown } | undefined) => {
    if (preflight) {
      setChecked({ passed: preflight.passed, went: true, rows: checkedRows(preflight.rows) });
    }
  };
  const refusedWith = (err: unknown) => {
    setError(message(err));
    const rows = checkedRows(err instanceof RequestFailed ? err.details?.preflight : null);
    if (rows.length > 0) setChecked({ passed: false, went: false, rows });
  };

  const push = useMutation({
    mutationFn: async (past?: { branch: string; reason: string }) =>
      unwrap(
        await api.POST("/api/workspaces/{ws}/projects/{project}/git/push", {
          params: { path: { ws: props.workspaceId, project: props.projectId } },
          body: {
            ...(connectionId ? { connection_id: connectionId } : {}),
            ...(past?.branch ? { branch: past.branch } : {}),
            ...(past ? { override: { reason: past.reason } } : {}),
          },
        }),
      ),
    onMutate: pushing,
    onSuccess: async (pushed) => {
      wentWith(pushed.preflight);
      const { bots } = pushed;
      const synced = bots && bots.added.length + bots.updated.length + bots.removed.length > 0;
      setNote(
        [t("git.pushed", { remote: pushed.remote }), ...(synced ? [botsNote(bots)] : [])].join(
          ". ",
        ),
      );
      setBotErrors(bots?.failed ?? []);
      setHeld(null);
      await refresh();
    },
    onError: (err: unknown) => {
      const stopped = refusalIn(err);
      setHeld(stopped && { why: message(err), branch: stopped.branch });
      if (!stopped) refusedWith(err);
    },
  });

  /**
   * A push of the default branch reloads this project's spec bots on its own (spec §5.3; task 3.1),
   * and says above what came of it. This is for when
   * the files changed without one — a pull, an edit in the editor — and for seeing what went wrong
   * with a bot the repository defines.
   */
  const reloadBots = useMutation({
    mutationFn: async () =>
      unwrap(
        await api.POST("/api/workspaces/{ws}/projects/{project}/bots/reload", {
          params: { path: { ws: props.workspaceId, project: props.projectId } },
        }),
      ),
    onSuccess: (synced) => {
      setError(null);
      setNote(botsNote(synced));
      setBotErrors(synced.failed);
    },
    onError: (err: unknown) => setError(message(err)),
  });

  const openPr = useMutation({
    mutationFn: async () =>
      unwrap(
        await api.POST("/api/workspaces/{ws}/projects/{project}/pull-request", {
          params: { path: { ws: props.workspaceId, project: props.projectId } },
          body: { connection_id: connectionId, title: prTitle.trim() || text.split("\n")[0] || "" },
        }),
      ),
    onMutate: pushing,
    onSuccess: (pr) => {
      wentWith(pr.preflight);
      setNote(t("git.prOpened", { number: pr.number }));
      setPrTitle("");
    },
    onError: refusedWith,
  });

  const branch = useMutation({
    mutationFn: async ({ name, create }: { name: string; create: boolean; dropped?: Dropped }) =>
      unwrap(
        await api.POST("/api/workspaces/{ws}/projects/{project}/git/branches", {
          params: { path: { ws: props.workspaceId, project: props.projectId } },
          body: { name, create },
        }),
      ),
    onSuccess: async (_made, { create, dropped }) => {
      setError(null);
      setNewBranch("");
      // Switching to a branch that exists changes the files: the tree and the open buffers follow.
      await refresh({ checkout: !create, ...(dropped ? { dropped } : {}) });
    },
    onError: (err: unknown) => setError(message(err)),
  });

  const { ask, question } = useDiscardQuestion(props.projectId);
  /** Every tab is loaded again from the other branch, so what is not saved would go with this one. */
  const switchTo = async (name: string) => {
    const dropped = await ask();
    if (dropped) branch.mutate({ name, create: false, dropped });
  };

  if (status.isError && !status.data) {
    return (
      <div className="flex flex-col gap-3 p-3">
        <h2 className="text-md font-semibold">{t("git.title")}</h2>
        <Loaded query={status}>{() => null}</Loaded>
        {/* The Pull Requests page needs no checkout, and goes by this address. */}
        <RepoAddress workspaceId={props.workspaceId} projectId={props.projectId} />
      </div>
    );
  }

  const current = status.data?.branch ?? branches.data?.current ?? "";
  const usable = connections.data ?? [];

  return (
    <section aria-label={t("git.title")} className="flex h-full flex-col gap-3 overflow-auto p-3">
      <div className="flex flex-wrap items-end gap-2">
        <label className="flex flex-col gap-1 text-sm">
          <span className="text-fg-muted">{t("git.branch")}</span>
          <select
            id={branchId}
            aria-label={t("git.branch")}
            className="h-8 min-w-40 rounded-md border border-border bg-surface px-2 text-sm"
            value={current}
            onChange={(event) => void switchTo(event.target.value)}
          >
            {(branches.data?.branches ?? [current]).filter(Boolean).map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
        </label>
        <form
          className="flex items-end gap-1"
          onSubmit={(event: FormEvent) => {
            event.preventDefault();
            if (newBranch.trim()) branch.mutate({ name: newBranch.trim(), create: true });
          }}
        >
          <Field id={`${branchId}-new`} label={t("git.branchNew")}>
            {(control) => (
              <Input
                {...control}
                value={newBranch}
                placeholder={t("git.newBranchPlaceholder")}
                onChange={(event) => setNewBranch(event.target.value)}
                className="w-48"
              />
            )}
          </Field>
          <Button type="submit" size="sm" variant="ghost" disabled={!newBranch.trim()}>
            {t("git.branchCreate")}
          </Button>
        </form>
        {status.data && (status.data.ahead > 0 || status.data.behind > 0) ? (
          <p className="text-sm text-fg-muted">
            {t("git.tracking", { ahead: status.data.ahead, behind: status.data.behind })}
          </p>
        ) : null}
      </div>

      <RepoAddress workspaceId={props.workspaceId} projectId={props.projectId} />

      <div className="flex flex-col gap-1">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-sm font-semibold">{t("git.changes")}</h3>
          {files.length > 0 ? (
            <div className="flex items-center gap-1">
              <span className="text-sm text-fg-muted">
                {t("git.stagedCount", { count: chosen.length })}
              </span>
              <Button size="sm" variant="ghost" onClick={() => setTicked(paths)}>
                {t("git.selectAll")}
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setTicked([])}>
                {t("git.selectNone")}
              </Button>
            </div>
          ) : null}
        </div>
        {files.length === 0 ? (
          <Loaded query={status}>
            {() => (
              <p role="status" className="text-sm text-fg-subtle">
                {t("git.clean")}
              </p>
            )}
          </Loaded>
        ) : (
          // A refactor can touch thousands of files; the panel renders the window (ADR-0113).
          <VirtualList
            rows={files}
            label={t("git.changes")}
            keyOf={(file) => file.path}
            estimateSize={24}
            className="max-h-[40vh]"
          >
            {(file) => (
              <div className="flex items-center gap-2 py-0.5 text-sm">
                <input
                  type="checkbox"
                  aria-label={file.path}
                  checked={selected?.includes(file.path) ?? false}
                  onChange={(event) => {
                    const rest = (selected ?? []).filter((path) => path !== file.path);
                    setTicked(event.target.checked ? [...rest, file.path] : rest);
                  }}
                />
                <span className="w-20 shrink-0 text-fg-muted">{statusLabel(file)}</span>
                <span className="truncate font-mono">{file.path}</span>
              </div>
            )}
          </VirtualList>
        )}
        {status.data?.truncated ? (
          <p role="status" className="text-sm text-fg-muted">
            {t("git.cut", { count: files.length })}
          </p>
        ) : null}
        {files.length > 0 && chosen.length === 0 ? (
          <p role="status" className="text-sm text-warning">
            {t(ticked?.length ? "git.selectionGone" : "git.selectedNone")}
          </p>
        ) : null}
      </div>

      <div className="flex flex-col gap-2">
        <Field id={messageId} label={t("git.message")}>
          {(control) => (
            <textarea
              {...control}
              rows={3}
              value={text}
              onChange={(event) => setText(event.target.value)}
              className="w-full rounded-md border border-border bg-surface p-2 font-mono text-sm"
            />
          )}
        </Field>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            variant="ghost"
            disabled={chosen.length === 0 || draft.isPending}
            onClick={() => draft.mutate()}
          >
            {draft.isPending ? t("git.drafting") : t("git.draft")}
          </Button>
          <Button
            size="sm"
            disabled={chosen.length === 0 || !text.trim() || commit.isPending}
            onClick={() => commit.mutate(undefined)}
          >
            {t("git.commit")}
          </Button>
          <label className="flex items-center gap-1 text-sm">
            <span className="text-fg-muted">{t("git.connection")}</span>
            <select
              aria-label={t("git.connection")}
              className="h-8 rounded-md border border-border bg-surface px-2 text-sm"
              value={connectionId}
              onChange={(event) => setConnectionId(event.target.value)}
            >
              <option value="">{t("git.connectionNone")}</option>
              {usable.map((row) => (
                <option key={row.id} value={row.id}>
                  {row.provider_name} · {row.account ?? row.provider}
                </option>
              ))}
            </select>
          </label>
          <Button
            size="sm"
            variant="ghost"
            disabled={push.isPending}
            onClick={() => push.mutate(undefined)}
          >
            {t("git.push")}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={reloadBots.isPending}
            onClick={() => reloadBots.mutate()}
          >
            {t("git.reloadBots")}
          </Button>
        </div>
        {botErrors.length > 0 ? (
          <ul aria-label={t("git.reloadBots")} className="flex flex-col gap-1">
            {botErrors.map((one) => (
              <li
                key={`${one.handle} ${one.error}`}
                data-testid="bot-sync-error"
                className="text-sm text-danger"
              >
                {t("git.botsFailed", { handle: one.handle, error: one.error })}
              </li>
            ))}
          </ul>
        ) : null}
        <form
          className="flex flex-wrap items-end gap-2"
          onSubmit={(event: FormEvent) => {
            event.preventDefault();
            openPr.mutate();
          }}
        >
          <Field id={prId} label={t("git.prTitle")}>
            {(control) => (
              <Input
                {...control}
                value={prTitle}
                onChange={(event) => setPrTitle(event.target.value)}
                className="w-64"
              />
            )}
          </Field>
          <Button
            type="submit"
            size="sm"
            variant="ghost"
            disabled={!connectionId || openPr.isPending}
          >
            {t("git.openPr")}
          </Button>
          {usable.length === 0 ? (
            <Loaded query={connections}>
              {() => <p className="text-sm text-fg-subtle">{t("git.noConnection")}</p>}
            </Loaded>
          ) : null}
        </form>
      </div>

      {blocked.length > 0 ? (
        <section
          role="alert"
          aria-label={t("git.secrets.title")}
          data-testid="secrets-card"
          className="flex flex-col gap-1 rounded border border-danger bg-raised p-2"
        >
          <h3 className="text-sm font-semibold text-danger">{t("git.secrets.title")}</h3>
          <ul className="flex flex-col gap-0.5 text-sm">
            {blocked.map((one) => (
              <li key={`${one.path}:${one.line}:${one.sample}`}>
                {t("git.secrets.found", {
                  name: one.name,
                  path: one.path,
                  line: one.line,
                  sample: one.sample,
                })}
              </li>
            ))}
          </ul>
          <p className="text-sm text-fg-muted">{t("git.secrets.hint")}</p>
          <OverrideForm
            key={refused}
            canAdmin={props.canAdmin === true}
            label={t("git.override.commit")}
            pending={commit.isPending || !text.trim()}
            onOverride={(reason) => commit.mutate({ reason, change: refused })}
          />
          <div>
            <Button size="sm" variant="ghost" onClick={() => setBlocked([])}>
              {t("git.secrets.dismiss")}
            </Button>
          </div>
        </section>
      ) : null}
      {held ? (
        <section
          role="alert"
          aria-label={t("git.held.title")}
          data-testid="held-card"
          className="flex flex-col gap-1 rounded border border-danger bg-raised p-2"
        >
          <h3 className="text-sm font-semibold text-danger">{t("git.held.title")}</h3>
          <p className="text-sm">{held.why}</p>
          <OverrideForm
            canAdmin={props.canAdmin === true}
            label={t("git.override.push")}
            pending={push.isPending}
            onOverride={(reason) => push.mutate({ branch: held.branch, reason })}
          />
          <div>
            <Button size="sm" variant="ghost" onClick={() => setHeld(null)}>
              {t("git.secrets.dismiss")}
            </Button>
          </div>
        </section>
      ) : null}
      {note ? (
        <p role="status" data-testid="git-note" className="text-sm text-success">
          {note}
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      ) : null}
      {checked && checked.rows.length > 0 ? (
        <section
          aria-label={t("git.preflight")}
          data-testid="git-preflight"
          className="flex flex-col gap-1 rounded border border-border bg-raised p-2"
        >
          <span className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-medium">{t("git.preflight")}</span>
            <Badge tone={checked.passed ? "success" : "danger"}>
              {checked.passed ? t("git.preflight.passed") : t("git.preflight.failed")}
            </Badge>
            {checked.passed ? null : (
              <span className="text-sm text-fg-muted">
                {t(checked.went ? "git.preflight.warned" : "git.preflight.blocked")}
              </span>
            )}
          </span>
          <Checklist label={t("git.preflight")} rows={checked.rows} />
        </section>
      ) : null}
      {question}
    </section>
  );
}
