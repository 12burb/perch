/**
 * TanStack Query definitions shared by routes and components. Keys are stable strings so mutations
 * can invalidate precisely.
 */

import type { components, paths } from "@perch/api-client";
import { infiniteQueryOptions, queryOptions } from "@tanstack/react-query";
import { UNSETTLED_POLL_MS, unsettled } from "../code/project-status.ts";
import { api, unwrap } from "./api.ts";

export type MyWorkspace = components["schemas"]["MyWorkspace"];
export type Me = components["schemas"]["Me"];
export type Member = components["schemas"]["Member"];
export type AuditRow = components["schemas"]["AuditRow"];
/** Work mode's rows (task 3.26), named once so every layout agrees on what an item is. */
export type WorkItemRow = components["schemas"]["WorkItemRow"];
/** One item with its description, which no list has. */
export type WorkItemFull = components["schemas"]["WorkItem"];
export type CycleRow = components["schemas"]["Cycle"];
export type ModuleRow = components["schemas"]["Module"];
export type SavedViewRow = components["schemas"]["SavedView"];
export type RunnerRow = components["schemas"]["Runner"];
export type ProjectRow = components["schemas"]["Project"];
export type DeployKeyRow = components["schemas"]["DeployKey"];
export type SessionRow = components["schemas"]["Session"];
export type SessionEventRecord = components["schemas"]["SessionEventRecord"];
export type CredentialRow = components["schemas"]["Credential"];
export type ModelProfileRow = components["schemas"]["ModelProfile"];
export type CatalogModel = components["schemas"]["CatalogModel"];
export type ProviderRow = components["schemas"]["Provider"];
export type ConnectionRow = components["schemas"]["Connection"];
export type ConnectionGrantRow = components["schemas"]["ConnectionGrant"];
export type ConnectionProviderRow = components["schemas"]["ConnectionProvider"];
export type WebhookRow = components["schemas"]["Webhook"];
export type ChannelRow = components["schemas"]["Channel"];
export type ChannelMemberRow = components["schemas"]["ChannelMember"];
export type MessageRow = components["schemas"]["Message"];

export const meQuery = queryOptions({
  queryKey: ["me"],
  queryFn: async () => unwrap(await api.GET("/api/me")),
});

export const workspacesQuery = queryOptions({
  queryKey: ["workspaces"],
  queryFn: async () => unwrap(await api.GET("/api/workspaces")).workspaces,
});

export const instanceQuery = queryOptions({
  queryKey: ["instance"],
  queryFn: async () => unwrap(await api.GET("/api/instance")),
  staleTime: Number.POSITIVE_INFINITY,
});

export function membersQuery(workspaceId: string) {
  return queryOptions({
    queryKey: ["workspace", workspaceId, "members"],
    queryFn: async () =>
      unwrap(
        await api.GET("/api/workspaces/{ws}/members", { params: { path: { ws: workspaceId } } }),
      ).members,
  });
}

/** The invites a workspace is still waiting on (ADR-0199); for the people who may invite. */
export function invitesQuery(workspaceId: string) {
  return queryOptions({
    queryKey: ["workspace", workspaceId, "invites"],
    queryFn: async () =>
      unwrap(
        await api.GET("/api/workspaces/{ws}/invites", { params: { path: { ws: workspaceId } } }),
      ).invites,
  });
}

/** What the audit page narrows by (task 4.5); an empty field is left out of the request. */
export type AuditFilters = {
  action?: string;
  actor_type?: "user" | "bot" | "system" | "runner";
  from?: string;
  to?: string;
  limit?: number;
};

/** The filters as query parameters, with the empty ones dropped. */
export function auditParams(filters: AuditFilters): Record<string, string | number> {
  const params: Record<string, string | number> = { limit: filters.limit ?? 100 };
  if (filters.action) params.action = filters.action;
  if (filters.actor_type) params.actor_type = filters.actor_type;
  // A date input gives a day; the log is in instants, so a day means all of it, and where this
  // person is: the table shows their own time. A date with a time and no zone is a local one.
  if (filters.from) params.from = new Date(`${filters.from}T00:00:00`).toISOString();
  if (filters.to) params.to = new Date(`${filters.to}T23:59:59.999`).toISOString();
  return params;
}

export function auditQuery(workspaceId: string, filters: AuditFilters = {}) {
  const params = auditParams(filters);
  return queryOptions({
    queryKey: ["workspace", workspaceId, "audit", params],
    queryFn: async () =>
      unwrap(
        await api.GET("/api/workspaces/{ws}/audit", {
          params: { path: { ws: workspaceId }, query: params },
        }),
      ),
  });
}

