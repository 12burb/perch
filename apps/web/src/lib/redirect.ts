/** Any address: only whether a value stays on it is asked, never what it is. */
const HERE = "http://perch.invalid";

/**
 * Where somebody goes after signing in, or nothing when it is not a path of this app. The value
 * comes from the address bar, so it is read as a browser reads it: a browser drops tabs and line
 * breaks, takes a backslash for a slash, and takes two slashes for another site. What comes back is
 * the value itself, not a parsed path: that can begin with the two slashes the value did not have.
 */
export function safeRedirect(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.startsWith("/") || value.includes("\\")) return undefined;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: the control characters are the point.
  if (/[\u0000-\u001f\u007f]/.test(value) || !URL.canParse(value, HERE)) return undefined;
  const url = new URL(value, HERE);
  return url.origin === HERE && !url.pathname.startsWith("//") ? value : undefined;
}

export type RedirectSearch = { redirect?: string };

export function redirectSearch(search: Record<string, unknown>): RedirectSearch {
  const redirect = safeRedirect(search.redirect);
  return redirect ? { redirect } : {};
}

/** The sign-in page's own address: `still` when signing out was not answered, and is not done. */
export function signInSearch(
  search: Record<string, unknown>,
): RedirectSearch & { still?: "in" | undefined } {
  return { ...redirectSearch(search), ...(search.still === "in" ? { still: "in" } : {}) };
}

/** Where somebody signed out goes first: back to the whole address, `?session=` and all, after. */
export function signInFirst(location: { pathname: string; searchStr: string }) {
  return {
    to: "/sign-in" as const,
    search: { redirect: `${location.pathname}${location.searchStr}` },
  };
}

/** What the road back from the single sign-on provider ends with when it did not go through. */
export type SsoSearch = { error?: string };

export function ssoSearch(search: Record<string, unknown>): SsoSearch {
  const { error } = search;
  return typeof error === "string" && error !== "" ? { error } : {};
}
