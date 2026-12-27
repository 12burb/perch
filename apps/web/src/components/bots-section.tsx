/**
 * The Forge (spec §5.3 "Four ways to make one: Forge UI (form + live test chat + templates)";
 * task 2.8).
 *
 * Making a bot is a form: who it is, what it is told, which brain it runs on, what it may use, and
 * what sets it off. A template fills that form in — it is a starting point, not a thing that
 * exists — and the test chat asks the bot something without saying it in a channel, so nobody has
 * to publish a bot to find out whether it works.
 */
import "@perch/ui/i18n/settings";
import { BOT_TEMPLATES, type BotTemplate } from "@perch/bots/templates";
import { Badge, BotBadge, Button, Dialog, EmptyState, Field, Input, Textarea, t } from "@perch/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { type FormEvent, useCallback, useId, useRef, useState } from "react";
import { readAmount } from "../lib/amount.ts";
import { api, RequestFailed, unwrap } from "../lib/api.ts";
import {
  type BotRow,
  type BotScope,
  botRunsQuery,
  botsQuery,
  botTokensQuery,
  channelsQuery,
  modelProfilesQuery,
  nestQuery,
} from "../lib/queries.ts";
import { isInReach } from "../lib/rooms.ts";
import { useConfirm } from "./confirm.tsx";
import { Loaded } from "./loaded.tsx";

function message(err: unknown): string {
  return err instanceof RequestFailed ? err.message : t("common.error");
}

/** The tools a bot can be given, in the order the Forge offers them (spec §5.3). */
const TOOLS = [
  "web_search",
  "http_fetch",
  "chat_read",
  "chat_post",
  "remember",
  "recall",
  "thread_facts",
  "mention",
  "wait_for_replies",
  "hand_off",
] as const;
type Tool = (typeof TOOLS)[number];
/** A template's tools are plain strings; only the ones this Forge offers make it into a draft. */
function toolsOf(names: readonly string[]): Tool[] {
  return TOOLS.filter((tool) => names.includes(tool));
}
type Trigger = NonNullable<BotRow["spec"]["triggers"]>[number];

type Draft = {
  handle: string;
  name: string;
  persona: string;
  profile: string;
  tools: Tool[];
  mention: boolean;
  dm: boolean;
  keyword: string;
  dailyUsd: string;
  visibility: "private" | "workspace";
  skills: BotTemplate["skills"];
};

export const EMPTY: Draft = {
  handle: "",
  name: "",
  persona: "",
  profile: "",
  tools: ["chat_read"],
  mention: true,
  dm: false,
  keyword: "",
  dailyUsd: "5",
  visibility: "private",
  skills: [],
};

function fromTemplate(template: BotTemplate): Draft {
  return {
    handle: template.handle,
    name: template.name,
    persona: template.persona,
    profile: "",
    tools: toolsOf(template.tools),
    mention: template.triggers.some((one) => one.on === "mention"),
    dm: template.triggers.some((one) => one.on === "dm"),
    keyword: template.triggers.find((one) => one.on === "keyword")?.match ?? "",
    dailyUsd: String(template.budget.dailyUsd ?? ""),
    visibility: "private",
    skills: template.skills ?? [],
  };
}

/** A bot's daily budget as the form's box begins with it. */
const dailyText = ({ budget }: BotRow) =>
  budget.dailyUsd === undefined ? "" : String(budget.dailyUsd);

/** A bot that exists, in the form that changes it. */
export function draftOf(bot: BotRow): Draft {
  const { spec } = bot;
  const triggers = spec.triggers ?? [];
  return {
    handle: bot.handle,
    name: bot.name,
    persona: spec.persona ?? "",
    profile: spec.brain?.profile ?? "",
    tools: toolsOf(spec.tools ?? []),
    mention: triggers.some((one) => one.on === "mention"),
    dm: triggers.some((one) => one.on === "dm"),
    keyword: triggers.find((one) => one.on === "keyword")?.match ?? "",
    dailyUsd: dailyText(bot),
    visibility: bot.visibility,
    skills: spec.skills,
  };
}

/**
 * The daily budget: null for none, undefined for one that is not an amount above zero. A box nobody
 * touched is what the bot has: it is not read again, in a notation it was not typed in.
 */
function dailyOf(draft: Draft, was?: BotRow): number | null | undefined {
  if (was && draft.dailyUsd === dailyText(was)) return was.budget.dailyUsd ?? null;
  const daily = readAmount(draft.dailyUsd);
  return daily === 0 ? undefined : daily;
}

