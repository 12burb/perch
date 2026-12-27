/**
 * The inspector's half of the Preview tab (spec §5.6; task 2.16).
 *
 * The page carries the injected client; this is the pane that talks to it. Everything it knows
 * arrives by `postMessage` from the iframe, and nothing is believed unless it came from that
 * iframe's own window, showing the preview's own origin. The pane and the preview are different
 * origins on purpose, so "same origin" is not the check; "this frame, still on the preview" is.
 *
 * What a selection is for is the chip: §5.6's "select → describe", where the element becomes
 * context for the next turn and the agent edits the file the dev plugin named.
 */
import "@perch/ui/i18n/code";
import { Badge, Button, ScrollText, t } from "@perch/ui";
import { useMutation } from "@tanstack/react-query";
import { type RefObject, useCallback, useEffect, useRef, useState } from "react";
import { api, RequestFailed, unwrap } from "../lib/api.ts";
import { type ContextChip, useContextChips } from "./context-store.ts";
import { type Dropped, replaceable, useDiscardQuestion } from "./discard.tsx";
import { useEditorStore } from "./editor-store.ts";

const CLIENT = "perch-inspector";
const HOST = "perch-inspector-host";

export type ElementNode = {
  path: number[];
  tag: string;
  id: string;
  classes: string[];
  text: string;
  children: ElementNode[];
};

export type Selection = {
  path: number[];
  tag: string;
  id: string;
  classes: string[];
  /** What it reads, tidied and cut short: for saying which element is meant. */
  text: string;
  /** Its text as the page holds it, when that is one piece of text and nothing else. */
  editable: string | null;
  source: string | null;
  attributes: { name: string; value: string }[];
  box: { width: number; height: number; top: number; left: number };
  chain: string[];
};

type ConsoleLine = { level: "log" | "warn" | "error"; text: string; at: number };
type FailedRequest = { url: string; status: number; method: string; at: number };

/** How an element is described to an agent: the file when there is one, the DOM when there is not. */
export function describeElement(selection: Selection): string {
  const what = [
    selection.tag,
    selection.id ? `#${selection.id}` : "",
    selection.classes.length > 0 ? `.${selection.classes.slice(0, 4).join(".")}` : "",
  ].join("");
  const where = selection.source
    ? ` at ${selection.source}`
    : ` under ${selection.chain.join(" > ")}`;
  const text = selection.text ? ` reading “${selection.text.slice(0, 60)}”` : "";
  return `the ${what}${where}${text}`;
}

/** The label on the chip: short, and the file when the dev plugin gave one. */
export function labelElement(selection: Selection): string {
  if (selection.source) {
    const file = selection.source.split("/").pop() ?? selection.source;
    return `${selection.tag} · ${file}`;
  }
  return selection.id ? `${selection.tag}#${selection.id}` : selection.tag;
}

export type InspectorState = {
  on: boolean;
  ready: boolean;
  tree: ElementNode | null;
  selection: Selection | null;
  lines: ConsoleLine[];
  failures: FailedRequest[];
  toggle: () => void;
  reveal: (path: number[]) => void;
  /** Pick an element by its row in the tree, as a click in the page does. */
  select: (path: number[]) => void;
  /** Change the selected element where it stands (task 3.21); the file catches up afterwards. */
  tweak: (path: number[], change: { className?: string; text?: string }) => void;
  /** What the page has at a path just now, null for nothing; undefined when it does not answer. */
  now: (path: number[]) => Promise<Selection | null | undefined>;
  /** What the file says of each element that has been typed about in this page and not written. */
  unwritten: Map<string, Picked>;
  clearStrip: () => void;
};

/** The origin the frame was sent to, which is the preview's; empty while there is none. */
function originOf(frame: HTMLIFrameElement | null): string {
  try {
    return new URL(frame?.src ?? "").origin;
  } catch {
    return "";
  }
}

/**
 * Everything the pane learns from the page. The frame is a ref because it is remounted whenever the
 * address changes, and a listener that closed over one iframe would go quiet after the first reload.
 */