/** What this instance keeps, for whoever set it up; anybody else is refused and sees nothing. */
export function instanceSettingsQuery() {
  return queryOptions({
    queryKey: ["instance", "settings"],
    retry: false,
    queryFn: async () => unwrap(await api.GET("/api/admin/settings", {})),
  });
}

/** A hosted runner somebody is waiting for (ADR-0205). */
export function onItsWay(runner: RunnerRow): boolean {
  return runner.status === "starting" || runner.status === "pulling";
}

export function runnersQuery(workspaceId: string) {
  return queryOptions({
    queryKey: ["workspace", workspaceId, "runners"],
    queryFn: async () =>
      unwrap(
        await api.GET("/api/workspaces/{ws}/runners", { params: { path: { ws: workspaceId } } }),
      ).runners,
    // The socket says when one starts and is there; how far a start is, only asking does.
    refetchInterval: (query) => (query.state.data?.some(onItsWay) ? 3_000 : false),
  });
}

export function projectsQuery(workspaceId: string) {
  return queryOptions({
    queryKey: ["workspace", workspaceId, "projects"],
    queryFn: async () =>
      unwrap(
        await api.GET("/api/workspaces/{ws}/projects", { params: { path: { ws: workspaceId } } }),
      ).projects,
    // The socket is how this list normally hears about a setup finishing; the poller is what
    // happens when it does not (ADR-0115).
    refetchInterval: (query) => (unsettled(query.state.data) ? UNSETTLED_POLL_MS : false),
  });
}

/**
 * What a finished item cost (task 3.22). Nothing is stored, so this is asked for per item and only
 * where it is shown — a board of two hundred cards does not roll up two hundred sessions.
 */
export function workItemCostQuery(workItemId: string) {
  return queryOptions({
    queryKey: ["work-item", workItemId, "cost"],
    queryFn: async () =>
      unwrap(await api.GET("/api/work-items/{id}/cost", { params: { path: { id: workItemId } } })),
  });
}

/** What a list of work items is narrowed by, and how it is ordered: the api does both. */
export type WorkFilter = Omit<
  NonNullable<
    paths["/api/workspaces/{ws}/projects/{project}/work-items"]["get"]["parameters"]["query"]
  >,
  "cursor"
>;

/** One page of a column or a list; the next one comes when somebody asks for it. */
const WORK_PAGE = 50;

/**
 * A list of a project's items, a page at a time (spec §4 "Work (Plane)"; task 3.13). A board is one of
 * these for each of its columns, so no column can crowd another one out.
 */
export function workItemsQuery(workspaceId: string, projectId: string, filter: WorkFilter = {}) {
  return infiniteQueryOptions({
    queryKey: ["workspace", workspaceId, "work", projectId, filter],
    queryFn: async ({ pageParam }) =>
      unwrap(
        await api.GET("/api/workspaces/{ws}/projects/{project}/work-items", {
          params: {
            path: { ws: workspaceId, project: projectId },
            query: { limit: WORK_PAGE, ...filter, ...(pageParam ? { cursor: pageParam } : {}) },
          },
        }),
      ),
    initialPageParam: "",
    getNextPageParam: (last) => last.next_cursor,
    enabled: Boolean(projectId),
  });
}

/**
 * What a board is before any of its items: its columns, the view it is of, and how much there is. A view
 * is part of the key: two views of one project are two lists, and switching between them should not show
 * the other's for a frame (task 3.26).
 */
export function workBoardQuery(workspaceId: string, projectId: string, filter: WorkFilter) {
  return queryOptions({
    queryKey: ["workspace", workspaceId, "work", projectId, "board", filter],
    queryFn: async () =>
      unwrap(
        await api.GET("/api/workspaces/{ws}/projects/{project}/work-items", {
          params: {
            path: { ws: workspaceId, project: projectId },
            query: { ...filter, limit: 1 },
          },
        }),
      ),
    enabled: Boolean(projectId),
    retry: false,
  });
}

/** The item called `KEY-123` in this project, wherever in its lists it is. */
export async function itemNamed(
  workspaceId: string,
  projectId: string,
  identifier: string,
): Promise<WorkItemRow | null> {
  const { items } = unwrap(
    await api.GET("/api/workspaces/{ws}/projects/{project}/work-items", {
      params: {
        path: { ws: workspaceId, project: projectId },
        query: { q: identifier, limit: 1 },
      },
    }),
  );
  const [found] = items;
  return found?.identifier.toUpperCase() === identifier.toUpperCase() ? found : null;
}

