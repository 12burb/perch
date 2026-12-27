import "@perch/ui/i18n/work";
import type { components } from "@perch/api-client";
import { Badge, Button, Field, Input, type MessageKey, t } from "@perch/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  type FormEvent,
  lazy,
  type ReactNode,
  Suspense,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { Loaded } from "../components/loaded.tsx";
import { api, RequestFailed, unwrap } from "../lib/api.ts";
import {
  cyclesQuery,
  itemNamed,
  modulesQuery,
  relationsQuery,
  type WorkItemFull,
  workItemQuery,
} from "../lib/queries.ts";
import { type Draft, draftSaved } from "./drafts.ts";
import { refreshWork } from "./live.ts";
import { assigneeName, usePeople } from "./people.ts";
import { Uncommitted } from "./uncommitted.tsx";

/**
 * One work item, in the panel (spec §4 "panel work item properties + activity"; task 3.26).
 *
 * Properties are the row's own columns — what it is called and what kind of thing it is, state,
 * priority, who it is for, labels, parent, cycle, module, estimate, due — and each one is a `PATCH` on
 * its own, because a panel that only saves when you press a button loses what you typed when a
 * session moves the item under you.
 *
 * The description is the exception: it is a document, it is large, and it is loaded on demand.
 */

const Description = lazy(async () => await import("./description.tsx"));
const Agents = lazy(async () => ({ default: (await import("./agents.tsx")).Agents }));

const KINDS = ["blocks", "blocked_by", "relates", "duplicates"] as const;
type Kind = (typeof KINDS)[number];
const TYPES = ["task", "bug", "feature", "epic"] as const;
const PRIORITIES = [1, 2, 3, 4, 0] as const;

type Patch = components["schemas"]["PatchWorkItem"];

function message(err: unknown): string {
  return err instanceof RequestFailed ? err.message : t("common.error");
}

const CONTROL = "min-h-touch rounded border border-border bg-surface px-2 py-1";

function Row(props: { id: string; label: string; children: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-2 text-sm">
      <label htmlFor={props.id} className="shrink-0">
        {props.label}
      </label>
      {props.children}
    </div>
  );
}

function Pick(props: {
  label: string;
  value: string;
  disabled?: boolean;
  onPick: (value: string) => void;
  children: ReactNode;
}) {
  const id = useId();
  return (
    <Row id={id} label={props.label}>
      <select
        id={id}
        className={`${CONTROL} min-w-0`}
        value={props.value}
        disabled={props.disabled}
        onChange={(event) => props.onPick(event.currentTarget.value)}
      >
        {props.children}
      </select>
    </Row>
  );
}

/**
 * A field that shows what the item has, so that a change by somebody else is seen, until something is
 * typed in it. What was typed is sent when the field is left, by the keyboard or with the panel, and
 * passing through it sends nothing.
 */
function Typed(props: {
  label: string;
  value: string;
  onCommit: (value: string) => Promise<unknown>;
  type?: "number" | "date";
  className?: string;
  maxLength?: number;
  placeholder?: string;
}) {
  const id = useId();
  const input = useRef<HTMLInputElement | null>(null);
  const [typed, setTyped] = useState<string | null>(null);
  const commit = async () => {
    // Half a number or half a date reads as nothing, and nothing would take away what is there.
    if (typed === null || input.current?.validity?.badInput) return;
    // Kept when it is refused: the reason is on the page, and this is what it is about.
    if (typed.trim() !== props.value) await props.onCommit(typed.trim());
    setTyped((now) => (now === typed ? null : now));
  };
  const leave = useRef(commit);
  leave.current = commit;
  useEffect(() => () => void leave.current().catch(() => {}), []);
  return (
    <Row id={id} label={props.label}>
      <input
        ref={(node) => {
          // Kept when the panel goes, which is when this is asked last.
          if (node) input.current = node;
        }}
        id={id}
        type={props.type ?? "text"}
        {...(props.type === "number" ? { min: 0, max: 1000, step: "any" } : {})}
        className={`${CONTROL} min-w-0 ${props.className ?? "flex-1"}`}
        maxLength={props.maxLength}
        placeholder={props.placeholder}
        autoComplete="off"
        value={typed ?? props.value}
        onChange={(event) => setTyped(event.currentTarget.value)}
        onBlur={() => void commit().catch(() => {})}
        onKeyDown={(event) => {
          if (event.key === "Enter") void commit().catch(() => {});
          if (event.key === "Escape" && typed !== null) {
            event.stopPropagation();
            setTyped(null);
          }
        }}
      />
    </Row>
  );
}