export function useInspector(
  frame: RefObject<HTMLIFrameElement | null>,
  /** Changes when the iframe is remounted, so the pane forgets a page it is no longer showing. */
  key: unknown,
): InspectorState {
  const [on, setOn] = useState(false);
  const [ready, setReady] = useState(false);
  const [tree, setTree] = useState<ElementNode | null>(null);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [lines, setLines] = useState<ConsoleLine[]>([]);
  const [failures, setFailures] = useState<FailedRequest[]>([]);
  const [nonce, setNonce] = useState("");
  const [loads, setLoads] = useState(0);
  const answer = useRef<((selection: Selection | null) => void) | null>(null);
  const { current: unwritten } = useRef(new Map<string, Picked>());

  // biome-ignore lint/correctness/useExhaustiveDependencies: `key` is the signal, not a value read
  useEffect(() => {
    setReady(false);
    setTree(null);
    setSelection(null);
    setLines([]);
    setFailures([]);
    setNonce("");
    unwritten.clear();
  }, [key, unwritten]);

  useEffect(() => {
    function onMessage(event: MessageEvent) {
      // The one check that means anything here: it came from the frame this pane is showing, and that
      // frame has not followed a link to somewhere else.
      if (!frame.current || event.source !== frame.current.contentWindow) return;
      if (event.origin !== originOf(frame.current)) return;
      const data = event.data as {
        source?: string;
        nonce?: string;
        type?: string;
        tree?: ElementNode;
        selection?: Selection;
        line?: ConsoleLine;
        request?: FailedRequest;
      };
      if (!data || data.source !== CLIENT || typeof data.nonce !== "string") return;
      if (data.type === "ready") {
        setNonce(data.nonce);
        setReady(true);
        setLoads((count) => count + 1);
        // A new page has none of what was typed into the last one.
        unwritten.clear();
      } else if (data.type === "toggle") setOn((value) => !value);
      else if (data.type === "tree" && data.tree) setTree(data.tree);
      else if (data.type === "select" && data.selection) setSelection(data.selection);
      else if (data.type === "now") answer.current?.(data.selection ?? null);
      else if (data.type === "console" && data.line) {
        const line = data.line;
        setLines((previous) => [...previous, line].slice(-100));
      } else if (data.type === "request" && data.request) {
        const request = data.request;
        setFailures((previous) => [...previous, request].slice(-50));
      }
    }
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [frame, unwritten]);

  const post = useCallback(
    (message: Record<string, unknown>) => {
      const target = frame.current?.contentWindow;
      const origin = originOf(frame.current);
      if (!target || !nonce || !origin) return;
      try {
        target.postMessage({ source: HOST, nonce, ...message }, origin);
      } catch {
        // A frame mid-navigation has nothing to tell yet.
      }
    },
    [frame, nonce],
  );

  const toggle = useCallback(() => setOn((value) => !value), []);
  // Said to every page that loads, not only when the button is pressed: a reload, the dev server's
  // own included, brings a new client that starts switched off under a button that still says on. The
  // loads are counted because a page the browser had kept comes back with the nonce it had.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `loads` is the signal, not a value read
  useEffect(() => {
    post({ type: on ? "enable" : "disable" });
    if (on) post({ type: "tree" });
  }, [on, post, loads]);

  const reveal = useCallback((path: number[]) => post({ type: "reveal", path }), [post]);
  const select = useCallback((path: number[]) => post({ type: "select", path }), [post]);
  /** A tweak in the page, before anybody writes it to source (task 3.21). */
  const tweak = useCallback(
    (path: number[], change: { className?: string; text?: string }) =>
      post({ type: "tweak", path, ...change }),
    [post],
  );
  const now = useCallback(
    (path: number[]) =>
      new Promise<Selection | null | undefined>((resolve) => {
        answer.current = (selection) => {
          // One that came too late for the question before this is not this one's.
          if (!selection || selection.path.join() === path.join()) resolve(selection);
        };
        // A page that was loaded before Perch was updated has never heard the question.
        setTimeout(() => resolve(undefined), 1_000);
        post({ type: "now", path });
      }),
    [post],
  );
  const clearStrip = useCallback(() => {
    setLines([]);
    setFailures([]);
  }, []);

  return {
    on,
    ready,
    tree,
    selection,
    lines,
    failures,
    toggle,
    reveal,
    select,
    tweak,
    now,
    unwritten,
    clearStrip,
  };
}

/** The Elements tree, the selected element, and the strip — the panel §5.6 describes. */
export function InspectorPanel(props: {
  workspaceId: string;
  projectId: string;
  state: InspectorState;
  /** Shows a file in the editor, at a line. */
  onOpenPath: (path: string, line: number) => void;
}) {
  const add = useContextChips((store) => store.add);
  const { state } = props;
  const chip = (chip: Omit<ContextChip, "id">) => add(props.projectId, chip);

  return (
    <section
      aria-label={t("inspect.title")}
      data-testid="inspector-panel"
      className="flex max-h-72 min-h-0 flex-col gap-2 overflow-auto rounded-md border border-border p-2 text-sm"
    >
      {state.selection ? (
        <div data-testid="inspector-selection" className="flex flex-col gap-1">
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone="accent">{state.selection.tag}</Badge>
            {state.selection.source ? (
              <SourceLink source={state.selection.source} onOpenPath={props.onOpenPath} />
            ) : (
              <span className="text-fg-muted">{t("inspect.noSource")}</span>
            )}
            <span className="text-fg-muted">
              {state.selection.box.width}×{state.selection.box.height}
            </span>
            <Button
              size="sm"
              className="ml-auto"
              onClick={() =>
                state.selection &&
                chip({
                  kind: "element",
                  label: labelElement(state.selection),
                  text: describeElement(state.selection),
                })
              }
            >
              {t("inspect.use")}
            </Button>
          </div>
          <Tweak
            workspaceId={props.workspaceId}
            projectId={props.projectId}
            selection={state.selection}
            state={state}
          />
          <ul className="flex flex-wrap gap-1">
            {state.selection.attributes.slice(0, 8).map((one) => (
              <li key={one.name} className="rounded bg-raised px-1 font-mono text-xs">
                {one.name}={one.value.slice(0, 40)}
              </li>
            ))}
          </ul>
        </div>
      ) : (
        <p className="text-fg-muted">{t("inspect.pickHint")}</p>
      )}

      {state.tree ? (
        <div>
          {/* A label, not a heading: the Preview region has no h2 for an h3 to follow. */}
          <p className="mb-1 font-medium">{t("inspect.elements")}</p>
          <ul aria-label={t("inspect.elements")} className="flex flex-col">
            <Node
              node={state.tree}
              depth={0}
              picked={state.selection?.path.join(".") ?? null}
              onReveal={state.reveal}
              onSelect={state.select}
            />
          </ul>
        </div>
      ) : null}

      {state.lines.length > 0 || state.failures.length > 0 ? (
        <div data-testid="inspector-strip" className="flex flex-col gap-1">
          <div className="flex items-center gap-2">
            <p className="font-medium">{t("inspect.strip")}</p>
            <Button size="sm" variant="ghost" className="ml-auto" onClick={state.clearStrip}>
              {t("inspect.clear")}
            </Button>
          </div>
          <ul className="flex flex-col gap-1">
            {state.lines.slice(-10).map((line) => (
              <li key={`${line.at}-${line.text}`} className="flex items-start gap-2">
                <Badge tone={line.level === "error" ? "danger" : "neutral"}>{line.level}</Badge>
                <span className="min-w-0 flex-1 break-all font-mono text-xs">{line.text}</span>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() =>
                    chip({
                      kind: "console",
                      label: `${line.level}: ${line.text.slice(0, 24)}`,
                      text: `the console said ${line.level}: ${line.text.slice(0, 500)}`,
                    })
                  }
                >
                  {t("inspect.send")}
                </Button>
              </li>
            ))}
            {state.failures.slice(-10).map((request) => (
              <li key={`${request.at}-${request.url}`} className="flex items-start gap-2">
                <Badge tone="danger">{request.status || "failed"}</Badge>
                <span className="min-w-0 flex-1 break-all font-mono text-xs">{request.url}</span>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() =>
                    chip({
                      kind: "request",
                      label: `${request.status || "failed"} ${request.url.split("/").pop() ?? ""}`,
                      text: `${request.method} ${request.url} answered ${request.status || "nothing"}`,
                    })
                  }
                >
                  {t("inspect.send")}
                </Button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}

/** Where an element was written, which opens there. */
function SourceLink(props: { source: string; onOpenPath: (path: string, line: number) => void }) {
  const { source } = props;
  // `src/app.tsx:42:7`: the file, the line and the column.
  const [, path, line] = /^(.+):(\d+):\d+$/.exec(source) ?? [];
  if (!path || !line) return <code className="break-all text-xs">{source}</code>;
  return (
    <button
      type="button"
      aria-label={t("inspect.openSource", { source })}
      className="break-all text-left font-mono text-xs underline underline-offset-2"
      onClick={() => props.onOpenPath(path, Number(line))}
    >
      {source}
    </button>
  );
}

type Edit = { class_name?: string; text?: string };

/** What a tweak starts from: which element, and what it says while nothing has been typed. */
type Picked = {
  where: string;
  /** Null when there is no one piece of text to change. */
  text: string | null;
  classes: string;
};

function asPicked(selection: Selection): Picked {
  return {
    where: `${selection.path.join(".")} ${selection.source}`,
    text: selection.editable,
    classes: selection.classes.join(" "),
  };
}

/** The page has something else where the element was, or nothing: there is no telling where it went. */
class Moved extends Error {}

/** `src/app.tsx:42:7`: the file, and where in it. */
const fileOf = (source: string | null) => (source ?? "").replace(/(:\d+)+$/, "");

/**
 * Where to write to. The file may have changed above the element since it was picked, and the page says
 * where it is now; but only when it is still the same one, which looks as it did or as it was made to.
 */
function sourceNow(picked: Selection, here: Selection | null | undefined, looks: Picked[]): string {
  const source = picked.source ?? "";
  // The page did not say.
  if (here === undefined || here?.source === source) return source;
  const same =
    here?.source &&
    here.tag === picked.tag &&
    fileOf(here.source) === fileOf(source) &&
    looks.some((one) => (one.text ?? "") === (here.editable ?? "")) &&
    looks.some((one) => one.classes.trim().split(/\s+/).join(" ") === here.classes.join(" "));
  if (!same) throw new Moved();
  return here.source ?? source;
}

/**
 * A direct tweak (spec §5.6; task 3.21): change the text or the classes here, watch the page
 * change, and press Write to source to make it true in the repository.
 *
 * The page changes on every keystroke and the file changes only when somebody says so, which is
 * the right way round: looking at a thing is cheap and editing somebody's repository is not.
 */
function Tweak(props: {
  workspaceId: string;
  projectId: string;
  selection: Selection;
  state: Pick<InspectorState, "tweak" | "now" | "unwritten">;
}) {
  const { selection } = props;
  const { tweak, now: whatIs, unwritten } = props.state;
  /** What the file is taken to say. The page says what has been typed, which is not the same. */
  const [saved, setSaved] = useState(() => asPicked(selection));
  const [text, setText] = useState(saved.text);
  const [classes, setClasses] = useState(saved.classes);
  const [applied, setApplied] = useState<{ path: string; diff: string } | null>(null);
  const changed = text !== saved.text || classes !== saved.classes;
  const typed = useRef({ where: saved.where, changed });
  typed.current = { where: saved.where, changed };
  // Somebody who looks at another element comes back to one whose page is ahead of its file.
  useEffect(() => {
    if (changed) unwritten.set(saved.where, saved);
    else unwritten.delete(saved.where);
  }, [changed, saved, unwritten]);

  const { ask, question } = useDiscardQuestion(props.projectId);
  const write = useMutation({
    mutationFn: async (asked: {
      picked: Selection;
      was: Picked;
      now: Picked;
      edit: Edit;
      dropped: Dropped;
    }) => {
      const { picked, was, now, edit } = asked;
      const source = sourceNow(picked, await whatIs(picked.path), [now, was]);
      return unwrap(
        await api.POST("/api/workspaces/{ws}/projects/{project}/element-edit", {
          params: { path: { ws: props.workspaceId, project: props.projectId } },
          body: { source, ...edit },
        }),
      );
    },
    onSuccess: (result, { now, dropped }) => {
      unwritten.delete(now.where);
      if (typed.current.where === now.where) {
        setApplied({ path: result.path, diff: result.diff });
      }
      setSaved((current) => (current.where === now.where ? now : current));
      const stale = replaceable(props.projectId, [result.path], dropped);
      useEditorStore.getState().reload(props.projectId, stale);
    },
  });
  const { reset: forget } = write;

  // A new element is a new pair of fields; the page's own words, not the last element's. The same one
  // picked again keeps what was typed: the page already shows it, and the file does not have it yet.
  useEffect(() => {
    const picked = asPicked(selection);
    if (typed.current.changed && typed.current.where === picked.where) return;
    const file = unwritten.get(picked.where) ?? picked;
    setSaved(file);
    // One that was emptied has no piece of text to report, and may be given one again.
    setText(picked.text ?? (file.text === null ? null : ""));
    setClasses(picked.classes);
    setApplied(null);
    forget();
  }, [selection, unwritten, forget]);

  const press = async () => {
    const now = { where: saved.where, text, classes };
    const edit = {
      ...(classes === saved.classes ? {} : { class_name: classes }),
      ...(text === null || text === saved.text ? {} : { text }),
    };
    const dropped = await ask([fileOf(selection.source)]);
    if (dropped) write.mutate({ picked: selection, was: saved, now, edit, dropped });
  };

  return (
    <div data-testid="inspector-tweak" className="flex flex-col gap-1">
      <label className="flex items-center gap-2">
        <span className="w-14 shrink-0 text-fg-muted">{t("inspect.text")}</span>
        <textarea
          rows={(text ?? "").length > 60 ? 3 : 1}
          className="min-w-0 flex-1 rounded border border-border bg-surface px-1 py-0.5"
          value={text ?? ""}
          disabled={saved.text === null}
          placeholder={saved.text === null ? t("inspect.noText") : undefined}
          onChange={(event) => {
            setText(event.target.value);
            tweak(selection.path, { text: event.target.value });
          }}
        />
      </label>
      <label className="flex items-center gap-2">
        <span className="w-14 shrink-0 text-fg-muted">{t("inspect.classes")}</span>
        <input
          className="min-w-0 flex-1 rounded border border-border bg-surface px-1 py-0.5 font-mono text-xs"
          value={classes}
          onChange={(event) => {
            setClasses(event.target.value);
            tweak(selection.path, { className: event.target.value });
          }}
        />
      </label>
      <span className="flex items-center gap-2">
        <Button
          size="sm"
          // Without a source there is no file to write to: the dev plugin was not in the build.
          disabled={!selection.source || !changed || write.isPending}
          onClick={() => void press()}
        >
          {t("inspect.write")}
        </Button>
        {applied ? (
          <span className="truncate font-mono text-xs text-success">{applied.path}</span>
        ) : null}
        {write.error ? (
          <span role="alert" className="min-w-0 break-words text-xs text-danger">
            {write.error instanceof RequestFailed
              ? write.error.message
              : t(write.error instanceof Moved ? "inspect.moved" : "common.error")}
          </span>
        ) : null}
      </span>
      {applied ? (
        // The diff card, at panel size: what the file says now, beside what it said before.
        <ScrollText
          data-testid="tweak-diff"
          className="max-h-32 rounded border border-border bg-raised p-1 font-mono text-xs"
        >
          {applied.diff}
        </ScrollText>
      ) : null}
      {question}
    </div>
  );
}

function Node(props: {
  node: ElementNode;
  depth: number;
  /** The path of the element that is selected. */
  picked: string | null;
  onReveal: (path: number[]) => void;
  onSelect: (path: number[]) => void;
}) {
  const { node, picked, onReveal, onSelect } = props;
  const label = `${node.tag}${node.id ? `#${node.id}` : ""}${
    node.classes.length > 0 ? `.${node.classes[0]}` : ""
  }`;
  return (
    <>
      <li>
        <button
          type="button"
          aria-pressed={picked === node.path.join(".")}
          className="w-full truncate text-left font-mono text-xs hover:bg-raised aria-pressed:bg-raised aria-pressed:font-semibold"
          style={{ paddingLeft: `${props.depth * 10}px` }}
          onMouseEnter={() => onReveal(node.path)}
          onFocus={() => onReveal(node.path)}
          onClick={() => onSelect(node.path)}
        >
          {label}
          {node.text ? <span className="text-fg-muted"> {node.text.slice(0, 30)}</span> : null}
        </button>
      </li>
      {node.children.slice(0, 40).map((child) => (
        <Node
          key={child.path.join("-")}
          node={child}
          depth={props.depth + 1}
          picked={picked}
          onReveal={onReveal}
          onSelect={onSelect}
        />
      ))}
    </>
  );
}

/**
 * A picture of the page, taken by the runner's own browser (spec §5.6). It goes two places: onto
 * the next turn as a chip, or into a channel as a message — which is the difference between "look
 * at this" and "everyone should see this".
 */
export function ScreenshotButton(props: {
  workspaceId: string;
  projectId: string;
  port: number;
  path: string;
  channels: { id: string; name: string | null; member: boolean; archived: boolean }[];
  onChip: (chip: Omit<ContextChip, "id">) => void;
}) {
  const [channelId, setChannelId] = useState("");
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Only a channel it can be posted in: one they are in, that is not archived.
  const named = props.channels.filter((one) => one.name && one.member && !one.archived);

  const take = useMutation({
    mutationFn: async (channel: string | null) =>
      unwrap(
        await api.POST("/api/workspaces/{ws}/projects/{project}/screenshot", {
          params: { path: { ws: props.workspaceId, project: props.projectId } },
          body: {
            port: props.port,
            path: props.path,
            ...(channel ? { channel_id: channel } : {}),
          },
        }),
      ),
    onSuccess: (shot, channel) => {
      setError(null);
      if (channel) {
        const name = named.find((one) => one.id === channel)?.name ?? "";
        setNote(t("inspect.screenshotPosted", { channel: name }));
        return;
      }
      setNote(t("inspect.screenshotDone"));
      props.onChip({
        kind: "screenshot",
        label: t("inspect.screenshot"),
        text: `${t("inspect.screenshotOf", { path: props.path })} (${shot.url})`,
      });
    },
    onError: (err) => {
      setNote(null);
      setError(err instanceof RequestFailed ? err.message : t("common.error"));
    },
  });

  return (
    <span className="flex items-center gap-1">
      <Button
        variant="ghost"
        size="sm"
        disabled={take.isPending || props.port === 0}
        onClick={() => take.mutate(null)}
      >
        {take.isPending ? t("inspect.screenshotting") : t("inspect.screenshot")}
      </Button>
      {named.length > 0 ? (
        <select
          aria-label={t("inspect.screenshotPost")}
          className="h-8 rounded-md border border-border bg-surface px-1 text-sm"
          value={channelId}
          onChange={(event) => {
            setChannelId(event.target.value);
            if (event.target.value) take.mutate(event.target.value);
          }}
        >
          <option value="">{t("inspect.screenshotPost")}</option>
          {named.map((one) => (
            <option key={one.id} value={one.id}>
              #{one.name}
            </option>
          ))}
        </select>
      ) : null}
      {note ? (
        <span role="status" className="text-sm text-success">
          {note}
        </span>
      ) : null}
      {error ? (
        <span role="alert" className="text-sm text-danger">
          {error}
        </span>
      ) : null}
    </span>
  );
}
