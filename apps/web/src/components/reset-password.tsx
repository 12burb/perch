import "@perch/ui/i18n/auth";
import { Button, Field, Input, t } from "@perch/ui";
import { Link } from "@tanstack/react-router";
import { type FormEvent, useState } from "react";
import { authClient } from "../lib/auth-client.ts";
import { refused } from "../lib/refused.ts";
import { AuthLayout, Card } from "./card.tsx";

/** Asking for a new password by mail (ADR-0210), and what to do on a Perch that sends none. */
export function ForgotPassword(props: { mail: boolean }) {
  const [sent, setSent] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const email = String(new FormData(event.currentTarget).get("email") ?? "").trim();
    setBusy(true);
    const problem = await refused(
      () => authClient.requestPasswordReset({ email, redirectTo: "/reset-password" }),
      (refusal) => refusal.message ?? t("common.error"),
    );
    setBusy(false);
    setError(problem);
    if (!problem) setSent(email);
  }

  return (
    <AuthLayout>
      <Card title={t("auth.forgotTitle")}>
        {!props.mail ? (
          <div className="flex flex-col gap-2 text-sm">
            <p>{t("auth.forgotNoMail")}</p>
            <p className="text-fg-muted">{t("auth.forgotOtherWays")}</p>
          </div>
        ) : sent ? (
          // Whether there is such an account is not said: this page is anybody's to open.
          <p role="status" className="break-words text-sm">
            {t("auth.forgotSent", { email: sent })}
          </p>
        ) : (
          <form onSubmit={onSubmit} className="flex flex-col gap-3">
            <Field id="email" label={t("auth.email")} hint={t("auth.forgotHint")} error={error}>
              {(control) => (
                <Input {...control} name="email" type="email" required autoComplete="username" />
              )}
            </Field>
            <Button type="submit" variant="primary" size="lg" disabled={busy}>
              {t("auth.forgotSend")}
            </Button>
          </form>
        )}
        <p className="mt-4 text-sm">
          <Link to="/sign-in" className="underline">
            {t("auth.backToSignIn")}
          </Link>
        </p>
      </Card>
    </AuthLayout>
  );
}

/** Setting the new password, with the token the mailed link brought along. */
export function ResetPassword(props: { token: string | undefined }) {
  const [spent, setSpent] = useState(!props.token);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const newPassword = String(new FormData(event.currentTarget).get("password") ?? "");
    setBusy(true);
    const problem = await refused(
      () => authClient.resetPassword({ newPassword, token: props.token ?? "" }),
      (refusal) => {
        if (refusal.code === "INVALID_TOKEN") setSpent(true);
        return refusal.message ?? t("common.error");
      },
    );
    setBusy(false);
    setError(problem);
    setDone(problem === null);
  }

  return (
    <AuthLayout>
      <Card title={t("auth.resetTitle")}>
        {done ? (
          <div className="flex flex-col gap-3 text-sm">
            <p role="status">{t("auth.resetDone")}</p>
            <Link to="/sign-in" className="underline">
              {t("auth.signIn")}
            </Link>
          </div>
        ) : spent ? (
          <div className="flex flex-col gap-3 text-sm">
            <p role="alert">{t("auth.resetSpent")}</p>
            <Link to="/forgot-password" className="underline">
              {t("auth.resetAgain")}
            </Link>
          </div>
        ) : (
          <form onSubmit={onSubmit} className="flex flex-col gap-3">
            <p className="text-sm text-fg-muted">{t("auth.resetHint")}</p>
            <NewPassword error={error} />
            <Button type="submit" variant="primary" size="lg" disabled={busy}>
              {t("auth.resetSave")}
            </Button>
          </form>
        )}
      </Card>
    </AuthLayout>
  );
}

export function NewPassword(props: { error: string | null }) {
  return (
    <Field
      id="new-password"
      label={t("auth.newPassword")}
      hint={t("auth.passwordHint")}
      error={props.error}
    >
      {(control) => (
        <Input
          {...control}
          name="password"
          type="password"
          required
          minLength={10}
          maxLength={128}
          autoComplete="new-password"
        />
      )}
    </Field>
  );
}
