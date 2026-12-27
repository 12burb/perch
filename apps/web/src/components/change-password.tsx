import "@perch/ui/i18n/auth";
import { Button, Field, Input, t } from "@perch/ui";
import { type FormEvent, useState } from "react";
import { authClient } from "../lib/auth-client.ts";
import { refused } from "../lib/refused.ts";
import { NewPassword } from "./reset-password.tsx";

/** Changing your own password (ADR-0210): the api signs every other browser out with it. */
export function ChangePassword() {
  const [wrong, setWrong] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [changed, setChanged] = useState(false);
  const [busy, setBusy] = useState(false);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    setBusy(true);
    setChanged(false);
    let current = false;
    const problem = await refused(
      () =>
        authClient.changePassword({
          currentPassword: String(data.get("current") ?? ""),
          newPassword: String(data.get("password") ?? ""),
          revokeOtherSessions: true,
        }),
      (refusal) => {
        current = refusal.code === "INVALID_PASSWORD";
        if (current) return t("auth.changeWrong");
        if (refusal.code === "CREDENTIAL_ACCOUNT_NOT_FOUND") return t("auth.changeNone");
        return refusal.message ?? t("common.error");
      },
    );
    setBusy(false);
    setWrong(current ? problem : null);
    setError(current ? null : problem);
    if (problem) return;
    setChanged(true);
    form.reset();
  }

  return (
    <section aria-labelledby="password-heading" className="flex max-w-lg flex-col gap-3">
      <h2 id="password-heading" className="text-md font-semibold">
        {t("auth.changeTitle")}
      </h2>
      <p className="text-sm text-fg-muted">{t("auth.changeHint")}</p>
      <form onSubmit={onSubmit} className="flex flex-col gap-3">
        <Field id="current-password" label={t("auth.currentPassword")} error={wrong}>
          {(control) => (
            <Input
              {...control}
              name="current"
              type="password"
              required
              autoComplete="current-password"
            />
          )}
        </Field>
        <NewPassword error={error} />
        <Button type="submit" variant="primary" disabled={busy}>
          {t("auth.changeSave")}
        </Button>
        {changed ? (
          <p role="status" className="text-sm text-success">
            {t("auth.changed")}
          </p>
        ) : null}
      </form>
    </section>
  );
}
