import "@perch/ui/i18n/code";
import { Button, Input, t } from "@perch/ui";
import { EditorGroup, type EditorTab } from "@perch/ui/editor-group";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { NotLoaded } from "../components/not-loaded.tsx";
import { api, RequestFailed, unwrap } from "../lib/api.ts";
import { type FsFile, fsKey, fsReadQuery } from "../lib/queries.ts";
import { CodeEditor, type CodeEditorHandle } from "./code-editor.tsx";
import { ConflictDialog } from "./conflict-dialog.tsx";
import { onDisk } from "./disk-refresh.ts";
import { editorFor, isMarkdown, type OpenFile, useEditorStore } from "./editor-store.ts";
import { Markdown } from "./markdown.tsx";
import "./markdown.css";

/**
 * The editor for one project (task 1.6): tabs from the store, each file loaded through the api on
 * first open, edited in CodeMirror, saved with ⌘S or the Save button; markdown toggles between
 * source and preview; images and other binaries preview or explain themselves. A save names the
 * version it was made from, and one that would write over somebody else's change asks (ADR-0207).
 *
 * ⌘K on a selection asks the project's agent to rewrite it (task 1.14): the instruction goes in a
 * bar above the editor, the proposal lands in the buffer with the diff in place, and Accept keeps
 * it (⌘S still writes it) while Reject puts the original back.
 */

/** The life of one ⌘K edit. */
type InlineEdit =
  | { phase: "asking"; from: number; to: number; selection: string }
  | { phase: "running"; from: number; to: number; selection: string; instruction: string }
  | { phase: "proposed"; instruction: string };

/** The fence language for a file, so the agent sees the selection as code. */
function fenceFor(path: string): string | undefined {
  const dot = path.lastIndexOf(".");
  if (dot < 0 || dot === path.length - 1) return undefined;
  const extension = path.slice(dot + 1).toLowerCase();
  return /^[a-z0-9]+$/.test(extension) ? extension : undefined;
}

const IMAGE_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
  ico: "image/x-icon",
  avif: "image/avif",
  svg: "image/svg+xml",
};

function extension(path: string): string {
  return path.slice(path.lastIndexOf(".") + 1).toLowerCase();
}

function imageType(path: string): string | null {
  return IMAGE_TYPES[extension(path)] ?? null;
}

function dataUrl(file: Pick<OpenFile, "content" | "encoding">, type: string): string {
  if (file.encoding === "base64") return `data:${type};base64,${file.content}`;
  return `data:${type};charset=utf-8,${encodeURIComponent(file.content)}`;
}

function message(err: unknown): string {
  return err instanceof RequestFailed
    ? err.message
    : err instanceof Error
      ? err.message
      : t("common.error");
}

/** A picture of the project in a rendered page; its words until it is there, or when it is none. */
function ProjectImage(props: {
  workspaceId: string;
  projectId: string;
  path: string;
  alt: string;
}) {
  const type = imageType(props.path);
  const file = useQuery({
    ...fsReadQuery(props.workspaceId, props.projectId, props.path),
    enabled: type !== null,
  });
  if (!type || !file.data || file.data.truncated) return <span>{props.alt}</span>;
  return <img src={dataUrl(file.data, type)} alt={props.alt} className="max-w-full" />;
}

/** The file as the store has it now, whatever the pane was last drawn with. */
function openFile(projectId: string, path: string): OpenFile | undefined {
  return editorFor(useEditorStore.getState(), projectId).files.find((file) => file.path === path);
}