/**
 * The draft as the api takes it (spec §7.1 `.../bots`), for a new bot or for one that exists. The
 * api stores a spec whole, and a bot can have more in it than this form shows (schedules, MCP
 * servers, further keywords): that goes back as it came.
 */
export function bodyOf(draft: Draft, was?: BotRow) {
  const before = was?.spec.triggers ?? [];
  const keyword = before.find((one) => one.on === "keyword");
  const typed = draft.keyword.trim();
  const triggers: Trigger[] = [
    ...(draft.mention ? [{ on: "mention" as const }] : []),
    ...(draft.dm ? [{ on: "dm" as const }] : []),
    ...(typed ? [{ ...keyword, on: "keyword" as const, match: typed }] : []),
    ...before.filter((one) => one !== keyword && one.on !== "mention" && one.on !== "dm"),
  ];
  const daily = dailyOf(draft, was);
  const { persona: _persona, brain, tools, skills: _skills, ...rest } = was?.spec ?? {};
  const { dailyUsd: _daily, ...limits } = was?.budget ?? {};
  const { profile: _profile, ...asks } = brain ?? {};
  const chosen = { ...asks, ...(draft.profile ? { profile: draft.profile } : {}) };
  const shown = new Set<string>(TOOLS);
  return {
    name: draft.name.trim(),
    ...(was?.visibility === draft.visibility ? {} : { visibility: draft.visibility }),
    budget: { ...limits, ...(typeof daily === "number" ? { dailyUsd: daily } : {}) },
    spec: {
      ...rest,
      ...(draft.persona.trim() ? { persona: draft.persona.trim() } : {}),
      ...(Object.keys(chosen).length > 0 ? { brain: chosen } : {}),
      tools: [...draft.tools, ...(tools ?? []).filter((one) => !shown.has(one))],
      triggers,
      ...(draft.skills && draft.skills.length > 0 ? { skills: draft.skills } : {}),
    },
  };
}

export function BotsSection(props: {
  workspaceId: string;
  workspaceSlug: string;
  canAdmin: boolean;
  myId: string;
}) {
  const bots = useQuery(botsQuery(props.workspaceId));
  const [draft, setDraft] = useState<Draft | null>(null);
  return (
    <section aria-labelledby="bots-heading" className="flex flex-col gap-4">
      <div className="flex flex-col gap-1">
        <h2 id="bots-heading" className="text-md font-semibold">
          {t("forge.title")}
        </h2>
        <p className="max-w-prose text-sm text-fg-muted">{t("forge.hint")}</p>
      </div>

      {bots.data && bots.data.length > 0 ? (
        <ul className="flex flex-col gap-2">
          {bots.data.map((bot) => (
            <li key={bot.id}>
              <BotCard
                workspaceId={props.workspaceId}
                bot={bot}
                canAdmin={props.canAdmin}
                canChange={props.canAdmin || bot.owner_id === props.myId}
              />
            </li>
          ))}
        </ul>
      ) : (
        <Loaded query={bots}>
          {() => <EmptyState title={t("forge.emptyTitle")} hint={t("forge.emptyHint")} />}
        </Loaded>
      )}

      <Nest workspaceId={props.workspaceId} canAdmin={props.canAdmin} />
      <Templates
        workspaceSlug={props.workspaceSlug}
        onPick={(template) => setDraft(fromTemplate(template))}
      />
      <BotForm
        workspaceId={props.workspaceId}
        canAdmin={props.canAdmin}
        draft={draft ?? EMPTY}
        onDraft={setDraft}
        onDone={() => setDraft(EMPTY)}
      />
    </section>
  );
}

/**
 * The Nest (spec §5.3 "Nest agents … join via the Bot API or the hermes adapter"; task 3.9): a team
 * an admin installs in one press. What comes out is ordinary bots — the tokens are shown once here
 * and nowhere else, because Perch keeps only their hashes.
 */
