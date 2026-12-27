import { t } from "@perch/ui";

/**
 * Why a sign-in did not go through, in words for whoever is trying. Only a 401 is about the email and
 * the password; saying so for everything else sends people to reset a password that is right.
 */
export function signInFailure(status: number, publicUrl: string | undefined): string {
  if (status === 401) return t("auth.invalidCredentials");
  if (status === 429) return t("auth.tooManyTries");
  // The page was opened by a name this instance does not take sign-ins at.
  if (status === 403 && publicUrl) return t("auth.wrongAddress", { url: publicUrl });
  return t("auth.signInFailed");
}

/** What the road back from the single sign-on provider ends with when it did not go through. */
export type SsoSearch = { error?: string };

export function ssoSearch(search: Record<string, unknown>): SsoSearch {
  const { error } = search;
  return typeof error === "string" && error !== "" ? { error } : {};
}

/** The reason for a code better-auth puts in that address; one it does not know gets the general one. */
export function ssoFailure(code: string): string {
  switch (code) {
    case "account_not_linked":
      return t("auth.ssoNotLinked");
    case "email_does_not_match":
      return t("auth.ssoOtherEmail");
    case "account_already_linked_to_different_user":
      return t("auth.ssoTaken");
    default:
      return t("auth.ssoFailed");
  }
}
