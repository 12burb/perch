/** Only same-origin absolute paths may be used as post-auth redirects. */
export function safeRedirect(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  if (!value.startsWith("/") || value.startsWith("//") || value.includes("\\")) return undefined;
  return value;
}

export type RedirectSearch = { redirect?: string };

export function redirectSearch(search: Record<string, unknown>): RedirectSearch {
  const redirect = safeRedirect(search.redirect);
  return redirect ? { redirect } : {};
}

/** Where somebody signed out goes first: back to the whole address, `?session=` and all, after. */
export function signInFirst(location: { pathname: string; searchStr: string }) {
  return {
    to: "/sign-in" as const,
    search: { redirect: `${location.pathname}${location.searchStr}` },
  };
}