export function workItemQuery(itemId: string) {
  return queryOptions({
    queryKey: ["work-item", itemId],
    queryFn: async () =>
      unwrap(await api.GET("/api/work-items/{id}", { params: { path: { id: itemId } } })),
    enabled: Boolean(itemId),
    retry: false,
  });
}

/** The branches waiting to land on a project, and the ones that lately did or did not (ADR-0202). */
export function mergeQueueQuery(workspaceId: string, projectId: string) {
  return queryOptions({
    queryKey: ["workspace", workspaceId, "merge-queue", projectId],
    queryFn: async () =>
      unwrap(
        await api.GET("/api/workspaces/{ws}/projects/{project}/merge-queue", {
          params: { path: { ws: workspaceId, project: projectId } },
        }),
      ).entries,
  });
}

/** The races run on one item, newest first. */
export function itemRacesQuery(workspaceId: string, projectId: string, itemId: string) {
  return queryOptions({
    queryKey: ["workspace", workspaceId, "races", projectId, itemId],
    queryFn: async () =>
      unwrap(
        await api.GET("/api/workspaces/{ws}/projects/{project}/races", {
          params: {
            path: { ws: workspaceId, project: projectId },
            query: { work_item_id: itemId },
          },
        }),
      ).races,
  });
}

/**
 * The planning around the items (task 3.26): the cycles and modules of a project, the views this
 * person can see, what is waiting in intake, and one item's relations.
 */
export function cyclesQuery(workspaceId: string, projectId: string) {
  return queryOptions({
    queryKey: ["workspace", workspaceId, "cycles", projectId],
    queryFn: async () =>
      unwrap(
        await api.GET("/api/workspaces/{ws}/projects/{project}/cycles", {
          params: { path: { ws: workspaceId, project: projectId } },
        }),
      ),
    enabled: Boolean(projectId),
  });
}

export function modulesQuery(workspaceId: string, projectId: string) {
  return queryOptions({
    queryKey: ["workspace", workspaceId, "modules", projectId],
    queryFn: async () =>
      unwrap(
        await api.GET("/api/workspaces/{ws}/projects/{project}/modules", {
          params: { path: { ws: workspaceId, project: projectId } },
        }),
      ),
    enabled: Boolean(projectId),
  });
}

export function viewsQuery(workspaceId: string, projectId: string) {
  return queryOptions({
    queryKey: ["workspace", workspaceId, "views", projectId],
    queryFn: async () =>
      unwrap(
        await api.GET("/api/workspaces/{ws}/views", {
          params: { path: { ws: workspaceId }, query: projectId ? { project: projectId } : {} },
        }),
      ),
  });
}

export function intakeQuery(workspaceId: string, projectId: string) {
  return infiniteQueryOptions({
    queryKey: ["workspace", workspaceId, "intake", projectId],
    queryFn: async ({ pageParam }) =>
      unwrap(
        await api.GET("/api/workspaces/{ws}/projects/{project}/intake", {
          params: {
            path: { ws: workspaceId, project: projectId },
            query: { limit: WORK_PAGE, ...(pageParam ? { cursor: pageParam } : {}) },
          },
        }),
      ),
    initialPageParam: "",
    getNextPageParam: (last) => last.next_cursor,
    enabled: Boolean(projectId),
  });
}

/** Not under the item's own key: what an item's sub-items are changes when one of them does. */
export function relationsQuery(itemId: string) {
  return queryOptions({
    queryKey: ["work-relations", itemId],
    queryFn: async () =>
      unwrap(await api.GET("/api/work-items/{id}/relations", { params: { path: { id: itemId } } })),
    enabled: Boolean(itemId),
  });
}

export function burndownQuery(cycleId: string) {
  return queryOptions({
    queryKey: ["cycle", cycleId, "burndown"],
    queryFn: async () =>
      unwrap(await api.GET("/api/cycles/{id}/burndown", { params: { path: { id: cycleId } } })),
    enabled: Boolean(cycleId),
  });
}

