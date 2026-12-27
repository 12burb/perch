/**
 * How a provider's callback went (spec §7.1 `/connect/callback/{provider}`; task 2.14). The api
 * finishes the exchange and redirects to `/connections` with one of these in the query, and with the
 * workspace it was started in: this browser may have opened another one since, in any of its tabs.
 */
export type ConnectOutcome = { connected?: string; error?: string; workspace?: string };

/** Search params, narrowed: one short word either way, never markup and never a stack. */
export function connectOutcome(search: Record<string, unknown>): ConnectOutcome {
  const one = (key: keyof ConnectOutcome): ConnectOutcome => {
    const value = search[key];
    return typeof value === "string" && value ? { [key]: value.slice(0, 300) } : {};
  };
  return { ...one("connected"), ...one("error"), ...one("workspace") };
}

/** Whose settings to say it in: the workspace it is about, else the last one opened here. */
export function returnedTo<T extends { id: string; slug: string }>(
  workspaces: readonly T[],
  id: string | undefined,
  remembered: string | null,
): T | undefined {
  return (
    workspaces.find((ws) => ws.id === id) ??
    workspaces.find((ws) => ws.slug === remembered) ??
    workspaces[0]
  );
}
