import { t } from "@perch/ui";
import type { ReactNode } from "react";
import { RequestFailed } from "../lib/api.ts";
import { NotLoaded } from "./not-loaded.tsx";

/** What this needs to know of a query, a list in pages included. */
type Asked<T> = { data: T | undefined; error: Error | null; refetch: () => unknown };

/**
 * What a screen shows of something it asked the api for: that it is being read, that it could not be
 * and why, with Try again, or what came back. Only the last one can say that there is nothing, so
 * "none yet" is drawn from the children. What is there stays up through a later failure.
 */
export function Loaded<T>(props: {
  query: Asked<T>;
  className?: string;
  children: (data: T) => ReactNode;
}) {
  const { data, error, refetch } = props.query;
  if (data !== undefined) return props.children(data);
  if (error) {
    return (
      <NotLoaded
        // A request nobody answered has no words of its own that a person could use.
        what={error instanceof RequestFailed ? error.message : t("shell.notRead")}
        onRetry={() => void refetch()}
        className={props.className ?? ""}
      />
    );
  }
  return <p className={`text-sm text-fg-muted ${props.className ?? ""}`}>{t("common.loading")}</p>;
}