/** What a workspace has spent, and the ceilings on it (task 4.2). */
/** What was spent in the last thirty days, which is what Spending says that it shows. */
export function usageQuery(workspaceId: string, groupBy: "model" | "provider" | "actor" | "day") {
  return queryOptions({
    queryKey: ["workspace", workspaceId, "usage", groupBy],
    queryFn: async () => {
      const from = new Date(Date.now() - 30 * 86_400_000).toISOString();
      return unwrap(
        await api.GET("/api/workspaces/{ws}/usage", {
          params: { path: { ws: workspaceId }, query: { group_by: groupBy, from } },
        }),
      );
    },
  });
}

export function budgetsQuery(workspaceId: string) {
  return queryOptions({
    queryKey: ["workspace", workspaceId, "budgets"],
    queryFn: async () =>
      unwrap(
        await api.GET("/api/workspaces/{ws}/budgets", { params: { path: { ws: workspaceId } } }),
      ),
  });
}

export function deployKeyQuery(workspaceId: string) {
  return queryOptions({
    queryKey: ["workspace", workspaceId, "deploy-key"],
    queryFn: async () =>
      unwrap(
        await api.GET("/api/workspaces/{ws}/deploy-key", { params: { path: { ws: workspaceId } } }),
      ),
  });
}

/** A project's file tree and files (task 1.6): one query per directory, one per open file. */
export type FsEntry = {
  name: string;
  type: "file" | "dir" | "symlink" | "other";
  size: number;
  mtime: string;
};
export type FsFile = {
  content: string;
  encoding: "utf8" | "base64";
  size: number;
  truncated: boolean;
  /** Which bytes these are; a save sends it back, and is refused when the file is others by then. */
  version?: string;
};
/** What is in a directory; `truncated` when there is more in it than can be shown (ADR-0216). */
export type FsListing = { entries: FsEntry[]; truncated?: boolean };
export type FsMatch = { path: string; line: number; column: number; text: string };

export function fsKey(workspaceId: string, projectId: string) {
  return ["workspace", workspaceId, "project", projectId, "fs"] as const;
}

export function fsListQuery(workspaceId: string, projectId: string, path: string) {
  return queryOptions({
    queryKey: [...fsKey(workspaceId, projectId), "list", path],
    queryFn: async (): Promise<FsListing> =>
      unwrap(
        await api.GET("/api/workspaces/{ws}/projects/{project}/fs/list", {
          params: { path: { ws: workspaceId, project: projectId }, query: { path } },
        }),
      ),
  });
}

export function fsReadQuery(workspaceId: string, projectId: string, path: string) {
  return queryOptions({
    queryKey: [...fsKey(workspaceId, projectId), "read", path],
    queryFn: async (): Promise<FsFile> =>
      unwrap(
        await api.GET("/api/workspaces/{ws}/projects/{project}/fs/read", {
          params: { path: { ws: workspaceId, project: projectId }, query: { path } },
        }),
      ),
    staleTime: 0,
  });
}

export function fsSearchQuery(workspaceId: string, projectId: string, q: string) {
  return queryOptions({
    queryKey: [...fsKey(workspaceId, projectId), "search", q],
    queryFn: async () =>
      unwrap(
        await api.GET("/api/workspaces/{ws}/projects/{project}/fs/search", {
          params: { path: { ws: workspaceId, project: projectId }, query: { q, limit: 200 } },
        }),
      ),
    enabled: q.trim().length > 0,
  });
}

export function sessionsQuery(workspaceId: string, projectId: string) {
  return queryOptions({
    queryKey: ["sessions", workspaceId, projectId],
    queryFn: async () =>
      unwrap(
        await api.GET("/api/workspaces/{ws}/projects/{project}/sessions", {
          params: { path: { ws: workspaceId, project: projectId } },
        }),
      ).sessions,
    enabled: workspaceId !== "" && projectId !== "",
  });
}

export function sessionQuery(sessionId: string) {
  return queryOptions({
    queryKey: ["session", sessionId],
    queryFn: async () =>
      unwrap(await api.GET("/api/sessions/{s}", { params: { path: { s: sessionId } } })),
    enabled: sessionId !== "",
  });
}

/** The diff of one turn (its checkpoint to the next) or of the whole session (task 1.13). */
export function sessionDiffQuery(sessionId: string, turn: number | null) {
  return queryOptions({
    queryKey: ["session", sessionId, "diff", turn ?? "all"],
    queryFn: async () =>
      unwrap(
        await api.GET("/api/sessions/{s}/diff", {
          params: { path: { s: sessionId }, query: turn === null ? {} : { turn } },
        }),
      ),
    enabled: sessionId !== "",
    staleTime: 0,
  });
}