function Nest(props: { workspaceId: string; canAdmin: boolean }) {
  const queryClient = useQueryClient();
  const roster = useQuery(nestQuery(props.workspaceId));
  const [tokens, setTokens] = useState<{ name: string; token: string }[]>([]);
  const [error, setError] = useState<string | null>(null);
  const install = useMutation({
    mutationFn: async () =>
      unwrap(
        await api.POST("/api/workspaces/{ws}/nest", {
          params: { path: { ws: props.workspaceId } },
          body: {},
        }),
      ),
    onSuccess: async (result) => {
      setError(null);
      setTokens(
        (result.installed ?? [])
          .filter((one) => typeof one.token === "string" && one.token)
          .map((one) => ({ name: one.name, token: String(one.token) })),
      );
      await queryClient.invalidateQueries({ queryKey: ["workspace", props.workspaceId, "bots"] });
      await queryClient.invalidateQueries({ queryKey: ["workspace", props.workspaceId, "nest"] });
    },
    onError: (err: unknown) => setError(message(err)),
  });
  const agents = roster.data ?? [];
  if (agents.length === 0) return <Loaded query={roster}>{() => null}</Loaded>;
  const missing = agents.filter((one) => !one.installed).length;
  return (
    <div className="flex flex-col gap-2" data-testid="nest">
      <h3 className="text-sm font-semibold text-fg-muted">{t("nest.title")}</h3>
      <p className="max-w-prose text-sm text-fg-muted">{t("nest.hint")}</p>
      <ul className="grid gap-2 sm:grid-cols-2">
        {agents.map((agent) => (
          <li
            key={agent.handle}
            data-testid="nest-agent"
            className="flex flex-col gap-1 rounded border border-border bg-raised p-2"
          >
            <span className="flex flex-wrap items-center gap-2">
              <span className="font-medium">{agent.name}</span>
              <span className="font-mono text-sm text-fg-muted">@{agent.handle}</span>
              <Badge>{agent.door === "hermes" ? t("nest.doorHermes") : t("nest.doorBotApi")}</Badge>
              {agent.orchestrator ? <Badge tone="accent">{t("nest.orchestrator")}</Badge> : null}
              {agent.installed ? <Badge tone="success">{t("nest.installed")}</Badge> : null}
            </span>
            <span className="text-sm text-fg-muted">{agent.blurb}</span>
            {agent.connections.map((provider) => (
              <span key={provider} className="text-sm text-fg-subtle">
                {t("nest.needs", { provider })}
              </span>
            ))}
          </li>
        ))}
      </ul>
      {props.canAdmin && missing > 0 ? (
        <Button
          variant="secondary"
          className="self-start"
          data-testid="install-nest"
          disabled={install.isPending}
          onClick={() => install.mutate()}
        >
          {install.isPending ? t("nest.installing") : t("nest.install")}
        </Button>
      ) : null}
      {tokens.length > 0 ? (
        <div className="flex flex-col gap-1 rounded border border-border bg-raised p-2">
          <span className="text-sm text-fg-muted">{t("nest.tokens")}</span>
          {tokens.map((one) => (
            <code key={one.name} className="break-all font-mono text-sm">
              {one.name}: {one.token}
            </code>
          ))}
        </div>
      ) : null}
      {error ? (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      ) : null}
    </div>
  );
}

