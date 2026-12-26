import "@perch/ui/i18n/work";
import { t } from "@perch/ui";
import type { WorkItemRow } from "../lib/queries.ts";

/**
 * Work an agent left that is only in its worktree, on the card and in the panel (ADR-0202): why it
 * is not on the branch, and where somebody finds it. Nothing when there is none, which is the rule.
 */
export function Uncommitted(props: { item: Pick<WorkItemRow, "uncommitted"> }) {
  const left = props.item.uncommitted;
  if (!left) return null;
  return (
    <p data-testid="work-uncommitted" className="break-words text-sm text-danger">
      {t(`work.uncommitted.${left.reason}`, { detail: left.detail, path: left.path })}
    </p>
  );
}