export function checkpointsQuery(sessionId: string) {
  return queryOptions({
    queryKey: ["session", sessionId, "checkpoints"],
    queryFn: async () =>
      unwrap(await api.GET("/api/sessions/{s}/checkpoints", { params: { path: { s: sessionId } } }))
        .checkpoints,
    enabled: sessionId !== "",
  });
}

/** The providers a brain can run on, and a local Ollama when one is answering (task 1.15). */
export function providersQuery(workspaceId: string) {
  return queryOptions({
    queryKey: ["workspace", workspaceId, "providers"],
    queryFn: async () =>
      unwrap(
        await api.GET("/api/workspaces/{ws}/providers", { params: { path: { ws: workspaceId } } }),
      ),
    enabled: workspaceId !== "",
  });
}

export function credentialsQuery(workspaceId: string) {
  return queryOptions({
    queryKey: ["workspace", workspaceId, "credentials"],
    queryFn: async () =>
      unwrap(
        await api.GET("/api/workspaces/{ws}/credentials", {
          params: { path: { ws: workspaceId } },
        }),
      ).credentials,
    enabled: workspaceId !== "",
  });
}

export function modelProfilesQuery(workspaceId: string) {
  return queryOptions({
    queryKey: ["workspace", workspaceId, "model-profiles"],
    queryFn: async () =>
      unwrap(
        await api.GET("/api/workspaces/{ws}/model-profiles", {
          params: { path: { ws: workspaceId } },
        }),
      ).profiles,
    enabled: workspaceId !== "",
  });
}

/** What a credential can reach; the same call is the test button (task 1.15). */
export function catalogQuery(workspaceId: string, credentialId: string) {
  return queryOptions({
    queryKey: ["workspace", workspaceId, "models", credentialId],
    queryFn: async () =>
      unwrap(
        await api.GET("/api/workspaces/{ws}/models", {
          params: { path: { ws: workspaceId }, query: { credential: credentialId } },
        }),
      ).models,
    enabled: workspaceId !== "" && credentialId !== "",
    retry: false,
  });
}

/** The channels this member can see, with what is unread in each (task 2.1). */
/** The bots of a workspace (task 2.8). */
export type BotRow = components["schemas"]["Bot"];

export function botsQuery(workspaceId: string) {
  return queryOptions({
    queryKey: ["workspace", workspaceId, "bots"],
    queryFn: async () =>
      unwrap(await api.GET("/api/workspaces/{ws}/bots", { params: { path: { ws: workspaceId } } }))
        .bots,
    enabled: workspaceId !== "",
  });
}

/** The Nest roster, and which of them this workspace already has (spec §5.3; task 3.9). */
export function nestQuery(workspaceId: string) {
  return queryOptions({
    queryKey: ["workspace", workspaceId, "nest"],
    queryFn: async () =>
      unwrap(await api.GET("/api/workspaces/{ws}/nest", { params: { path: { ws: workspaceId } } }))
        .agents,
    enabled: workspaceId !== "",
  });
}

/**
 * The chat this person has with this bot (task 2.9). Opening it is what makes it, so the ask is a
 * POST — it finds the room the second time rather than starting another — and the answer says where
 * the room is and which brain it is running on.
 */
export function botDmQuery(workspaceId: string, botId: string) {
  return queryOptions({
    queryKey: ["workspace", workspaceId, "bots", botId, "dm"],
    queryFn: async () =>
      unwrap(
        await api.POST("/api/workspaces/{ws}/bots/{bot}/dm", {
          params: { path: { ws: workspaceId, bot: botId } },
        }),
      ),
    enabled: workspaceId !== "" && botId !== "",
  });
}

/** What one bot has done, and what it cost (task 2.6). */
export function botRunsQuery(workspaceId: string, botId: string) {
  return queryOptions({
    queryKey: ["workspace", workspaceId, "bots", botId, "runs"],
    queryFn: async () =>
      unwrap(
        await api.GET("/api/workspaces/{ws}/bots/{bot}/runs", {
          params: { path: { ws: workspaceId, bot: botId }, query: { limit: 10 } },
        }),
      ).runs,
    enabled: workspaceId !== "" && botId !== "",
  });
}

/**
 * What needs this person (spec §7.1 `/api/inbox?status`; task 2.10). The inbox is personal and
 * crosses workspaces, so the key has no workspace in it. A page at a time; the counts are of all.
 */
