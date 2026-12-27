import { Button, t } from "@perch/ui";

/**
 * What a sidebar section says while it has nothing to list: that it is being read, that it could not
 * be, or that there is nothing. A list that is there stays up through a later failure.
 */
export function SectionNote(props: {
  query: { isPending: boolean; isError: boolean; refetch: () => unknown };
  count: number;
  empty: string;
}) {
  if (props.count > 0) return null;
  if (props.query.isError) {
    return (
      <li
        role="alert"
        className="flex flex-wrap items-center gap-2 px-2 py-1 text-sm text-fg-muted"
      >
        {t("shell.notRead")}
        <Button size="compact" onClick={() => void props.query.refetch()}>
          {t("common.retry")}
        </Button>
      </li>
    );
  }
  return (
    <li className="px-2 py-1 text-sm text-fg-subtle">
      {props.query.isPending ? t("common.loading") : props.empty}
    </li>
  );
}