/** The six starting points (spec §5.3). Picking one fills the form in; nothing is created yet. */
function Templates(props: { onPick: (template: BotTemplate) => void; workspaceSlug: string }) {
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center gap-2">
        <h3 className="text-sm font-semibold text-fg-muted">{t("forge.templates")}</h3>
        {/* The same templates are in the Hub, beside the connectors, skills and stacks (task 4.12). */}
        <Link
          to="/$workspace/hub"
          params={{ workspace: props.workspaceSlug }}
          className="ml-auto text-sm text-accent underline-offset-2 hover:underline"
        >
          {t("forge.browseHub")}
        </Link>
      </div>
      <ul className="grid gap-2 sm:grid-cols-2">
        {BOT_TEMPLATES.map((template) => (
          <li key={template.id}>
            <Button
              variant="secondary"
              data-testid="bot-template"
              className="h-auto w-full flex-col items-start gap-1 p-2 text-left"
              onClick={() => props.onPick(template)}
            >
              <span className="font-medium">{template.name}</span>
              <span className="whitespace-normal text-sm text-fg-muted">{template.blurb}</span>
            </Button>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Makes a bot, or changes `bot` when there is one. */
export function BotForm(props: {
  workspaceId: string;
  canAdmin: boolean;
  draft: Draft;
  onDraft: (draft: Draft) => void;
  /** It is stored, or there is nothing to store after all. */
  onDone: () => void;
  bot?: BotRow;
}) {
  const id = useId();
  const queryClient = useQueryClient();
  const profiles = useQuery(modelProfilesQuery(props.workspaceId));
  const [error, setError] = useState<string | null>(null);
  const [unread, setUnread] = useState<string | null>(null);
  const { bot, draft } = props;
  const title = bot ? t("forge.editBot", { name: bot.name }) : t("forge.newBot");
  const set = (patch: Partial<Draft>) => props.onDraft({ ...draft, ...patch });

  const save = useMutation({
    mutationFn: async () =>
      bot
        ? unwrap(
            await api.PATCH("/api/workspaces/{ws}/bots/{bot}", {
              params: { path: { ws: props.workspaceId, bot: bot.id } },
              body: bodyOf(draft, bot),
            }),
          )
        : unwrap(
            await api.POST("/api/workspaces/{ws}/bots", {
              params: { path: { ws: props.workspaceId } },
              body: { ...bodyOf(draft), handle: draft.handle.trim().toLowerCase() },
            }),
          ),
    onSuccess: async () => {
      setError(null);
      props.onDone();
      await queryClient.invalidateQueries({ queryKey: ["workspace", props.workspaceId, "bots"] });
    },
    onError: (err: unknown) => setError(message(err)),
  });

  return (
    <form
      aria-label={title}
      className="flex flex-col gap-3 rounded border border-border bg-raised p-3"
      onSubmit={(event: FormEvent) => {
        event.preventDefault();
        // A ceiling nobody could read is not "no ceiling", which is what an empty box means.
        const daily = dailyOf(draft, bot);
        setUnread(daily === undefined ? t("forge.dailyUnread") : null);
        if (daily !== undefined) save.mutate();
      }}
    >
      <h3 className="text-sm font-semibold">{title}</h3>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field id={`${id}-name`} label={t("forge.name")}>
          {(control) => (
            <Input
              {...control}
              value={draft.name}
              required
              // Opening the form is asking to type in it.
              autoFocus={bot !== undefined}
              onChange={(event) => set({ name: event.target.value })}
            />
          )}
        </Field>
        <Field id={`${id}-handle`} label={t("forge.handle")} hint={t("forge.handleHint")}>
          {(control) => (
            <Input
              {...control}
              value={draft.handle}
              required
              disabled={bot !== undefined}
              onChange={(event) => set({ handle: event.target.value })}
            />
          )}
        </Field>
      </div>
      <Field id={`${id}-persona`} label={t("forge.persona")} hint={t("forge.personaHint")}>
        {(control) => (
          <Textarea
            {...control}
            rows={4}
            value={draft.persona}
            onChange={(event) => set({ persona: event.target.value })}
          />
        )}
      </Field>
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="flex flex-col gap-1">
          <label htmlFor={`${id}-brain`} className="text-sm font-medium">
            {t("forge.brain")}
          </label>
          <select
            id={`${id}-brain`}
            value={draft.profile}
            onChange={(event) => set({ profile: event.target.value })}
            className="h-8 rounded border border-border bg-surface px-2 text-md"
          >
            <option value="">{t("forge.brainDefault")}</option>
            {(profiles.data ?? []).map((profile) => (
              <option key={profile.id} value={profile.name}>
                {profile.name}
              </option>
            ))}
          </select>
        </div>
        <Field
          id={`${id}-budget`}
          label={t("forge.daily")}
          hint={t("forge.dailyHint")}
          error={unread}
        >
          {(control) => (
            <Input
              {...control}
              inputMode="decimal"
              value={draft.dailyUsd}
              onChange={(event) => set({ dailyUsd: event.target.value })}
            />
          )}
        </Field>
      </div>

      <fieldset className="flex flex-col gap-1">
        <legend className="text-sm font-medium">{t("forge.tools")}</legend>
        <div className="flex flex-wrap gap-2">
          {TOOLS.map((tool) => (
            <label key={tool} className="flex items-center gap-1 text-sm">
              <input
                type="checkbox"
                checked={draft.tools.includes(tool)}
                onChange={(event) =>
                  set({
                    tools: event.target.checked
                      ? [...draft.tools, tool]
                      : draft.tools.filter((one) => one !== tool),
                  })
                }
              />
              {tool}
            </label>
          ))}
        </div>
      </fieldset>

      <fieldset className="flex flex-col gap-1">
        <legend className="text-sm font-medium">{t("forge.triggers")}</legend>
        <div className="flex flex-wrap items-center gap-3">
          <label className="flex items-center gap-1 text-sm">
            <input
              type="checkbox"
              checked={draft.mention}
              onChange={(event) => set({ mention: event.target.checked })}
            />
            {t("forge.onMention")}
          </label>
          <label className="flex items-center gap-1 text-sm">
            <input
              type="checkbox"
              checked={draft.dm}
              onChange={(event) => set({ dm: event.target.checked })}
            />
            {t("forge.onDm")}
          </label>
          <span className="flex items-center gap-1 text-sm">
            <label htmlFor={`${id}-keyword`}>{t("forge.onKeyword")}</label>
            <Input
              id={`${id}-keyword`}
              className="h-7 w-40"
              value={draft.keyword}
              onChange={(event) => set({ keyword: event.target.value })}
            />
          </span>
        </div>
      </fieldset>

      <div className="flex flex-wrap items-center gap-3">
        <label className="flex items-center gap-1 text-sm">
          <input
            type="checkbox"
            disabled={!props.canAdmin}
            checked={draft.visibility === "workspace"}
            onChange={(event) =>
              set({ visibility: event.target.checked ? "workspace" : "private" })
            }
          />
          {t("forge.shared")}
        </label>
        <Button type="submit" variant="primary" disabled={save.isPending}>
          {bot ? t("common.save") : save.isPending ? t("forge.creating") : t("forge.create")}
        </Button>
        {bot ? (
          <Button variant="ghost" onClick={props.onDone}>
            {t("common.cancel")}
          </Button>
        ) : null}
        {error ? (
          <p role="alert" className="text-sm text-danger">
            {error}
          </p>
        ) : null}
      </div>
    </form>
  );
}

/** One bot: where it is, what it has cost, a test chat, and the switch that pauses it. */
/** What a token may do (spec §7.3), in the order the form offers them. */
const SCOPES: BotScope[] = [
  "chat:write",
  "chat:read",
  "channels:read",
  "files:write",
  "tools:call",
  "sessions:open",
  "work:write",
];

const DEFAULT_SCOPES: BotScope[] = ["chat:write", "chat:read", "channels:read"];

/** Why a token stopped working, and what puts the bot right: a bot that has gone quiet is looked up here. */
function whyEnded(row: {
  ended: "expired" | "maker_left" | null;
  expires_at: string | null;
  created_by: { name: string } | null;
}): string {
  if (row.ended === "expired") {
    const when = row.expires_at ? new Date(row.expires_at).toLocaleDateString() : "";
    return t("forge.tokenExpired", { when });
  }
  return t("forge.tokenMakerLeft", { name: row.created_by?.name ?? t("forge.tokenMaker") });
}

/**
 * Bot API tokens (spec §7.3; task 2.19). A token is how a program outside Perch acts as this bot,
 * so the form is the permission decision: what it may do is chosen here and refused elsewhere.
 * The value is shown once — afterwards the list has a hint and nothing else.
 */
export function BotTokens(props: { workspaceId: string; botId: string }) {
  const queryClient = useQueryClient();
  const tokens = useQuery(botTokensQuery(props.workspaceId, props.botId));
  const nameId = useId();
  const [name, setName] = useState("");
  const [scopes, setScopes] = useState<BotScope[]>(DEFAULT_SCOPES);
  const [minted, setMinted] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const refresh = () =>
    queryClient.invalidateQueries({
      queryKey: ["workspace", props.workspaceId, "bots", props.botId, "tokens"],
    });

  const mint = useMutation({
    mutationFn: async () =>
      unwrap(
        await api.POST("/api/workspaces/{ws}/bots/{bot}/tokens", {
          params: { path: { ws: props.workspaceId, bot: props.botId } },
          body: { name: name.trim(), scopes },
        }),
      ),
    onSuccess: async (result) => {
      setError(null);
      setMinted(result.token);
      setCopied(false);
      setName("");
      await refresh();
    },
    onError: (err: unknown) => setError(message(err)),
  });

  const revoke = useMutation({
    // 204: there is no body to unwrap, only a failure to notice.
    mutationFn: async (id: string) => {
      const result = await api.DELETE("/api/workspaces/{ws}/bots/{bot}/tokens/{token}", {
        params: { path: { ws: props.workspaceId, bot: props.botId, token: id } },
      });
      if (result.error) throw new RequestFailed(result.response.status, result.error);
    },
    onSuccess: async () => {
      setError(null);
      await refresh();
    },
    onError: (err: unknown) => setError(message(err)),
  });

  const { ask, question } = useConfirm();
  const toggle = (scope: BotScope, on: boolean) =>
    setScopes((was) => (on ? [...was, scope] : was.filter((one) => one !== scope)));

  return (
    <details className="rounded border border-border">
      <summary className="cursor-pointer px-2 py-1 text-sm font-medium">
        {t("forge.tokens")}
      </summary>
      <div className="flex flex-col gap-2 p-2">
        <p className="text-sm text-fg-muted">{t("forge.tokensHint")}</p>

        <ul aria-label={t("forge.tokens")} className="flex flex-col gap-1">
          {(tokens.data ?? []).map((row) => (
            <li
              key={row.id}
              data-testid="bot-token"
              className="flex flex-wrap items-center gap-2 text-sm"
            >
              <span className="font-medium">{row.name}</span>
              <code className="rounded bg-raised px-1">{row.hint}</code>
              <span className="text-fg-muted">{row.scopes.join(", ")}</span>
              {row.created_by ? (
                <span className="text-fg-muted">
                  {t("forge.tokenMadeBy", { name: row.created_by.name })}
                </span>
              ) : null}
              <span className="text-fg-muted">
                {row.last_used_at
                  ? t("forge.tokenLastUsed", {
                      when: new Date(row.last_used_at).toLocaleDateString(),
                    })
                  : t("forge.tokenNeverUsed")}
              </span>
              {row.ended ? <span className="text-danger">{whyEnded(row)}</span> : null}
              <Button
                size="sm"
                variant="ghost"
                className="ml-auto"
                aria-label={`${t("forge.revoke")} ${row.name}`}
                onClick={() =>
                  ask({
                    title: t("forge.revokeTitle", { name: row.name }),
                    words: t("forge.revokeWords"),
                    action: t("forge.revoke"),
                    onConfirm: () => revoke.mutate(row.id),
                  })
                }
              >
                {t("forge.revoke")}
              </Button>
            </li>
          ))}
          {(tokens.data ?? []).length === 0 ? (
            <li>
              <Loaded query={tokens}>
                {() => <p className="text-sm text-fg-muted">{t("forge.noTokens")}</p>}
              </Loaded>
            </li>
          ) : null}
        </ul>
        {question}

        {minted ? (
          <div className="flex flex-col gap-1 rounded bg-raised p-2">
            <p className="text-sm">{t("forge.tokenOnce")}</p>
            <div className="flex items-center gap-2">
              <code data-testid="bot-token-value" className="flex-1 break-all text-sm">
                {minted}
              </code>
              <Button
                size="sm"
                variant="secondary"
                onClick={() => {
                  void navigator.clipboard?.writeText(minted).then(() => setCopied(true));
                }}
              >
                {copied ? t("forge.copied") : t("forge.copy")}
              </Button>
            </div>
          </div>
        ) : null}

        <Field id={nameId} label={t("forge.tokenName")}>
          {(control) => (
            <Input
              {...control}
              value={name}
              placeholder={t("forge.tokenNamePlaceholder")}
              onChange={(event) => setName(event.target.value)}
            />
          )}
        </Field>
        <fieldset className="flex flex-col gap-1">
          <legend className="text-sm font-medium">{t("forge.tokenScopes")}</legend>
          <div className="flex flex-wrap gap-2">
            {SCOPES.map((scope) => (
              <label key={scope} className="flex items-center gap-1 text-sm">
                <input
                  type="checkbox"
                  checked={scopes.includes(scope)}
                  onChange={(event) => toggle(scope, event.target.checked)}
                />
                {t(`scope.${scope}`)}
              </label>
            ))}
          </div>
        </fieldset>
        <Button
          variant="secondary"
          disabled={mint.isPending || name.trim() === "" || scopes.length === 0}
          onClick={() => mint.mutate()}
        >
          {mint.isPending ? t("forge.minting") : t("forge.mintToken")}
        </Button>
        {error ? (
          <p role="alert" className="text-sm text-danger">
            {error}
          </p>
        ) : null}
      </div>
    </details>
  );
}

/** The form over a bot that exists, with a draft of its own. */
function EditBot(props: {
  workspaceId: string;
  canAdmin: boolean;
  bot: BotRow;
  onDone: () => void;
}) {
  const [draft, setDraft] = useState(() => draftOf(props.bot));
  return <BotForm {...props} draft={draft} onDraft={setDraft} />;
}

/** Deleting a bot asks first: nothing brings it back. */
function DeleteBot(props: { workspaceId: string; bot: BotRow; onClose: () => void }) {
  const queryClient = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  const remove = useMutation({
    mutationFn: async () => {
      const result = await api.DELETE("/api/workspaces/{ws}/bots/{bot}", {
        params: { path: { ws: props.workspaceId, bot: props.bot.id } },
      });
      if (result.error) throw new RequestFailed(result.response.status, result.error);
    },
    onSuccess: async () => {
      props.onClose();
      await queryClient.invalidateQueries({ queryKey: ["workspace", props.workspaceId] });
    },
    onError: (err: unknown) => setError(message(err)),
  });
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) props.onClose();
      }}
      title={t("forge.deleteTitle", { name: props.bot.name })}
      description={t(inRepository(props.bot) ? "forge.deleteSpec" : "forge.deleteBody")}
    >
      {error ? (
        <p role="alert" className="pb-3 text-sm text-danger">
          {error}
        </p>
      ) : null}
      <div className="flex flex-wrap justify-end gap-2">
        <Button variant="ghost" onClick={props.onClose}>
          {t("common.cancel")}
        </Button>
        <Button variant="danger" disabled={remove.isPending} onClick={() => remove.mutate()}>
          {t("forge.deleteConfirm")}
        </Button>
      </div>
    </Dialog>
  );
}

