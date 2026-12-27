import { Button, Field, Input, t } from "@perch/ui";
import { createFileRoute, Link, redirect } from "@tanstack/react-router";
import { type FormEvent, useState } from "react";
import { AuthLayout, Card } from "../components/card.tsx";
import { authClient } from "../lib/auth-client.ts";
import { endSession } from "../lib/end-session.ts";
import { startFresh } from "../lib/fresh-start.ts";
import { useInstance } from "../lib/instance.ts";
import { passkeyAuth } from "../lib/passkeys.ts";
import { instanceQuery } from "../lib/queries.ts";
import { signInSearch, ssoSearch } from "../lib/redirect.ts";
import { type Refusal, refused, signInRefusal, ssoFailure } from "../lib/refused.ts";

export const Route = createFileRoute("/sign-in")({
  validateSearch: (search) => ({ ...signInSearch(search), ...ssoSearch(search) }),
  beforeLoad: async ({ context }) => {
    const instance = await context.queryClient.ensureQueryData(instanceQuery);
    if (!instance.setup_complete) throw redirect({ to: "/setup" });
  },
  component: SignIn,
});

function SignIn() {
  const { redirect, error: ssoError, still } = Route.useSearch();
  const instance = useInstance();
  const [error, setError] = useState<string | null>(null);
  const [ssoFailed, setSsoFailed] = useState(ssoError ? ssoFailure(ssoError) : null);
  const [busy, setBusy] = useState(false);
  const destination = redirect ?? "/";

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    await attempt(
      () =>
        authClient.signIn.email({
          email: String(form.get("email") ?? ""),
          password: String(form.get("password") ?? ""),
        }),
      (refusal) => signInRefusal(refusal, instance.data?.public_url),
    );
  }

  /** One way of signing in, and in with it when Perch agrees. */
  async function attempt(ask: Parameters<typeof refused>[0], say: (error: Refusal) => string) {
    setBusy(true);
    const problem = await refused(ask, say);
    setBusy(false);
    setError(problem);
    // A full load: nothing a previous person left in this tab's memory is shown to this one.
    if (!problem) startFresh(destination);
  }

  const withPasskey = () =>
    attempt(
      () => passkeyAuth.signIn.passkey(),
      () => t("auth.passkeyFailed"),
    );

  async function withOidc() {
    // Generic OIDC providers ride the social sign-in route in better-auth 1.7 (ADR-0034), and it is
    // the client that leaves for the provider's page.
    const back = new URLSearchParams(redirect ? { redirect } : {});
    setSsoFailed(
      await refused(
        () =>
          authClient.signIn.social({
            provider: "oidc",
            callbackURL: destination,
            errorCallbackURL: redirect ? `/sign-in?${back}` : "/sign-in",
          }),
        () => ssoFailure(""),
      ),
    );
  }

  return (
    <AuthLayout>
      <Card title={t("auth.signInTitle")}>
        {still ? <StillSignedIn /> : null}
        <form onSubmit={onSubmit} className="flex flex-col gap-3">
          <Field id="email" label={t("auth.email")}>
            {(control) => (
              <Input
                {...control}
                name="email"
                type="email"
                required
                autoComplete="username webauthn"
              />
            )}
          </Field>
          <Field id="password" label={t("auth.password")} error={error}>
            {(control) => (
              <Input
                {...control}
                name="password"
                type="password"
                required
                autoComplete="current-password"
              />
            )}
          </Field>
          <Button type="submit" variant="primary" size="lg" disabled={busy}>
            {t("auth.signIn")}
          </Button>
        </form>
        <div className="mt-4 flex flex-col gap-2">
          <Button variant="secondary" size="lg" onClick={withPasskey} disabled={busy}>
            {t("auth.withPasskey")}
          </Button>
          {instance.data?.auth.oidc ? (
            <Button variant="secondary" size="lg" onClick={withOidc} disabled={busy}>
              {t("auth.withOidc")}
            </Button>
          ) : null}
          {ssoFailed ? (
            <p role="alert" className="text-sm text-danger">
              {ssoFailed}
            </p>
          ) : null}
        </div>
        <p className="mt-4 text-sm">
          <Link to="/forgot-password" className="underline">
            {t("auth.forgot")}
          </Link>
        </p>
        <p className="mt-2 text-sm text-fg-muted">
          {t("auth.noAccount")}{" "}
          <Link to="/sign-up" search={redirect ? { redirect } : {}} className="underline">
            {t("auth.signUp")}
          </Link>
        </p>
      </Card>
    </AuthLayout>
  );
}

/**
 * Somebody signed out and Perch did not say that it was done: whoever sits down here next could go on
 * as them, so that is the first thing this page says (ADR-0215).
 */
function StillSignedIn() {
  const [busy, setBusy] = useState(false);
  const again = async () => {
    setBusy(true);
    if (await endSession()) startFresh("/sign-in", "replace");
    else setBusy(false);
  };
  return (
    <div role="alert" className="mb-4 flex flex-col gap-2 rounded border border-danger p-3 text-md">
      <p>{t("auth.stillSignedIn")}</p>
      <Button size="touch" disabled={busy} onClick={again}>
        {t("auth.signOutAgain")}
      </Button>
    </div>
  );
}
