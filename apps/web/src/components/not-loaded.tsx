import { Button, t } from "@perch/ui";

/**
 * Something that could not be read, where it would have been: that is not the same as there being
 * nothing (ADR-0215), and asking again is one press.
 */
export function NotLoaded(props: { what: string; onRetry: () => void; className?: string }) {
  return (
    <div
      role="alert"
      className={`flex flex-wrap items-center gap-2 text-sm text-fg-muted ${props.className ?? "p-4"}`}
    >
      <span>{props.what}</span>
      <Button size="compact" onClick={props.onRetry}>
        {t("common.retry")}
      </Button>
    </div>
  );
}
