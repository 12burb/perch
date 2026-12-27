import { Button, t } from "@perch/ui";
import { useRouter } from "@tanstack/react-router";

/**
 * In place of a page that could not be loaded: Perch did not answer, which says nothing about who is
 * signed in. It is in the first download, since there may be nobody to ask for a second one.
 */
export function RouteError(props: { onRetry?: () => void }) {
  const router = useRouter();
  return (
    <div
      role="alert"
      className="flex min-h-full flex-col items-center justify-center gap-2 px-6 py-12 text-center"
    >
      <h1 className="text-md font-semibold">{t("app.noAnswer")}</h1>
      <p className="max-w-sm text-sm text-fg-muted">{t("app.noAnswerHint")}</p>
      <Button
        variant="primary"
        onClick={props.onRetry ?? (() => void router.invalidate())}
        className="mt-2"
      >
        {t("common.retry")}
      </Button>
    </div>
  );
}
