/**
 * The session pane (spec §5.1, task 1.12): one agent session in the panel: its transcript
 * (replayed from the api, then live from the session:<id> topic), the permission prompt, the
 * usage and cost footer, a plan/build switch, the composer in session mode, rename, fork, cancel.
 * On a session that is somebody else's the composer gives way to whose it is and a fork (ADR-0196).
 */
import "@perch/ui/i18n/code";
import type { WsServerEnvelope } from "@perch/events";
// The pure diff helpers, not the schema barrel: it would bring Zod into the bundle (ADR-0079).
import { parseHunks } from "@perch/events/diff";
import { Badge, Button, Dialog, Input, t } from "@perch/ui";
import { Composer, draftKeyOf } from "@perch/ui/composer";
import { type DiffDecisionKind, type DiffFileView, DiffView } from "@perch/ui/diff";
import {
  type CodeBlock,
  ForkToContinue,
  type PermissionAnswerKind,
  SessionTranscript,
} from "@perch/ui/session";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { GitFork, Pencil, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Loaded } from "../components/loaded.tsx";
import { api, RequestFailed, unwrap } from "../lib/api.ts";
import {
  botsQuery,
  checkpointsQuery,
  fsKey,
  fsReadQuery,
  membersQuery,
  meQuery,
  type SessionEventRecord,
  sessionDiffQuery,
  sessionQuery,
} from "../lib/queries.ts";
import { getSocket } from "../lib/ws.ts";
import { useActionQueue } from "./action-store.ts";
import { type ContextChip, useContextChips, withChips } from "./context-store.ts";
import { type Dropped, NOTHING, replaceable, useDiscardQuestion } from "./discard.tsx";
import { editorFor, useEditorStore } from "./editor-store.ts";
import { asIn } from "./file-text.ts";
import { useTerminalQueue } from "./terminal-store.ts";
import { lastStanding, reduceTranscript, type TranscriptRecord } from "./transcript.ts";
import { type FeedPage, TranscriptFeed } from "./transcript-feed.ts";

type Mode = "plan" | "build";
type SessionMode = Mode;
type Reasoning = "auto" | "low" | "medium" | "high";
const REASONING: Reasoning[] = ["auto", "low", "medium", "high"];

/** A quick action as the project route hands it over (task 2.18). */
export type ProjectActionView = {
  id: string;
  name: string;
  kind: "prompt" | "run";
  prompt: string | null;
  command: string | null;
  mode: Mode | null;
  reasoning: Reasoning | null;
};

/**
 * One page of the replay: the events after a seq, as the api keeps them (task 1.8), and the
 * session's latest seq, which tells the feed whether another page follows.
 */
async function fetchRows(sessionId: string, afterSeq: number): Promise<FeedPage> {
  const result = unwrap(
    await api.GET("/api/sessions/{s}/events", {
      params: { path: { s: sessionId }, query: { after_seq: afterSeq, limit: 1000 } },
    }),
  );
  return {
    rows: (result.events as SessionEventRecord[]).map((row) => ({
      seq: row.seq,
      event: row.event as TranscriptRecord["event"],
    })),
    lastSeq: result.last_seq,
  };
}

function messageOf(failure: unknown): string {
  return failure instanceof Error ? failure.message : String(failure);
}

const NOT_READ = { read: false, error: null };

