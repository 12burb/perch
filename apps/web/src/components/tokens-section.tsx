import "@perch/ui/i18n/settings";
import { Button, Field, Input, t } from "@perch/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { api, RequestFailed, unwrap } from "../lib/api.ts";
import { useConfirm } from "./confirm.tsx";
import { Loaded } from "./loaded.tsx";

/**
 * Every scope an api token can carry (spec §7.1). The narrow ones are what an agent on the MCP
 * server is held to, one per tool (task 3.12), so this is where somebody gives one its doors.
 */
const SCOPES = [
  "read",
  "write",
  "admin",
  "chat:read",
  "chat:write",
  "sessions:open",
  "work:write",
  "tools:call",
] as const;
type Scope = (typeof SCOPES)[number];

export function Tokens() {
  const queryClient = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<string | null>(null);
  const tokens = useQuery({
    queryKey: ["tokens"],
    queryFn: async () => unwrap(await api.GET("/api/me/tokens")).tokens,
  });
  const create = useMutation({
    mutationFn: async (input: { name: string; scopes: Scope[] }) =>
      unwrap(await api.POST("/api/me/tokens", { body: input })),
    onSuccess: (data) => {
      setError(null);
      setCreated(data.token);
      void queryClient.invalidateQueries({ queryKey: ["tokens"] });
    },
    onError: (err) => setError(err instanceof RequestFailed ? err.message : t("common.error")),
  });
  const revoke = useMutation({
    mutationFn: async (id: string) => {
      const result = await api.DELETE("/api/me/tokens/{id}", { params: { path: { id } } });
      if (result.error) throw new RequestFailed(result.response.status, result.error);
    },
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ["tokens"] }),
  });
  const { ask, question } = useConfirm();

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const name = String(data.get("name") ?? "").trim();
    const scopes = SCOPES.filter((scope) => data.get(`scope-${scope}`) === "on");
    if (!name) return;
    if (scopes.length === 0) {
      setError(t("security.scopesNone"));
      return;
    }
    create.mutate({ name, scopes }, { onSuccess: () => form.reset() });
  }

  return (
    <section aria-labelledby="tokens-heading" className="flex max-w-lg flex-col gap-3">
      <h2 id="tokens-heading" className="text-md font-semibold">
        {t("security.tokens")}
      </h2>
      <Loaded query={tokens}>
        {(rows) =>
          rows.length === 0 ? (
            <p className="text-sm text-fg-muted">{t("security.tokensEmpty")}</p>
          ) : (
            <ul aria-label={t("security.tokens")} className="flex flex-col gap-2">
              {rows.map((token) => (
                <li
                  key={token.id}
                  className="flex items-center justify-between rounded border border-border px-3 py-2"
                >
                  <span>
                    {token.name}{" "}
                    <span className="text-sm text-fg-muted">{token.scopes.join(", ")}</span>
                  </span>
                  <Button
                    variant="danger"
                    size="sm"
                    aria-label={t("security.revokeToken", { name: token.name })}
                    onClick={() =>
                      ask({
                        title: t("security.revokeTokenTitle", { name: token.name }),
                        words: t("security.revokeTokenWords"),
                        action: t("common.delete"),
                        onConfirm: () => revoke.mutate(token.id),
                      })
                    }
                  >
                    {t("common.delete")}
                  </Button>
                </li>
              ))}
            </ul>
          )
        }
      </Loaded>
      {revoke.error ? (
        <p role="alert" className="text-sm text-danger">
          {revoke.error instanceof RequestFailed ? revoke.error.message : t("common.error")}
        </p>
      ) : null}
      {question}
      {created ? (
        <div className="rounded border border-warning p-3">
          <p className="text-sm">{t("security.tokenShownOnce")}</p>
          <output className="mt-2 block break-all font-mono text-sm" data-testid="created-token">
            {created}
          </output>
        </div>
      ) : null}
      <form onSubmit={onSubmit} className="flex flex-col gap-3">
        <Field id="token-name" label={t("security.tokenName")} error={error}>
          {(control) => (
            <Input {...control} name="name" required maxLength={80} autoComplete="off" />
          )}
        </Field>
        <fieldset className="flex flex-wrap gap-4">
          <legend className="mb-1 text-sm font-medium">{t("security.scopes")}</legend>
          {SCOPES.map((scope) => (
            <label key={scope} className="flex min-h-touch items-center gap-2 text-sm">
              <input type="checkbox" name={`scope-${scope}`} defaultChecked={scope === "read"} />
              {t(`security.scope.${scope}`)}
            </label>
          ))}
        </fieldset>
        <Button type="submit" variant="primary" disabled={create.isPending}>
          {t("security.createToken")}
        </Button>
      </form>
    </section>
  );
}
