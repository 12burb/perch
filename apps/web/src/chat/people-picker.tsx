import "@perch/ui/i18n/chat";
import { Field, Input, t } from "@perch/ui";
import { VirtualList } from "@perch/ui/virtual-list";
import { useId, useState } from "react";
import type { Member } from "../lib/queries.ts";

/**
 * Picks people of the workspace, by name or by handle: whom to write to, and whom to add to a channel
 * (spec §5.2). A workspace has no ceiling, so the list renders its window (ADR-0113).
 */
export function PeoplePicker(props: {
  people: readonly Member[];
  chosen: readonly string[];
  onChange: (chosen: string[]) => void;
  /** What the list is of. */
  label: string;
  /** What it says when there is nobody to pick at all. */
  empty: string;
}) {
  const id = useId();
  const [typed, setTyped] = useState("");
  const q = typed.trim().toLowerCase();
  const chosen = new Set(props.chosen);
  const found = props.people.filter(
    (one) => q === "" || one.name.toLowerCase().includes(q) || one.handle.includes(q),
  );
  if (props.people.length === 0) return <p className="text-sm text-fg-muted">{props.empty}</p>;
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <Field id={`${id}-find`} label={t("chat.findPeople")}>
        {(control) => (
          <Input
            {...control}
            type="search"
            value={typed}
            autoComplete="off"
            className="max-md:min-h-touch"
            onChange={(event) => setTyped(event.target.value)}
            // It is a way to the list and not an answer: Enter sends no form off half made.
            onKeyDown={(event) => {
              if (event.key === "Enter") event.preventDefault();
            }}
          />
        )}
      </Field>
      {found.length === 0 ? (
        <p role="status" className="text-sm text-fg-muted">
          {t("chat.nobodyFound", { q: typed.trim() })}
        </p>
      ) : (
        <VirtualList
          rows={found}
          label={props.label}
          keyOf={(one) => one.user_id}
          estimateSize={44}
          className="max-h-60 rounded border border-border"
        >
          {(one) => (
            <label className="flex min-h-touch cursor-pointer items-center gap-2 px-2 text-md hover:bg-raised">
              <input
                type="checkbox"
                className="size-4 shrink-0"
                checked={chosen.has(one.user_id)}
                onChange={(event) =>
                  props.onChange(
                    event.target.checked
                      ? [...props.chosen, one.user_id]
                      : props.chosen.filter((other) => other !== one.user_id),
                  )
                }
              />
              <span className="min-w-0 truncate">{one.name}</span>
              <span className="min-w-0 truncate text-sm text-fg-muted">@{one.handle}</span>
            </label>
          )}
        </VirtualList>
      )}
      <p aria-live="polite" className="text-sm text-fg-muted">
        {t("chat.chosen", { count: props.chosen.length })}
      </p>
    </div>
  );
}