/** The transcript so far: a replay, then every event the topic announces (deltas inline). */
function useTranscript(sessionId: string) {
  const [records, setRecords] = useState<TranscriptRecord[]>([]);
  const [answers, setAnswers] = useState<Map<string, PermissionAnswerKind>>(() => new Map());
  /** Whether the replay has got through once, and what stopped the last one. */
  const [replay, setReplay] = useState<{ read: boolean; error: Error | null }>(NOT_READ);
  const queryClient = useQueryClient();
  // One feed for the pane's life; a new session id switches it, and whatever the old session's
  // replay still answers lands nowhere (ADR-0167).
  const feedRef = useRef<TranscriptFeed | null>(null);
  if (feedRef.current === null) {
    feedRef.current = new TranscriptFeed(fetchRows, setRecords, (error) =>
      setReplay((now) => ({ read: now.read || error === null, error })),
    );
  }
  const feed = feedRef.current;
  const catchUp = useCallback(() => feed.catchUp(), [feed]);

  useEffect(() => {
    feed.switchTo(sessionId);
    setAnswers(new Map());
    setReplay(NOT_READ);
    void feed.catchUp();
    const socket = getSocket();
    const topic = `session:${sessionId}`;
    socket.subscribe(topic);
    const off = socket.onEvent((envelope: WsServerEnvelope) => {
      if (envelope.topic !== topic) return;
      const payload = envelope.payload as {
        seq?: number;
        delta?: string;
        permissionId?: string;
        answer?: PermissionAnswerKind;
      };
      if (envelope.type === "session.delta" && typeof payload.seq === "number") {
        if (typeof payload.delta === "string") feed.delta(payload.seq, payload.delta);
        else void feed.catchUp();
        return;
      }
      if (envelope.type === "session.permission_answered" && payload.permissionId) {
        const id = payload.permissionId;
        const answer = payload.answer ?? "allow";
        setAnswers((current) => new Map(current).set(id, answer));
      }
      if (envelope.type === "session.status" || envelope.type === "session.done") {
        void queryClient.invalidateQueries({ queryKey: ["session", sessionId] });
      }
      void feed.catchUp();
    });
    return () => {
      off();
      socket.unsubscribe(topic);
    };
  }, [sessionId, feed, queryClient]);

  return { records, answers, catchUp, replay };
}

type View = "transcript" | "changes";
/** Which diff the Changes view shows: the whole session or one turn. */
type Scope = "all" | number;

/**
 * One hunk as it was when somebody looked at it: where it is in the file it changes, and every line of
 * it. Written again it is another one, whatever its header says (a header has line numbers and no
 * more), and one that only moved because of a hunk above it is the same.
 */
function decisionKey(path: string, hunk: { header: string; lines: readonly string[] }): string {
  const from = /^@@ -(\d+(?:,\d+)?)/.exec(hunk.header)?.[1] ?? hunk.header;
  return JSON.stringify([path, from, hunk.lines]);
}

export type SessionPaneProps = {
  workspaceId: string;
  projectId: string;
  sessionId: string;
  onClose: () => void;
  onOpenSession: (sessionId: string) => void;
  /** The project's quick actions (task 2.18); none means the row is not drawn. */
  actions?: ProjectActionView[];
  /** Called when a run action queued a command, so the pane's owner can show the terminal. */
  onRunCommand?: () => void;
  /** A queued action is waiting and this session is somebody else's: open one it can go to. */
  onNeedOwnSession?: () => void;
  /** Opens a file of the diff in the editor; without it the diff offers no Open. */
  onOpenPath?: (path: string) => void;
};

/** One array, so the chip selector does not hand React a new one on every render. */
const EMPTY_CHIPS: ContextChip[] = [];
const EMPTY_ACTIONS: ProjectActionView[] = [];