type ItemPanelProps = {
  item: WorkItemFull;
  workspaceId: string;
  states: readonly string[];
  onClose: () => void;
  onOpen: (item: { id: string }) => void;
};

/**
 * Keyed by the item: the description's editor and a field somebody is typing in hold what they were
 * given, so a panel reused for another item would show the last one's, and write it over this one's.
 */
export function ItemPanel(props: ItemPanelProps) {
  return <OneItem key={props.item.id} {...props} />;
}

function OneItem(props: ItemPanelProps) {
  const { item, workspaceId } = props;
  const queryClient = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  const related = useQuery(relationsQuery(item.id));
  // The item's own project, which is not always the one on the board.
  const plan = useQuery(cyclesQuery(workspaceId, item.project_id));
  const parts = useQuery(modulesQuery(workspaceId, item.project_id));
  const cycles = plan.data?.cycles ?? [];
  const modules = parts.data?.modules ?? [];
  const parent = useQuery(workItemQuery(item.parent_id ?? "")).data;
  const people = usePeople(workspaceId);
  const refresh = () => refreshWork(queryClient, workspaceId, item);
  const outcome = {
    onSuccess: () => {
      setError(null);
      refresh();
    },
    onError: (err: unknown) => setError(message(err)),
  };

  const patch = useMutation({
    mutationFn: async (body: Patch) =>
      unwrap(await api.PATCH("/api/work-items/{id}", { params: { path: { id: item.id } }, body })),
    onSuccess: (now) => {
      setError(null);
      queryClient.setQueryData(workItemQuery(item.id).queryKey, now);
      refresh();
    },
    onError: outcome.onError,
  });

  const describe = useMutation({
    mutationFn: async (draft: Draft) =>
      unwrap(
        await api.PATCH("/api/work-items/{id}", {
          params: { path: { id: item.id } },
          body: {
            description: draft.text,
            description_doc: draft.doc as NonNullable<Patch["description_doc"]>,
            description_version: draft.version,
          },
        }),
      ),
    onSuccess: (now, draft) => {
      setError(null);
      queryClient.setQueryData(workItemQuery(item.id).queryKey, now);
      draftSaved(item.id, draft, now.description_version);
      refresh();
    },
    onError: (err) => {
      // Somebody was there first: with theirs on the page, the description asks which one stays.
      if (err instanceof RequestFailed && err.details?.reason === "description_changed") refresh();
      else setError(message(err));
    },
  });

  const relate = useMutation({
    mutationFn: async (input: { typed: string; kind: Kind }) =>
      unwrap(
        await api.POST("/api/work-items/{id}/relations", {
          params: { path: { id: item.id } },
          body: { related_id: (await named(input.typed)).id, kind: input.kind },
        }),
      ),
    ...outcome,
  });

  const unrelate = useMutation({
    mutationFn: async (input: { related: string; kind: Kind }) =>
      unwrap(
        await api.DELETE("/api/work-items/{id}/relations/{kind}/{related}", {
          params: { path: { id: item.id, kind: input.kind, related: input.related } },
        }),
      ),
    ...outcome,
  });

  /** People say `KEY-123`, not a uuid. */
  async function named(identifier: string) {
    const found = await itemNamed(workspaceId, item.project_id, identifier);
    if (found) return found;
    const unknown = t("work.relation.unknown", { identifier });
    throw new RequestFailed(404, { error: { code: "not_found", message: unknown } });
  }

  async function putUnder(typed: string) {
    try {
      const parent_id = typed ? (await named(typed)).id : null;
      await patch.mutateAsync({ parent_id });
    } catch (err) {
      setError(message(err));
      throw err;
    }
  }

  function onRelate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const typed = String(data.get("related") ?? "").trim();
    const kind = String(data.get("kind") ?? "relates") as Kind;
    if (typed) relate.mutate({ typed, kind }, { onSuccess: () => form.reset() });
  }

  const pending = item.intake_status === "pending";
  const assignee = item.assignee_id ? `${item.assignee_type}:${item.assignee_id}` : "";
  return (
    <section
      aria-label={t("work.item")}
      data-testid="work-item-panel"
      className="flex min-h-0 flex-col gap-4 overflow-y-auto p-4"
    >
      <header className="flex flex-wrap items-center gap-2">
        <span className="font-mono text-sm text-fg-muted">{item.identifier}</span>
        <Badge>{t(`work.type.${item.type}`)}</Badge>
        <h2 className="min-w-0 flex-1 truncate text-md font-semibold">{item.title}</h2>
        <Button size="sm" variant="ghost" onClick={props.onClose}>
          {t("work.close")}
        </Button>
      </header>

      <Uncommitted item={item} />
      {pending ? <p className="text-sm text-fg-muted">{t("work.intake.pending")}</p> : null}

      {error ? (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      ) : null}

      <section aria-label={t("work.properties")} className="flex flex-col gap-2">
        <h3 className="text-sm font-medium">{t("work.properties")}</h3>
        <Typed
          label={t("work.column.title")}
          value={item.title}
          maxLength={300}
          onCommit={(title) => patch.mutateAsync({ title })}
        />
        <Pick
          label={t("work.type")}
          value={item.type}
          onPick={(type) => patch.mutate({ type: type as WorkItemFull["type"] })}
        >
          {TYPES.map((type) => (
            <option key={type} value={type}>
              {t(`work.type.${type}`)}
            </option>
          ))}
        </Pick>
        <Pick
          label={t("work.column.state")}
          value={item.state}
          disabled={pending}
          onPick={(state) => patch.mutate({ state: state as WorkItemFull["state"] })}
        >
          {props.states.map((state) => (
            <option key={state} value={state}>
              {t(`work.state.${state}` as MessageKey)}
            </option>
          ))}
        </Pick>
        <Pick
          label={t("work.column.priority")}
          value={String(item.priority)}
          onPick={(priority) => patch.mutate({ priority: Number(priority) })}
        >
          {PRIORITIES.map((priority) => (
            <option key={priority} value={priority}>
              {t(`work.priority.${priority}`)}
            </option>
          ))}
        </Pick>
        <Pick
          label={t("work.assignee")}
          value={assignee}
          onPick={(who) => {
            const [type, id] = who.split(":");
            patch.mutate({ assignee: id ? { type: type as "user" | "bot", id } : null });
          }}
        >
          <option value="">{t("work.assignee.none")}</option>
          {assignee && !assigneeName(people, item) ? (
            // Nobody is known yet, or whoever it was has left.
            <option value={assignee}>{people.length === 0 ? "…" : t("work.assignee.gone")}</option>
          ) : null}
          {(["user", "bot"] as const).map((type) => (
            <optgroup key={type} label={t(`work.assignee.${type}`)}>
              {people
                .filter((one) => one.type === type)
                .map((one) => (
                  <option key={one.id} value={`${type}:${one.id}`}>
                    {one.name}
                  </option>
                ))}
            </optgroup>
          ))}
        </Pick>
        <Typed
          label={t("work.labels")}
          value={item.labels.join(", ")}
          placeholder={t("work.labels.hint")}
          onCommit={(typed) => {
            const labels = typed.split(",").map((one) => one.trim());
            return patch.mutateAsync({ labels: [...new Set(labels.filter(Boolean))] });
          }}
        />
        <Typed
          label={t("work.parent")}
          value={item.parent_id ? (parent?.identifier ?? "…") : ""}
          placeholder={t("work.parent.hint")}
          onCommit={putUnder}
        />
        {parent && item.parent_id ? (
          <button
            type="button"
            className="self-end font-mono text-sm text-fg-muted underline"
            onClick={() => props.onOpen(parent)}
          >
            {t("work.select", { identifier: parent.identifier })}
          </button>
        ) : null}
        <Pick
          label={t("work.cycle")}
          value={item.cycle_id ?? ""}
          onPick={(cycle) => patch.mutate({ cycle_id: cycle || null })}
        >
          <option value="">{t("work.cycle.none")}</option>
          {item.cycle_id && !plan.data ? <option value={item.cycle_id}>…</option> : null}
          {cycles.map((cycle) => (
            <option key={cycle.id} value={cycle.id}>
              {cycle.name}
            </option>
          ))}
        </Pick>
        <Pick
          label={t("work.module")}
          value={item.module_id ?? ""}
          onPick={(module) => patch.mutate({ module_id: module || null })}
        >
          <option value="">{t("work.module.none")}</option>
          {item.module_id && !parts.data ? <option value={item.module_id}>…</option> : null}
          {modules.map((one) => (
            <option key={one.id} value={one.id}>
              {one.name}
            </option>
          ))}
        </Pick>
        <Typed
          label={t("work.estimate")}
          type="number"
          className="w-24"
          value={String(item.estimate ?? "")}
          onCommit={(typed) => patch.mutateAsync({ estimate: typed ? Number(typed) : null })}
        />
        <Typed
          label={t("work.due")}
          type="date"
          className=""
          value={item.due_at?.slice(0, 10) ?? ""}
          onCommit={(day) => patch.mutateAsync({ due_at: day ? `${day}T12:00:00Z` : null })}
        />
      </section>
      {plan.isError ? <Loaded query={plan}>{() => null}</Loaded> : null}
      {parts.isError ? <Loaded query={parts}>{() => null}</Loaded> : null}

      <Suspense
        fallback={
          <p role="status" className="text-sm text-fg-subtle">
            {t("work.description.loading")}
          </p>
        }
      >
        <Description
          item={item}
          saving={describe.isPending}
          onSave={(draft) => describe.mutate(draft)}
        />
      </Suspense>

      {pending || item.state === "cancelled" ? null : (
        <Suspense fallback={null}>
          <Agents workspaceId={workspaceId} item={item} />
        </Suspense>
      )}

      <section aria-label={t("work.subItems")} className="flex flex-col gap-2">
        <h3 className="text-sm font-medium">{t("work.subItems")}</h3>
        {(related.data?.children ?? []).length === 0 ? (
          <Loaded query={related}>
            {() => <p className="text-sm text-fg-subtle">{t("work.nothing")}</p>}
          </Loaded>
        ) : (
          <ul className="flex flex-col gap-1">
            {(related.data?.children ?? []).map((child) => (
              <li key={child.id} className="flex items-center gap-2 text-sm">
                <button
                  type="button"
                  className="font-mono text-fg-muted underline"
                  onClick={() => props.onOpen(child)}
                  aria-label={t("work.select", { identifier: child.identifier })}
                >
                  {child.identifier}
                </button>
                <span className="min-w-0 flex-1 truncate">{child.title}</span>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section aria-label={t("work.relations")} className="flex flex-col gap-2">
        <h3 className="text-sm font-medium">{t("work.relations")}</h3>
        <Loaded query={related}>{() => null}</Loaded>
        <ul className="flex flex-col gap-1">
          {(related.data?.relations ?? []).map((one) => (
            <li key={`${one.kind}:${one.related_id}`} className="flex items-center gap-2 text-sm">
              <Badge>{t(`work.relation.${one.kind}`)}</Badge>
              {one.item ? (
                <button
                  type="button"
                  className="font-mono text-fg-muted underline"
                  onClick={() => one.item && props.onOpen(one.item)}
                  aria-label={t("work.select", { identifier: one.item.identifier })}
                >
                  {one.item.identifier}
                </button>
              ) : null}
              <span className="min-w-0 flex-1 truncate">{one.item?.title ?? one.related_id}</span>
              <Button
                size="sm"
                variant="ghost"
                disabled={unrelate.isPending}
                aria-label={t("work.relation.remove", {
                  kind: t(`work.relation.${one.kind}`),
                  identifier: one.item?.identifier ?? one.related_id,
                })}
                onClick={() => unrelate.mutate({ related: one.related_id, kind: one.kind as Kind })}
              >
                ×
              </Button>
            </li>
          ))}
        </ul>
        <form onSubmit={onRelate} className="flex flex-wrap items-end gap-2">
          <label className="flex items-center gap-2 text-sm">
            <span className="sr-only">{t("work.relations")}</span>
            <select
              name="kind"
              className="min-h-touch rounded border border-border bg-surface px-2 py-1"
              defaultValue="relates"
            >
              {KINDS.map((kind) => (
                <option key={kind} value={kind}>
                  {t(`work.relation.${kind}`)}
                </option>
              ))}
            </select>
          </label>
          <Field id="work-relate" label={t("work.relation.add")}>
            {(control) => <Input {...control} name="related" autoComplete="off" />}
          </Field>
          <Button type="submit" size="sm" disabled={relate.isPending}>
            {t("work.relation.save")}
          </Button>
        </form>
      </section>
    </section>
  );
}
