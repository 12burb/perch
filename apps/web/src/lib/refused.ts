import "@perch/ui/i18n/auth";
import { t } from "@perch/ui";

export type Refusal = { status?: number; code?: string; message?: string };

/** A sign-in that was refused: only a 401 is about the password, a wrong address of Perch is not. */
export function signInRefusal(error: Refusal): string {
  return error.status === 401 ? t("auth.invalidCredentials") : (error.message ?? t("common.error"));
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