export function inboxQuery(options: { status?: InboxStatusFilter; kind?: InboxKindFilter } = {}) {
  const status = options.status ?? "open";
  return infiniteQueryOptions({
    queryKey: ["inbox", status, options.kind ?? "any"],
    queryFn: async ({ pageParam }) =>
      unwrap(
        await api.GET("/api/inbox", {
          params: {
            query: {
              status,
              ...(options.kind ? { kind: options.kind } : {}),
              ...(pageParam ? { before: pageParam } : {}),
              limit: INBOX_PAGE,
            },
          },
        }),
      ),
    initialPageParam: "",
    getNextPageParam: ({ items }) => (items.length === INBOX_PAGE ? items.at(-1)?.id : undefined),
  });
}

const INBOX_PAGE = 100;

/** What the api counted: how many wait at all, and how many are in what was asked for. */
export function inboxCounts(queue: { pages: { open: number; total: number }[] } | undefined): {
  open: number;
  total: number;
} {
  return queue?.pages[0] ?? { open: 0, total: 0 };
}

export type InboxStatusFilter = NonNullable<
  NonNullable<paths["/api/inbox"]["get"]["parameters"]["query"]>["status"]
>;
export type InboxKindFilter = NonNullable<
  NonNullable<paths["/api/inbox"]["get"]["parameters"]["query"]>["kind"]
>;
export type InboxItemRow = components["schemas"]["InboxItem"];

/** What may happen in this workspace (spec §5.7; task 2.11): the document and what it parsed to. */
export function policyQuery(workspaceId: string) {
  return queryOptions({
    queryKey: ["workspace", workspaceId, "policy"],
    queryFn: async () =>
      unwrap(
        await api.GET("/api/workspaces/{ws}/policy", { params: { path: { ws: workspaceId } } }),
      ),
    enabled: workspaceId !== "",
  });
}

/** Whether the person here may deploy this project, and where to (ADR-0227). */
export function mayDeployQuery(workspaceId: string, projectId: string) {
  const ask = async (target: "preview" | "production") =>
    unwrap(
      await api.POST("/api/workspaces/{ws}/policy/evaluate", {
        params: { path: { ws: workspaceId } },
        body: { request: { kind: "deploy", target }, project_id: projectId },
      }),
    ).allow;
  return queryOptions({
    queryKey: ["workspace", workspaceId, "policy", "deploy", projectId],
    queryFn: async () => ({ preview: await ask("preview"), production: await ask("production") }),
    enabled: workspaceId !== "" && projectId !== "",
  });
}

/** What a project's environment carries — keys only, never values (task 2.13). */
export function projectEnvQuery(workspaceId: string, projectId: string) {
  return queryOptions({
    queryKey: ["workspace", workspaceId, "project", projectId, "env"],
    queryFn: async () =>
      unwrap(
        await api.GET("/api/workspaces/{ws}/projects/{project}/env", {
          params: { path: { ws: workspaceId, project: projectId } },
        }),
      ).vars,
    enabled: workspaceId !== "" && projectId !== "",
  });
}

/** The tools a connection's MCP server has, asked of the provider: what a grant can be limited to. */
export function connectionToolsQuery(workspaceId: string, connectionId: string) {
  return queryOptions({
    queryKey: ["workspace", workspaceId, "connections", connectionId, "tools"],
    queryFn: async () =>
      unwrap(
        await api.GET("/api/workspaces/{ws}/connections/{id}/tools", {
          params: { path: { ws: workspaceId, id: connectionId } },
        }),
      ).tools,
    // One that has none, or cannot be reached, is not asked again and again behind a form.
    retry: false,
    staleTime: 60_000,
  });
}

/** The apps registered with providers for signing in here, never their secrets. */
export function oauthClientsQuery(workspaceId: string) {
  return queryOptions({
    queryKey: ["workspace", workspaceId, "oauth-clients"],
    queryFn: async () =>
      unwrap(
        await api.GET("/api/workspaces/{ws}/oauth-clients", {
          params: { path: { ws: workspaceId } },
        }),
      ).clients,
    enabled: workspaceId !== "",
  });
}

/** Who may use one connection, and for what (spec §3.5 grants; task 2.14). */
export function connectionGrantsQuery(workspaceId: string, connectionId: string) {
  return queryOptions({
    queryKey: ["workspace", workspaceId, "connections", connectionId, "grants"],
    queryFn: async () =>
      unwrap(
        await api.GET("/api/workspaces/{ws}/connections/{id}/grants", {
          params: { path: { ws: workspaceId, id: connectionId } },
        }),
      ).grants,
    enabled: workspaceId !== "" && connectionId !== "",
  });
}