export function EditorPane(props: { workspaceId: string; projectId: string }) {
  const queryClient = useQueryClient();
  const editor = useEditorStore((state) => editorFor(state, props.projectId));
  const { open, close, select, loaded, failed, edit, markSaved, setPreview, revealed } =
    useEditorStore();
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** A save that was refused because the file had changed, until somebody says which one stays. */
  const [conflict, setConflict] = useState<{ path: string; now: FsFile | null } | null>(null);
  const editorRef = useRef<CodeEditorHandle>(null);
  const [inline, setInline] = useState<InlineEdit | null>(null);
  const [instruction, setInstruction] = useState("");
  const active = editor.files.find((file) => file.path === editor.active) ?? null;

  // Load every open file that has no content yet.
  useEffect(() => {
    for (const file of editor.files) {
      if (file.loaded) continue;
      queryClient
        .fetchQuery(fsReadQuery(props.workspaceId, props.projectId, file.path))
        .then((result) => loaded(props.projectId, file.path, result))
        .catch((err: unknown) => failed(props.projectId, file.path, message(err)));
    }
  }, [editor.files, failed, loaded, props.projectId, props.workspaceId, queryClient]);

  const save = useMutation({
    // One after the other: a second ⌘S goes by the version the first one made.
    scope: { id: `save:${props.projectId}` },
    mutationFn: async (wanted: { path: string; over?: FsFile | null }) => {
      const file = openFile(props.projectId, wanted.path);
      if (!file?.loaded || file.truncated || file.content === file.original) return null;
      // Over what was opened, or over what its person has just been shown; null is "over nothing".
      const base = wanted.over === undefined ? file : wanted.over;
      const match = base === null ? null : (base.version ?? undefined);
      const written = unwrap(
        await api.PUT("/api/workspaces/{ws}/projects/{project}/fs/write", {
          params: { path: { ws: props.workspaceId, project: props.projectId } },
          body: {
            path: file.path,
            content: file.content,
            encoding: file.encoding,
            ...(match === undefined ? {} : { if_match: match }),
          },
        }),
      );
      return { path: file.path, content: file.content, version: written.version };
    },
    onSuccess: (saved) => {
      if (!saved) return;
      // What was sent is on disk; anything typed since stays in the buffer, still dirty.
      markSaved(props.projectId, saved.path, saved.content, saved.version);
      setError(null);
      setNotice(t("editor.saved"));
      void queryClient.invalidateQueries({
        queryKey: [...fsKey(props.workspaceId, props.projectId), "read", saved.path],
      });
    },
    onError: async (err, wanted) => {
      if (!(err instanceof RequestFailed) || err.details?.reason !== "file_changed") {
        setError(message(err));
        return;
      }
      try {
        const now = await onDisk(queryClient, props.workspaceId, props.projectId, wanted.path);
        const mine = openFile(props.projectId, wanted.path);
        if (!mine) return;
        // The same text got there some other way: a save whose answer was lost, for one.
        if (now?.content === mine.content && now.encoding === mine.encoding) {
          loaded(props.projectId, wanted.path, now);
        } else setConflict({ path: wanted.path, now });
      } catch (failure) {
        setError(message(failure));
      }
    },
  });

  const onSave = useCallback(() => {
    const path = editorFor(useEditorStore.getState(), props.projectId).active;
    if (path) save.mutate({ path });
  }, [props.projectId, save]);

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), 2_000);
    return () => clearTimeout(timer);
  }, [notice]);

  // A file change or a tab switch drops a proposal nobody answered: its range no longer means
  // anything in the new document. This is the backstop for paths that change on their own (a
  // reload, a close); the handlers below reject first, while the proposal's own view is still
  // mounted and can put the original text back.
  const activePath = active?.path ?? null;
  // biome-ignore lint/correctness/useExhaustiveDependencies: the proposal belongs to the file it was made in
  useEffect(() => {
    setInline(null);
    setInstruction("");
  }, [activePath]);

  const runInlineEdit = useCallback(
    async (event: FormEvent) => {
      event.preventDefault();
      if (inline?.phase !== "asking" || !active) return;
      const asked = instruction.trim();
      if (!asked) return;
      setError(null);
      setInline({ ...inline, phase: "running", instruction: asked });
      try {
        const language = fenceFor(active.path);
        const result = unwrap(
          await api.POST("/api/workspaces/{ws}/projects/{project}/inline-edit", {
            params: { path: { ws: props.workspaceId, project: props.projectId } },
            body: {
              path: active.path,
              selection: inline.selection,
              instruction: asked,
              ...(language ? { language } : {}),
            },
          }),
        );
        if (!result.replacement) {
          setInline(null);
          setNotice(t("editor.inline.empty"));
          return;
        }
        // The person may have moved on while the agent was thinking. The file is checked first
        // because `active` here is the one the round started in, not the one on screen now.
        const now = editorFor(useEditorStore.getState(), props.projectId).active;
        if (now !== active.path) return;
        // And they may have typed: only replace the text we sent.
        const placed = editorRef.current?.propose(
          { from: inline.from, to: inline.to },
          result.replacement,
          inline.selection,
        );
        if (!placed) {
          setInline(null);
          setNotice(t("editor.inline.moved"));
          return;
        }
        setInline({ phase: "proposed", instruction: asked });
      } catch (failure) {
        setError(message(failure));
        setInline({ ...inline, phase: "asking" });
      }
    },
    [inline, instruction, active, props.workspaceId, props.projectId],
  );

  const resolveInline = useCallback((action: "accept" | "reject") => {
    editorRef.current?.resolve(action);
    setInline(null);
    setInstruction("");
  }, []);

  // Esc drops a proposal from wherever the person is — the buffer is what it is about, not the bar.
  useEffect(() => {
    if (inline?.phase !== "proposed") return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      resolveInline("reject");
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [inline?.phase, resolveInline]);

  const tabs: EditorTab[] = editor.files.map((file) => ({
    id: file.path,
    title: file.path.slice(file.path.lastIndexOf("/") + 1),
    dirty: file.content !== file.original,
  }));

  /**
   * Puts an unanswered proposal back before the editor showing it goes away. React runs the
   * child's teardown first, so an effect is too late: by then the view (and the original text it
   * held) is gone and the agent's rewrite would stay in the buffer (ADR-0080 §5).
   */
  const dropProposal = useCallback(() => {
    if (inline?.phase === "proposed") resolveInline("reject");
  }, [inline?.phase, resolveInline]);

  function onClose(path: string) {
    // Reject first, then ask: putting the original back may be exactly what makes the file clean,
    // and there is nothing to warn about losing then.
    if (path === editor.active) dropProposal();
    const file = openFile(props.projectId, path);
    if (file && file.content !== file.original && !window.confirm(t("editor.discardConfirm")))
      return;
    close(props.projectId, path);
  }

  const openPath = useCallback(
    (path: string, line?: number) =>
      useEditorStore.getState().open(props.projectId, path, line === undefined ? {} : { line }),
    [props.projectId],
  );
  const projectImage = useCallback(
    (path: string, alt: string) => (
      <ProjectImage
        workspaceId={props.workspaceId}
        projectId={props.projectId}
        path={path}
        alt={alt}
      />
    ),
    [props.workspaceId, props.projectId],
  );

  const dirty = active ? active.content !== active.original : false;
  const markdown = active ? isMarkdown(active.path) : false;
  const image = active ? imageType(active.path) : null;
  const refused = conflict ? openFile(props.projectId, conflict.path) : undefined;

  return (
    <EditorGroup
      tabs={tabs}
      activeId={editor.active}
      onSelect={(id) => {
        if (id !== editor.active) dropProposal();
        select(props.projectId, id);
      }}
      onClose={onClose}
      breadcrumbs={active?.path.split("/")}
      actions={
        active ? (
          <>
            {notice ? (
              <span role="status" className="text-xs text-fg-muted" data-testid="editor-notice">
                {notice}
              </span>
            ) : null}
            {error ? (
              <span role="alert" className="text-xs text-danger">
                {error}
              </span>
            ) : null}
            {markdown ? (
              <Button
                size="sm"
                variant="ghost"
                aria-pressed={active.preview}
                onClick={() => {
                  // Preview unmounts the editor, so a standing proposal goes back first.
                  dropProposal();
                  setPreview(props.projectId, active.path, !active.preview);
                }}
              >
                {active.preview ? t("editor.source") : t("editor.preview")}
              </Button>
            ) : null}
            <Button
              size="sm"
              variant="primary"
              disabled={!dirty || save.isPending || !active.loaded || active.truncated}
              onClick={onSave}
            >
              {t("editor.save")}
            </Button>
          </>
        ) : null
      }
    >
      {conflict && refused ? (
        <ConflictDialog
          path={conflict.path}
          mine={refused.content}
          now={conflict.now}
          onKeepMine={() => {
            setConflict(null);
            save.mutate({ path: conflict.path, over: conflict.now });
          }}
          onTakeOther={() => {
            setConflict(null);
            if (conflict.now) loaded(props.projectId, conflict.path, conflict.now);
            else close(props.projectId, conflict.path);
          }}
          onClose={() => setConflict(null)}
        />
      ) : null}
      {active ? (
        !active.loaded ? (
          <p className="p-3 text-sm text-fg-muted" role="status">
            {t("editor.loading", { name: active.path })}
          </p>
        ) : active.error ? (
          <NotLoaded
            className="p-3"
            what={active.error}
            onRetry={() => open(props.projectId, active.path)}
          />
        ) : image ? (
          <div className="flex h-full items-center justify-center p-4">
            <img
              src={dataUrl(active, image)}
              alt={t("editor.imageAlt", { name: active.path })}
              className="max-h-full max-w-full"
              data-testid="image-preview"
            />
          </div>
        ) : active.encoding === "base64" ? (
          <p className="p-3 text-sm text-fg-muted">{t("editor.binary")}</p>
        ) : markdown && active.preview ? (
          <Markdown
            source={active.content}
            className="prose-perch p-4"
            path={active.path}
            onOpenPath={openPath}
            image={projectImage}
          />
        ) : (
          <div className="flex h-full flex-col">
            {active.truncated ? (
              <p className="border-b border-border px-3 py-1 text-xs text-warning" role="status">
                {t("editor.truncated")}
              </p>
            ) : null}
            {inline ? (
              <div className="border-border border-b px-3 py-2" data-testid="inline-edit">
                {inline.phase === "proposed" ? (
                  <div className="flex items-center gap-2">
                    <span className="flex-1 truncate text-fg-muted text-xs" role="status">
                      {t("editor.inline.proposed")}: {inline.instruction}
                    </span>
                    <Button size="sm" variant="primary" onClick={() => resolveInline("accept")}>
                      {t("editor.inline.accept")}
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => resolveInline("reject")}>
                      {t("editor.inline.reject")}
                    </Button>
                  </div>
                ) : (
                  <form
                    className="flex items-center gap-2"
                    aria-label={t("editor.inline.label")}
                    onSubmit={(event) => void runInlineEdit(event)}
                  >
                    <Input
                      aria-label={t("editor.inline.instruction")}
                      placeholder={t("editor.inline.placeholder")}
                      className="h-8 flex-1"
                      value={instruction}
                      disabled={inline.phase === "running"}
                      autoFocus
                      onChange={(event) => setInstruction(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key !== "Escape") return;
                        event.preventDefault();
                        resolveInline("reject");
                      }}
                    />
                    <Button size="sm" type="submit" disabled={inline.phase === "running"}>
                      {inline.phase === "running"
                        ? t("editor.inline.running")
                        : t("editor.inline.send")}
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      type="button"
                      onClick={() => resolveInline("reject")}
                    >
                      {t("common.cancel")}
                    </Button>
                  </form>
                )}
              </div>
            ) : null}
            <div className="min-h-0 flex-1">
              <CodeEditor
                ref={editorRef}
                path={active.path}
                value={active.content}
                readOnly={active.truncated}
                onChange={(value) => edit(props.projectId, active.path, value)}
                onSave={onSave}
                revealLine={active.revealLine}
                onRevealed={() => revealed(props.projectId, active.path)}
                label={active.path}
                onInlineEdit={(selection) => {
                  // One proposal at a time: asking again puts the unanswered one back first,
                  // otherwise its original text is lost and Cancel would revert the wrong range.
                  dropProposal();
                  setInstruction("");
                  setError(null);
                  setInline({ phase: "asking", ...selection, selection: selection.text });
                }}
              />
            </div>
          </div>
        )
      ) : null}
    </EditorGroup>
  );
}