export function SessionPane(props: SessionPaneProps) {
  const { sessionId } = props;
  const queryClient = useQueryClient();
  const session = useQuery(sessionQuery(sessionId));
  const { records, answers, catchUp, replay } = useTranscript(sessionId);
  const me = useQuery(meQuery);
  const ownerId = session.data?.user_id;
  // The api refuses everybody but the owner; this is about not offering what it would refuse, so
  // until both are known the pane is the ordinary one.
  const mine = !ownerId || !me.data || ownerId === me.data.id;
  const people = useQuery({ ...membersQuery(props.workspaceId), enabled: !mine });
  const owner =
    people.data?.find((one) => one.user_id === ownerId)?.name ?? t("session.theirs.someone");
  // A bot's session is the bot's to look at, whoever has the bot: on a hosted runner it runs as it.
  const botId = session.data?.bot_id ?? null;
  const bots = useQuery({ ...botsQuery(props.workspaceId), enabled: !mine && botId !== null });
  const bot = botId
    ? (bots.data?.find((one) => one.id === botId)?.name ?? t("session.theirs.someBot"))
    : undefined;
  const status = session.data?.status ?? "idle";
  const running = status === "running" || status === "needs_you";
  // The status as known (undefined while it loads) decides which permission is still live.
  const knownStatus = session.data?.status;
  const transcript = useMemo(
    () => reduceTranscript(records, answers, knownStatus),
    [records, answers, knownStatus],
  );
  // The session's own until somebody picks one, which can be before it has loaded.
  const [picked, setMode] = useState<Mode | null>(null);
  const mode = picked ?? session.data?.mode ?? "build";
  /** Turns the api has not taken yet: it starts the agent first, which can take minutes. */
  const [onTheirWay, setOnTheirWay] = useState(0);
  const [renaming, setRenaming] = useState(false);
  const [title, setTitle] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [view, setView] = useState<View>("transcript");
  const [scope, setScope] = useState<Scope>("all");
  /** Hunks accepted in this view: a review decision, the edit itself is already in the tree (ADR-0079). */
  const [accepted, setAccepted] = useState<ReadonlySet<string>>(() => new Set());
  const [reviewing, setReviewing] = useState(false);
  const [restoreTurn, setRestoreTurn] = useState<number | null>(null);
  const checkpoints = useQuery({ ...checkpointsQuery(sessionId), enabled: view === "changes" });
  const diff = useQuery({
    ...sessionDiffQuery(sessionId, scope === "all" ? null : scope),
    enabled: view === "changes",
  });
  const files = useMemo<DiffFileView[]>(
    () =>
      (diff.data?.files ?? []).map((file) => ({
        path: file.path,
        ...(file.oldPath ? { oldPath: file.oldPath } : {}),
        ...(file.status ? { status: file.status } : {}),
        additions: file.additions,
        deletions: file.deletions,
        binary: /\nBinary files .* differ/.test(file.patch),
        hunks: parseHunks(file.patch).hunks.map((hunk, index) => ({
          index,
          header: hunk.header,
          lines: hunk.lines,
          ...(accepted.has(decisionKey(file.path, hunk)) ? { decision: "accept" as const } : {}),
        })),
      })),
    [diff.data, accepted],
  );

  const reasoning = session.data?.reasoning ?? "auto";

  const refresh = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: ["session", sessionId] });
    void queryClient.invalidateQueries({
      queryKey: ["sessions", props.workspaceId, props.projectId],
    });
  }, [queryClient, sessionId, props.workspaceId, props.projectId]);

  const act = useCallback(
    async (run: () => Promise<unknown>) => {
      setError(null);
      try {
        await run();
        refresh();
      } catch (failure) {
        setError(messageOf(failure));
      }
    },
    [refresh],
  );

  // What the Preview tab put on the turn (task 2.16): the element that was clicked, the console
  // line that was sent over, the screenshot that was taken. They ride once and are then cleared.
  const projectId = props.projectId;
  const chips = useContextChips((store) => store.byProject[projectId] ?? EMPTY_CHIPS);
  const dropChip = useContextChips((store) => store.remove);
  const queueCommand = useTerminalQueue((store) => store.run);
  const actions = props.actions ?? EMPTY_ACTIONS;

  /**
   * One turn. The chips it carried are dropped only once the api took it: a refused turn (a round
   * already running, a budget, a policy) keeps them for the next try. A failure is shown and then
   * thrown again, so the Composer puts the typed text back.
   */
  const sendTurn = useCallback(
    async (text: string, options: { mode?: SessionMode; reasoning?: Reasoning } = {}) => {
      setError(null);
      const carried = chips;
      setOnTheirWay((turns) => turns + 1);
      try {
        unwrap(
          await api.POST("/api/sessions/{s}/turns", {
            params: { path: { s: sessionId } },
            body: {
              text: withChips(text, carried),
              mode: options.mode ?? mode,
              ...(options.reasoning ? { reasoning: options.reasoning } : {}),
            },
          }),
        );
      } catch (failure) {
        setError(messageOf(failure));
        throw failure;
      } finally {
        setOnTheirWay((turns) => turns - 1);
      }
      // Only the chips that rode on this turn: one added while it was on its way waits for the next.
      for (const chip of carried) dropChip(projectId, chip.id);
      refresh();
    },
    [sessionId, mode, chips, dropChip, projectId, refresh],
  );

  const lastTurn = lastStanding(transcript.items);
  /**
   * What the composer sends: a turn, or one of the session's own commands (spec §4), which are about
   * the session and not for the agent. A command that cannot be done is refused like a turn is: said,
   * and thrown, so that it is back in the box. Any other `/word` is the agent's business; so is
   * `/compact`, which some of them have.
   */
  const send = useCallback(
    async (text: string) => {
      const [, command, rest = ""] =
        /^\/(plan|build|undo|redo|share|model)(?:\s+([\s\S]*))?$/.exec(text.trim()) ?? [];
      if (!command) return sendTurn(text);
      const refuse = (why: string) => {
        setError(why);
        throw new Error(why);
      };
      setError(null);
      if (command === "plan" || command === "build") {
        setMode(command);
        if (rest) return sendTurn(rest, { mode: command });
        setNotice(t("session.command.mode", { mode: t(`session.mode.${command}`) }));
      } else if (command === "undo") {
        if (running) refuse(t("session.command.busy"));
        if (lastTurn === undefined) refuse(t("session.command.nothing"));
        else setRestoreTurn(lastTurn);
      } else if (command === "model") refuse(t("session.command.model"));
      else refuse(t("session.command.none", { command }));
    },
    [sendTurn, running, lastTurn],
  );

  /** How hard this session thinks from the next round on (task 2.18). */
  const setReasoning = useCallback(
    (level: Reasoning) =>
      act(async () =>
        unwrap(
          await api.PATCH("/api/sessions/{s}", {
            params: { path: { s: sessionId } },
            body: { reasoning: level },
          }),
        ),
      ),
    [act, sessionId],
  );

  /**
   * A quick action (task 2.18): a prompt goes to this session as a turn in the action's own mode
   * and level; a run command is typed in the project's terminal, where its output belongs.
   */
  const runAction = useCallback(
    (action: ProjectActionView) => {
      if (action.kind === "run" && action.command) {
        queueCommand(projectId, action.command);
        props.onRunCommand?.();
        return;
      }
      if (action.prompt) {
        // A refusal is already on screen (sendTurn shows it); there is no draft to put back.
        sendTurn(action.prompt, {
          ...(action.mode ? { mode: action.mode } : {}),
          ...(action.reasoning ? { reasoning: action.reasoning } : {}),
        }).catch(() => undefined);
      }
    },
    [projectId, props.onRunCommand, queueCommand, sendTurn],
  );

  // An action ⌘K queued for this project (task 2.18), whether this pane was open already or just
  // mounted for it. It waits while the session is still loading (its status is not known yet) and
  // while a round runs or waits on a person, since the api refuses a second turn then; it is taken
  // off the queue only when it is sent. A turn refused because a round started meanwhile goes back
  // on the queue and runs when that round ends.
  const waitingAction = useActionQueue((store) => store.queued[projectId] ?? null);
  const dispatching = useRef(false);
  const asked = useRef(false);
  useEffect(() => {
    // Nothing waits: it went to a session of one's own, or none could be had and the next one asks again.
    if (!waitingAction) asked.current = false;
    if (!waitingAction || dispatching.current || !session.data) return;
    if (!mine) {
      // Once: the session it opens takes this pane's place, and the action with it.
      if (!asked.current) props.onNeedOwnSession?.();
      asked.current = true;
      return;
    }
    if (running) return;
    useActionQueue.getState().take(projectId);
    const action = actions.find((one) => one.id === waitingAction);
    if (!action) return;
    if (action.kind === "run" || !action.prompt) {
      runAction(action);
      return;
    }
    dispatching.current = true;
    const prompt = action.prompt;
    void (async () => {
      try {
        await sendTurn(prompt, {
          ...(action.mode ? { mode: action.mode } : {}),
          ...(action.reasoning ? { reasoning: action.reasoning } : {}),
        });
      } catch (failure) {
        if (!(failure instanceof RequestFailed) || failure.status !== 409) return;
        await queryClient.invalidateQueries({ queryKey: ["session", sessionId] });
        const now = queryClient.getQueryData(sessionQuery(sessionId).queryKey)?.status;
        if (now === "running" || now === "needs_you") {
          dispatching.current = false;
          useActionQueue.getState().run(projectId, action.id);
        }
      } finally {
        dispatching.current = false;
      }
    })();
  }, [
    waitingAction,
    session.data,
    mine,
    props.onNeedOwnSession,
    running,
    actions,
    projectId,
    runAction,
    sendTurn,
    queryClient,
    sessionId,
  ]);

  const cancel = useCallback(
    () =>
      act(async () =>
        unwrap(await api.POST("/api/sessions/{s}/cancel", { params: { path: { s: sessionId } } })),
      ),
    [act, sessionId],
  );

  const answer = useCallback(
    (id: string, choice: PermissionAnswerKind) =>
      act(async () =>
        unwrap(
          await api.POST("/api/sessions/{s}/permissions/{id}", {
            params: { path: { s: sessionId, id } },
            body: { answer: choice },
          }),
        ),
      ),
    [act, sessionId],
  );

  const rename = useCallback(
    (value: string) =>
      act(async () => {
        await unwrap(
          await api.PATCH("/api/sessions/{s}", {
            params: { path: { s: sessionId } },
            body: { title: value.trim() || null },
          }),
        );
        setRenaming(false);
      }),
    [act, sessionId],
  );

  const fork = useCallback(
    () =>
      act(async () => {
        const created = unwrap(
          await api.POST("/api/sessions/{s}/fork", { params: { path: { s: sessionId } } }),
        );
        props.onOpenSession(created.id);
      }),
    [act, sessionId, props.onOpenSession],
  );

  const { ask, question } = useDiscardQuestion(props.projectId);
  // A session in a worktree of its own changes the files there, not the ones in the tabs.
  const elsewhere = Boolean(session.data?.worktree);

  /**
   * The disk changed under the editor and the tree: fetch both again. With `dropped`, a tab with
   * other unsaved changes than those keeps them.
   */
  const filesChanged = useCallback(
    (paths: readonly string[], dropped?: Dropped) => {
      const stale = dropped ? replaceable(props.projectId, paths, dropped) : paths;
      useEditorStore.getState().reload(props.projectId, stale);
      void queryClient.invalidateQueries({ queryKey: fsKey(props.workspaceId, props.projectId) });
      void queryClient.invalidateQueries({ queryKey: ["session", sessionId, "diff"] });
    },
    [queryClient, props.projectId, props.workspaceId, sessionId],
  );

  const reject = useCallback(
    async (decisions: { path: string; hunk: number; header: string }[]) => {
      if (decisions.length === 0) return;
      const dropped = elsewhere ? NOTHING : await ask(decisions.map((d) => d.path));
      if (!dropped) return;
      setReviewing(true);
      setError(null);
      try {
        const result = unwrap(
          await api.POST("/api/sessions/{s}/diff/apply", {
            params: { path: { s: sessionId } },
            body: {
              ...(scope === "all" ? {} : { turn: scope }),
              decisions: decisions.map((d) => ({ ...d, action: "reject" as const })),
            },
          }),
        );
        filesChanged(result.files, dropped);
        refresh();
      } catch (failure) {
        setError(failure instanceof Error ? failure.message : String(failure));
        // The diff may have moved on under us (409): show what is actually there now.
        void queryClient.invalidateQueries({ queryKey: ["session", sessionId, "diff"] });
      } finally {
        setReviewing(false);
      }
    },
    [sessionId, scope, elsewhere, ask, filesChanged, refresh, queryClient],
  );

  const decide = useCallback(
    (path: string, hunkIndex: number, action: DiffDecisionKind) => {
      const file = files.find((f) => f.path === path);
      const hunk = file?.hunks.find((h) => h.index === hunkIndex);
      if (!hunk) return;
      if (action === "accept") {
        setAccepted((current) => new Set(current).add(decisionKey(path, hunk)));
        return;
      }
      void reject([{ path, hunk: hunk.index, header: hunk.header }]);
    },
    [files, reject],
  );

  const decideFile = useCallback(
    (path: string, action: DiffDecisionKind) => {
      const file = files.find((f) => f.path === path);
      if (!file) return;
      const open = file.hunks.filter((h) => !h.decision);
      if (action === "accept") {
        setAccepted((current) => {
          const next = new Set(current);
          for (const hunk of open) next.add(decisionKey(path, hunk));
          return next;
        });
        return;
      }
      void reject(open.map((h) => ({ path, hunk: h.index, header: h.header })));
    },
    [files, reject],
  );

  const restore = useCallback(
    (turn: number) =>
      act(async () => {
        const result = unwrap(
          await api.POST("/api/sessions/{s}/checkpoints/{turn}/restore", {
            params: { path: { s: sessionId, turn } },
          }),
        );
        setRestoreTurn(null);
        setAccepted(new Set());
        // The dialog has said that what is not saved goes too.
        filesChanged(result.files, elsewhere ? NOTHING : undefined);
        await catchUp();
      }),
    [act, sessionId, elsewhere, filesChanged, catchUp],
  );

  const apply = useCallback(
    (block: CodeBlock) =>
      act(async () => {
        const target = block.path ?? editorFor(useEditorStore.getState(), props.projectId).active;
        if (!target) throw new Error(t("session.applyNoTarget"));
        const code = block.code.endsWith("\n") ? block.code : `${block.code}\n`;
        const dropped = await ask([target]);
        if (!dropped) return;
        // An agent writes "\n"; in a file from Windows that would be a change to every line.
        const now = await queryClient
          .fetchQuery(fsReadQuery(props.workspaceId, props.projectId, target))
          .catch(() => null);
        const content = now?.encoding === "utf8" ? asIn(now.content, code) : code;
        const written = unwrap(
          await api.PUT("/api/workspaces/{ws}/projects/{project}/fs/write", {
            params: { path: { ws: props.workspaceId, project: props.projectId } },
            body: { path: target, content, encoding: "utf8" },
          }),
        );
        if (replaceable(props.projectId, [target], dropped).length > 0) {
          useEditorStore.getState().saved(props.projectId, target, content, written.version);
        }
        filesChanged([target], dropped);
        setNotice(t("session.applied", { path: target }));
        setScope("all");
        setView("changes");
      }),
    [act, ask, queryClient, props.projectId, props.workspaceId, filesChanged],
  );

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), 3_000);
    return () => clearTimeout(timer);
  }, [notice]);

  const name = session.data?.title ?? t("session.untitled");
  const usage = transcript.usage;
  const spent = (
    <span data-testid="session-usage">
      {t("session.usage", {
        input: String(usage.input),
        output: String(usage.output),
        cost: usage.costUsd.toFixed(4),
      })}
    </span>
  );
  // Anybody's to press, whoever's session it is.
  const stoppable = running || onTheirWay > 0;
  const stop = stoppable ? (
    <Button size="sm" variant="ghost" onClick={() => void cancel()}>
      {t("session.cancel")}
    </Button>
  ) : null;
  const tabs: { id: View; label: string }[] = [
    { id: "transcript", label: t("session.tab.transcript") },
    { id: "changes", label: t("session.tab.changes") },
  ];
  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="session-pane">
      <div className="flex items-center gap-2 border-border border-b px-3 py-2">
        {renaming ? (
          <form
            className="flex min-w-0 flex-1 items-center gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              void rename(title);
            }}
          >
            <Input
              aria-label={t("session.renameLabel")}
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              className="h-8"
            />
            <Button type="submit" size="sm">
              {t("common.save")}
            </Button>
          </form>
        ) : (
          <h2 className="min-w-0 flex-1 truncate font-semibold" data-testid="session-title">
            {name}
          </h2>
        )}
        <Badge
          tone={status === "error" ? "danger" : status === "needs_you" ? "warning" : "neutral"}
        >
          <span data-testid="session-status">
            {t(
              !mine && status === "needs_you"
                ? "session.status.waiting"
                : `session.status.${status}`,
            )}
          </span>
        </Badge>
        <Button
          size="sm"
          variant="ghost"
          aria-label={t("session.rename")}
          onClick={() => {
            setTitle(session.data?.title ?? "");
            setRenaming(true);
          }}
        >
          <Pencil aria-hidden className="size-4" />
        </Button>
        <Button
          size="sm"
          variant="ghost"
          aria-label={t("session.fork")}
          disabled={running}
          onClick={() => void fork()}
        >
          <GitFork aria-hidden className="size-4" />
        </Button>
        <Button size="sm" variant="ghost" aria-label={t("session.close")} onClick={props.onClose}>
          <X aria-hidden className="size-4" />
        </Button>
      </div>
      {session.isError ? (
        <Loaded query={session} className="px-3 py-1">
          {() => null}
        </Loaded>
      ) : null}
      {session.data?.forked_from_id ? (
        <p className="px-3 py-1 text-fg-muted text-xs">{t("session.forkedFrom")}</p>
      ) : null}
      <div
        role="tablist"
        aria-label={t("session.tabs")}
        className="flex items-center gap-1 border-border border-b px-3 py-1"
      >
        {tabs.map((tab) => (
          <button
            key={tab.id}
            type="button"
            role="tab"
            id={`session-tab-${tab.id}-${sessionId}`}
            aria-selected={view === tab.id}
            aria-controls={`session-view-${tab.id}-${sessionId}`}
            className={
              view === tab.id
                ? "rounded bg-accent-soft px-2 py-0.5 text-sm"
                : "rounded px-2 py-0.5 text-fg-muted text-sm hover:bg-raised"
            }
            onClick={() => setView(tab.id)}
          >
            {tab.label}
          </button>
        ))}
      </div>
      {view === "transcript" ? (
        <div
          role="tabpanel"
          id={`session-view-transcript-${sessionId}`}
          aria-labelledby={`session-tab-transcript-${sessionId}`}
          className="flex min-h-0 flex-1 flex-col"
        >
          {/* What is there is shown, with a word about the rest that could not be read. */}
          {replay.read && !replay.error ? null : (
            <Loaded
              className="px-3 py-2"
              query={{ data: undefined, error: replay.error, refetch: catchUp }}
            >
              {() => null}
            </Loaded>
          )}
          {replay.read || transcript.items.length > 0 ? (
            <SessionTranscript
              items={transcript.items}
              status={status}
              onPermission={(id, choice) => void answer(id, choice)}
              waitingFor={mine ? undefined : owner}
              onRestore={running || !mine ? undefined : (turn) => setRestoreTurn(turn)}
              onApply={(block) => void apply(block)}
            />
          ) : (
            <div className="flex-1" />
          )}
        </div>
      ) : (
        <div
          role="tabpanel"
          id={`session-view-changes-${sessionId}`}
          aria-labelledby={`session-tab-changes-${sessionId}`}
          className="flex min-h-0 flex-1 flex-col"
        >
          <div className="flex items-center gap-2 px-3 py-1 text-xs">
            <select
              aria-label={t("session.scope")}
              className="h-7 rounded border border-border bg-surface px-1 text-sm"
              value={scope === "all" ? "all" : String(scope)}
              onChange={(event) => {
                const value = event.target.value;
                setScope(value === "all" ? "all" : Number(value));
                setAccepted(new Set());
              }}
            >
              <option value="all">{t("session.scope.all")}</option>
              {(checkpoints.data ?? []).map((checkpoint) => (
                <option key={checkpoint.turn} value={String(checkpoint.turn)}>
                  {t("session.scope.turn", { turn: String(checkpoint.turn) })}
                </option>
              ))}
            </select>
            {diff.data?.truncated ? (
              <span role="status" className="text-warning">
                {t("session.diffCut")}
              </span>
            ) : null}
          </div>
          <Loaded query={diff} className="px-3 py-1">
            {() => (
              <DiffView
                files={files}
                busy={reviewing || running}
                {...(mine ? { onDecide: decide, onDecideFile: decideFile } : {})}
                {...(props.onOpenPath ? { onOpen: props.onOpenPath } : {})}
              />
            )}
          </Loaded>
        </div>
      )}
      <Dialog
        open={restoreTurn !== null}
        onOpenChange={(open) => {
          if (!open) setRestoreTurn(null);
        }}
        title={t("session.restoreTitle", { turn: String(restoreTurn ?? 0) })}
        description={t("session.restoreBody")}
      >
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={() => setRestoreTurn(null)}>
            {t("common.cancel")}
          </Button>
          <Button
            variant="danger"
            onClick={() => {
              if (restoreTurn !== null) void restore(restoreTurn);
            }}
          >
            {t("session.restoreConfirm")}
          </Button>
        </div>
      </Dialog>
      {question}
      {notice ? (
        <p role="status" className="px-3 py-1 text-fg-muted text-xs">
          {notice}
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="px-3 py-1 text-danger text-sm">
          {error}
        </p>
      ) : null}
      <div className="border-border border-t px-3 py-2">
        {mine ? (
          <>
            <div className="mb-2 flex items-center justify-between gap-2 text-fg-muted text-xs">
              <fieldset className="flex items-center gap-1" aria-label={t("session.modeLabel")}>
                {(["plan", "build"] as const).map((option) => (
                  <label
                    key={option}
                    className={
                      mode === option
                        ? "rounded bg-accent-soft px-2 py-0.5 text-fg"
                        : "rounded px-2 py-0.5 hover:bg-raised"
                    }
                  >
                    <input
                      type="radio"
                      name={`mode-${sessionId}`}
                      value={option}
                      className="sr-only"
                      checked={mode === option}
                      onChange={() => setMode(option)}
                    />
                    {t(`session.mode.${option}`)}
                  </label>
                ))}
              </fieldset>
              <label className="flex items-center gap-1">
                <span>{t("session.reasoning")}</span>
                <select
                  aria-label={t("session.reasoning")}
                  data-testid="session-reasoning"
                  className="rounded border border-border bg-surface px-1 py-0.5"
                  value={reasoning}
                  onChange={(event) => void setReasoning(event.target.value as Reasoning)}
                >
                  {REASONING.map((level) => (
                    <option key={level} value={level}>
                      {t(`session.reasoning.${level}`)}
                    </option>
                  ))}
                </select>
              </label>
              {spent}
              {stop}
            </div>
            {actions.length > 0 ? (
              <ul
                aria-label={t("session.actions")}
                data-testid="quick-actions"
                className="mb-2 flex flex-wrap gap-1"
              >
                {actions.map((action) => (
                  <li key={action.id}>
                    <Button size="sm" variant="ghost" onClick={() => runAction(action)}>
                      {action.name}
                    </Button>
                  </li>
                ))}
              </ul>
            ) : null}
            {chips.length > 0 ? (
              <ul
                aria-label={t("inspect.chips")}
                data-testid="context-chips"
                className="flex flex-wrap gap-1"
              >
                {chips.map((chip) => (
                  <li key={chip.id}>
                    <Badge tone="accent">
                      <span className="max-w-40 truncate">{chip.label}</span>
                      <button
                        type="button"
                        className="ml-1"
                        aria-label={t("inspect.chipRemove", { name: chip.label })}
                        onClick={() => dropChip(projectId, chip.id)}
                      >
                        ×
                      </button>
                    </Badge>
                  </li>
                ))}
              </ul>
            ) : null}
            <Composer
              draftKey={draftKeyOf(me.data?.id ?? "", `session:${sessionId}`)}
              placeholder={t("session.composerPlaceholder")}
              label={t("session.composerLabel")}
              onSend={send}
              onCancel={() => void cancel()}
              running={stoppable}
              disabled={status === "ended"}
            />
          </>
        ) : (
          <>
            <div className="mb-2 flex items-center justify-between gap-2 text-fg-muted text-xs">
              {spent}
              {stop}
            </div>
            <ForkToContinue owner={owner} bot={bot} running={running} onFork={() => void fork()} />
          </>
        )}
      </div>
    </div>
  );
}