export type BotTokenRow = components["schemas"]["BotTokenRow"];
export type BotScope = BotTokenRow["scopes"][number];

/** A bot's Bot API tokens (spec §7.3; task 2.19). Hints only: a token is shown once. */
export function botTokensQuery(workspaceId: string, botId: string) {
  return queryOptions({
    queryKey: ["workspace", workspaceId, "bots", botId, "tokens"],
    queryFn: async () =>
      unwrap(
        await api.GET("/api/workspaces/{ws}/bots/{bot}/tokens", {
          params: { path: { ws: workspaceId, bot: botId } },
        }),
      ).tokens,
    enabled: workspaceId !== "" && botId !== "",
  });
}

export function channelsQuery(workspaceId: string) {
  return queryOptions({
    queryKey: ["workspace", workspaceId, "channels"],
    queryFn: async () =>
      unwrap(
        await api.GET("/api/workspaces/{ws}/channels", { params: { path: { ws: workspaceId } } }),
      ).channels,
    enabled: workspaceId !== "",
  });
}

/** What this person saved for later in a workspace, newest save first, a page at a time (spec §4). */
export function bookmarksQuery(workspaceId: string) {
  return infiniteQueryOptions({
    queryKey: ["workspace", workspaceId, "bookmarks"],
    queryFn: async ({ pageParam }) =>
      unwrap(
        await api.GET("/api/workspaces/{ws}/bookmarks", {
          params: {
            path: { ws: workspaceId },
            query: { limit: LATER_PAGE, ...(pageParam ? { before: pageParam } : {}) },
          },
        }),
      ).messages,
    initialPageParam: "",
    getNextPageParam: (last) => (last.length === LATER_PAGE ? last.at(-1)?.id : undefined),
    enabled: workspaceId !== "",
  });
}
const LATER_PAGE = 30;

/** Who is in one channel (task 2.1). */
export function channelMembersQuery(workspaceId: string, channelId: string) {
  return queryOptions({
    queryKey: ["workspace", workspaceId, "channels", channelId, "members"],
    queryFn: async () =>
      unwrap(
        await api.GET("/api/workspaces/{ws}/channels/{channel}/members", {
          params: { path: { ws: workspaceId, channel: channelId } },
        }),
      ).members,
    enabled: workspaceId !== "" && channelId !== "",
  });
}

/** The services this instance can connect to, with the URLs a wizard needs (task 1.16). */
export function connectionProvidersQuery(workspaceId: string) {
  return queryOptions({
    queryKey: ["workspace", workspaceId, "connection-providers"],
    queryFn: async () =>
      unwrap(
        await api.GET("/api/workspaces/{ws}/connection-providers", {
          params: { path: { ws: workspaceId } },
        }),
      ).providers,
    enabled: workspaceId !== "",
  });
}

export function connectionsQuery(workspaceId: string) {
  return queryOptions({
    queryKey: ["workspace", workspaceId, "connections"],
    queryFn: async () =>
      unwrap(
        await api.GET("/api/workspaces/{ws}/connections", {
          params: { path: { ws: workspaceId } },
        }),
      ).connections,
    enabled: workspaceId !== "",
  });
}

/**
 * The starter stacks a project can be made from (task 4.8). They are files in the build rather
 * than rows, so this never goes stale within a version and is fetched once.
 */
/**
 * The Hub's index (task 4.12). It is the same for everybody on this instance and cannot change
 * while the server is up — it is built from what the build ships — so it is fetched once.
 */
export function hubQuery(filter: { kind?: string; q?: string } = {}) {
  return queryOptions({
    queryKey: ["hub", filter.kind ?? "", filter.q ?? ""],
    queryFn: async () =>
      unwrap(
        await api.GET("/api/hub", {
          params: {
            query: {
              ...(filter.kind
                ? { kind: filter.kind as "connector" | "bot" | "skill" | "template" }
                : {}),
              ...(filter.q ? { q: filter.q } : {}),
            },
          },
        }),
      ),
    staleTime: Number.POSITIVE_INFINITY,
  });
}

export function templatesQuery() {
  return queryOptions({
    queryKey: ["templates"],
    queryFn: async () => unwrap(await api.GET("/api/templates", {})).templates,
    staleTime: Number.POSITIVE_INFINITY,
  });
}

/** The ports a project is serving and the links shared from them (task 1.18). */
/**
 * Everything working right now (task 3.19). The socket is how this normally hears about a change;
 * the poller is the belt to its braces, because a list that is quietly wrong about what is running
 * is worse than one that is a few seconds late.
 */