/** A bot whose files are in a project's repository: a reload there writes over what is set here. */
const inRepository = (bot: BotRow) => bot.level === "spec" || bot.level === "code";

export function BotCard(props: {
  workspaceId: string;
  bot: BotRow;
  canAdmin: boolean;
  canChange: boolean;
}) {
  const queryClient = useQueryClient();
  const channels = useQuery(channelsQuery(props.workspaceId));
  const runs = useQuery(botRunsQuery(props.workspaceId, props.bot.id));
  const [error, setError] = useState<string | null>(null);
  const [asked, setAsked] = useState("");
  const [reply, setReply] = useState<string | null>(null);
  const [open, setOpen] = useState<"edit" | "delete" | null>(null);
  const edit = useRef<HTMLButtonElement>(null);
  // The Bots tab links to one bot's card, which is there only once the list has loaded.
  const anchor = `bot-${props.bot.id}`;
  const arrived = useCallback(
    (card: HTMLElement | null) => {
      if (card && window.location.hash === `#${anchor}`) card.scrollIntoView();
    },
    [anchor],
  );
  const refresh = () =>
    queryClient.invalidateQueries({ queryKey: ["workspace", props.workspaceId, "bots"] });

  const install = useMutation({
    mutationFn: async (input: { channelId: string; on: boolean }) =>
      input.on
        ? unwrap(
            await api.POST("/api/workspaces/{ws}/bots/{bot}/install", {
              params: { path: { ws: props.workspaceId, bot: props.bot.id } },
              body: { channel_id: input.channelId },
            }),
          )
        : unwrap(
            await api.DELETE("/api/workspaces/{ws}/bots/{bot}/install/{channel}", {
              params: {
                path: {
                  ws: props.workspaceId,
                  bot: props.bot.id,
                  channel: input.channelId,
                },
              },
            }),
          ),
    onSuccess: async () => {
      setError(null);
      await refresh();
    },
    onError: (err: unknown) => setError(message(err)),
  });

  const test = useMutation({
    mutationFn: async () => {
      const channelId = props.bot.channels[0] ?? channels.data?.find(isInReach)?.id ?? "";
      return unwrap(
        await api.POST("/api/workspaces/{ws}/bots/{bot}/test", {
          params: { path: { ws: props.workspaceId, bot: props.bot.id } },
          body: { text: asked, channel_id: channelId },
        }),
      );
    },
    onSuccess: async (answer) => {
      setError(null);
      setReply(answer.reply);
      await queryClient.invalidateQueries({
        queryKey: ["workspace", props.workspaceId, "bots", props.bot.id, "runs"],
      });
    },
    onError: (err: unknown) => setError(message(err)),
  });

  const pause = useMutation({
    mutationFn: async () =>
      unwrap(
        await api.PATCH("/api/workspaces/{ws}/bots/{bot}", {
          params: { path: { ws: props.workspaceId, bot: props.bot.id } },
          body: { status: props.bot.status === "active" ? "paused" : "active" },
        }),
      ),
    onSuccess: refresh,
    onError: (err: unknown) => setError(message(err)),
  });

  const daily = props.bot.budget.dailyUsd;
  const spent = (runs.data ?? []).reduce((total, run) => total + run.cost_usd, 0);

  return (
    <article
      id={anchor}
      ref={arrived}
      data-testid="bot"
      className="flex flex-col gap-2 rounded border border-border bg-raised p-3"
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium">{props.bot.name}</span>
        <BotBadge />
        <span className="text-sm text-fg-muted">@{props.bot.handle}</span>
        {props.bot.visibility === "workspace" ? <Badge>{t("forge.shared")}</Badge> : null}
        {props.bot.status !== "active" ? <Badge tone="warning">{t("forge.paused")}</Badge> : null}
        <span className="ml-auto text-sm text-fg-muted">
          {/* Not known is not nothing spent. */}
          {t("forge.spent", { amount: runs.data ? spent.toFixed(2) : "?" })} ·{" "}
          {daily === undefined
            ? t("forge.noCap")
            : t("forge.cap", { amount: daily < 0.01 ? String(daily) : daily.toFixed(2) })}
        </span>
        <Button size="sm" variant="ghost" onClick={() => pause.mutate()}>
          {props.bot.status === "active" ? t("forge.pause") : t("forge.resume")}
        </Button>
        {props.canChange && !inRepository(props.bot) ? (
          <Button
            ref={edit}
            size="sm"
            variant="ghost"
            aria-expanded={open === "edit"}
            aria-label={t("forge.editBot", { name: props.bot.name })}
            onClick={() => setOpen(open === "edit" ? null : "edit")}
          >
            {t("forge.edit")}
          </Button>
        ) : null}
        {props.canChange ? (
          <Button
            size="sm"
            variant="ghost"
            aria-label={t("forge.deleteBot", { name: props.bot.name })}
            onClick={() => setOpen("delete")}
          >
            {t("common.delete")}
          </Button>
        ) : null}
      </div>
      {inRepository(props.bot) ? (
        <p className="text-sm text-fg-muted">{t("forge.inRepository")}</p>
      ) : null}
      {props.bot.source_error && props.bot.status !== "active" ? (
        <p data-testid="bot-switched-off" className="break-words text-sm text-fg-muted">
          {t("forge.switchedOff", { why: props.bot.source_error })}
        </p>
      ) : null}
      {open === "edit" ? (
        <EditBot
          workspaceId={props.workspaceId}
          canAdmin={props.canAdmin}
          bot={props.bot}
          onDone={() => {
            setOpen(null);
            // The form had the focus and is gone; a keyboard goes on from the button that opened it.
            edit.current?.focus();
          }}
        />
      ) : null}
      {open === "delete" ? (
        <DeleteBot workspaceId={props.workspaceId} bot={props.bot} onClose={() => setOpen(null)} />
      ) : null}

      <fieldset className="flex flex-col gap-1">
        <legend className="text-sm font-medium">{t("forge.inChannels")}</legend>
        <div className="flex flex-wrap gap-2">
          {(channels.data ?? [])
            .filter((channel) => channel.name && isInReach(channel))
            .map((channel) => (
              <label key={channel.id} className="flex items-center gap-1 text-sm">
                <input
                  type="checkbox"
                  checked={props.bot.channels.includes(channel.id)}
                  onChange={(event) =>
                    install.mutate({ channelId: channel.id, on: event.target.checked })
                  }
                />
                #{channel.name}
              </label>
            ))}
          <Loaded query={channels}>{() => null}</Loaded>
        </div>
      </fieldset>

      {/* An outside bot answers from where it runs, so there is nothing here to try it with. */}
      {props.bot.level === "external" ? null : (
        <div className="flex flex-wrap items-end gap-2">
          <div className="flex min-w-48 flex-1 flex-col gap-1">
            <label htmlFor={`test-${props.bot.id}`} className="text-sm font-medium">
              {t("forge.test")}
            </label>
            <Input
              id={`test-${props.bot.id}`}
              value={asked}
              placeholder={t("forge.testPlaceholder")}
              onChange={(event) => setAsked(event.target.value)}
            />
          </div>
          <Button
            variant="secondary"
            disabled={test.isPending || asked.trim() === ""}
            onClick={() => test.mutate()}
          >
            {test.isPending ? t("forge.asking") : t("forge.ask")}
          </Button>
        </div>
      )}
      <BotTokens workspaceId={props.workspaceId} botId={props.bot.id} />

      {reply ? (
        <p
          data-testid="bot-test-reply"
          className="whitespace-pre-wrap rounded bg-raised p-2 text-sm"
        >
          {reply}
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      ) : null}
    </article>
  );
}
