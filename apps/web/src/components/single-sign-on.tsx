import "@perch/ui/i18n/settings";
import { Button, t } from "@perch/ui";
import { useMutation, useQuery } from "@tanstack/react-query";
import { authClient } from "../lib/auth-client.ts";
import { useInstance } from "../lib/instance.ts";
import { ssoFailure } from "../lib/sign-in-errors.ts";

/** Where the provider sends people back to, whether it went through or not. */
const HERE = "/settings/security";

/**
 * Connects this account to the instance's single sign-on. Signing in through the provider does not join
 * an account that has the address already unless the operator said so (ADR-0224): whoever is signed in
 * here is its owner, and this is where they say that the two are the same person.
 */
export function SingleSignOn(props: { error?: string }) {
  const offered = useInstance().data?.auth.oidc === true;
  const accounts = useQuery({
    queryKey: ["accounts"],
    enabled: offered,
    queryFn: async () => {
      const result = await authClient.listAccounts();
      if (result.error) throw new Error(result.error.message ?? t("common.error"));
      return result.data;
    },
  });
  const connect = useMutation({
    mutationFn: async () => {
      const result = await authClient.linkSocial({
        provider: "oidc",
        callbackURL: HERE,
        errorCallbackURL: HERE,
      });
      if (result.error) throw new Error(result.error.message ?? t("common.error"));
    },
  });
  if (!offered) return null;
  const connected = accounts.data?.some((one) => one.providerId === "oidc") ?? false;
  const failed = connect.isError
    ? ssoFailure("")
    : props.error && !connected
      ? ssoFailure(props.error)
      : null;
  return (
    <section aria-labelledby="sso-heading" className="flex max-w-lg flex-col gap-3">
      <h2 id="sso-heading" className="text-md font-semibold">
        {t("security.sso")}
      </h2>
      {failed ? (
        <p role="alert" className="text-sm text-danger">
          {failed}
        </p>
      ) : null}
      {accounts.isError ? <p className="text-sm text-danger">{t("common.error")}</p> : null}
      {accounts.isSuccess ? (
        <p className="text-sm text-fg-muted">
          {connected ? t("security.ssoConnected") : t("security.ssoHint")}
        </p>
      ) : null}
      {accounts.isSuccess && !connected ? (
        <Button
          variant="primary"
          className="self-start"
          disabled={connect.isPending}
          onClick={() => connect.mutate()}
        >
          {t("security.ssoConnect")}
        </Button>
      ) : null}
    </section>
  );
}