export function agentsQuery(workspaceId: string) {
  return queryOptions({
    queryKey: ["workspace", workspaceId, "agents"],
    queryFn: async () =>
      unwrap(
        await api.GET("/api/workspaces/{ws}/agents", { params: { path: { ws: workspaceId } } }),
      ),
    enabled: workspaceId !== "",
    refetchInterval: 10_000,
  });
}

/** The connection's open pull requests for this project (task 3.20). */
export function pullRequestsQuery(workspaceId: string, projectId: string, connectionId: string) {
  return queryOptions({
    queryKey: ["pull-requests", workspaceId, projectId, connectionId],
    queryFn: async () =>
      unwrap(
        await api.GET("/api/workspaces/{ws}/projects/{project}/pull-requests", {
          params: {
            path: { ws: workspaceId, project: projectId },
            query: { connection_id: connectionId },
          },
        }),
      ),
    enabled: workspaceId !== "" && projectId !== "" && connectionId !== "",
  });
}

/** One of them, with its inline comments, its reviews and its checks. */
export function pullRequestQuery(
  workspaceId: string,
  projectId: string,
  connectionId: string,
  number: number,
) {
  return queryOptions({
    queryKey: ["pull-requests", workspaceId, projectId, connectionId, number],
    queryFn: async () =>
      unwrap(
        await api.GET("/api/workspaces/{ws}/projects/{project}/pull-requests/{number}", {
          params: {
            path: { ws: workspaceId, project: projectId, number },
            query: { connection_id: connectionId },
          },
        }),
      ),
    enabled: workspaceId !== "" && projectId !== "" && connectionId !== "" && number > 0,
  });
}

export function previewsQuery(workspaceId: string, projectId: string) {
  return queryOptions({
    queryKey: ["previews", workspaceId, projectId],
    queryFn: async () =>
      unwrap(
        await api.GET("/api/workspaces/{ws}/projects/{project}/previews", {
          params: { path: { ws: workspaceId, project: projectId } },
        }),
      ),
    enabled: workspaceId !== "" && projectId !== "",
    // A dev server comes up while somebody is looking at the tab; the poller is how they find out.
    refetchInterval: 4_000,
  });
}

/**
 * Whether this browser can reach the origin previews run on (ADR-0197). It is another port or
 * another host than Perch's, so Perch being here says nothing about it: a container started without
 * its second port published has a Preview tab and no previews. Any answer will do, and `no-cors`
 * lets one count without its being ours to read.
 *
 * It decides whether there is a frame to show, and a yes stands until somebody reloads the preview: a
 * frame that is showing has the page's state in it, which is not to be lost to one request that
 * failed while a laptop's network was coming back.
 */
export function previewReachQuery(origin: string) {
  return queryOptions({
    queryKey: ["preview-reach", origin],
    queryFn: async () => {
      try {
        await fetch(`${origin}/`, {
          mode: "no-cors",
          credentials: "omit",
          cache: "no-store",
          signal: AbortSignal.timeout(8_000),
        });
        return true;
      } catch {
        return false;
      }
    },
    enabled: origin !== "",
    staleTime: (query) => (query.state.data === false ? 0 : Number.POSITIVE_INFINITY),
    // Asked again while the answer is no: whoever publishes the port is looking at this tab.
    refetchInterval: (query) => (query.state.data === false ? 5_000 : false),
  });
}

/** What changed in a project's working tree (task 1.20). */
export function gitStatusQuery(workspaceId: string, projectId: string) {
  return queryOptions({
    queryKey: ["git", workspaceId, projectId, "status"],
    queryFn: async () =>
      unwrap(
        await api.GET("/api/workspaces/{ws}/projects/{project}/git/status", {
          params: { path: { ws: workspaceId, project: projectId } },
        }),
      ),
    enabled: workspaceId !== "" && projectId !== "",
  });
}

/** The project's branches, and which one it is on (task 1.20). */
export function gitBranchesQuery(workspaceId: string, projectId: string) {
  return queryOptions({
    queryKey: ["git", workspaceId, projectId, "branches"],
    queryFn: async () =>
      unwrap(
        await api.GET("/api/workspaces/{ws}/projects/{project}/git/branches", {
          params: { path: { ws: workspaceId, project: projectId } },
        }),
      ),
    enabled: workspaceId !== "" && projectId !== "",
  });
}
