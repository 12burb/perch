import "@perch/ui/i18n/auth";
import { t } from "@perch/ui";

export type Refusal = { status?: number; code?: string; message?: string };

/**
 * A sign-in that was refused: only a 401 is about the password. A 403 is about the name the page was
 * opened by, at which this instance takes no sign-ins.
 */
export function signInRefusal(error: Refusal, publicUrl?: string): string {
  if (error.status === 401) return t("auth.invalidCredentials");
  if (error.status === 403 && publicUrl) return t("auth.wrongAddress", { url: publicUrl });
  return error.message ?? t("common.error");
}

/**
 * Why single sign-on did not go through, for the code better-auth puts in the address it comes back
 * to; one it does not know gets the general reason, and none is shown as it is.
 */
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

/**
 * Asks better-auth something for a form: null when it was done, else the words to show. Only an
 * answer to what was asked is `say`'s to put in words. Too many requests, a proxy's error while the
 * api restarts and no network are none of the person's doing, and say nothing about a password.
 */
export async function refused(
  ask: () => Promise<{ error?: Refusal | null } | undefined>,
  say: (error: Refusal) => string,
): Promise<string | null> {
  let error: Refusal | null | undefined;
  try {
    error = (await ask())?.error;
  } catch {
    return t("auth.noAnswer");
  }
  if (!error) return null;
  if (error.status === 429) return t("auth.tooMany");
  if (!error.status || error.status >= 500) return t("auth.noAnswer");
  return say(error);
}
