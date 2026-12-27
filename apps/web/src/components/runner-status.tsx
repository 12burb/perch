import "@perch/ui/i18n/settings";
import "@perch/ui/i18n/code";
import { Badge, t } from "@perch/ui";
import type { RunnerRow } from "../lib/queries.ts";

/**
 * What the Environments page says of a runner beside its name (ADR-0205). The page's strings are the
 * settings fragment's, and come with this: a route that imports them itself has them in the first paint.
 */

/** A hosted runner that is not there is stopped, or on its way, and not a machine that is off. */
export function RunnerStatus({ runner }: { runner: RunnerRow }) {
  const [tone, label] = statusOf(runner);
  return (
    <Badge tone={tone} data-testid="runner-status">
      {label}
    </Badge>
  );
}

function statusOf(runner: RunnerRow): ["success" | "neutral" | "warning" | "danger", string] {
  if (runner.connected) return ["success", t("environments.status.online")];
  if (runner.status === "starting") return ["warning", t("runner.status.starting")];
  if (runner.status === "pulling") return ["warning", t("runner.status.pulling")];
  if (runner.status === "failed") return ["danger", t("runner.status.failed")];
  if (runner.kind === "hosted") return ["neutral", t("runner.status.resting")];
  return ["neutral", t("environments.status.offline")];
}

/** The day a machine that is away can no longer connect, while something can still be done about it. */
export function TokenNotice({ runner }: { runner: RunnerRow }) {
  if (runner.connected || !runner.token_expires_at) return null;
  const ends = new Date(runner.token_expires_at);
  const ended = ends.getTime() <= Date.now();
  return (
    <p
      className={`mt-1 text-xs ${ended ? "text-danger" : "text-fg-muted"}`}
      data-testid="runner-token"
    >
      {ended ? t("runner.tokenEnded") : t("runner.tokenEnds", { date: ends.toLocaleDateString() })}
    </p>
  );
}

/** How long the token that has just been shown is good for. */
export function TokenHint() {
  return <>{t("runner.tokenHint")}</>;
}
