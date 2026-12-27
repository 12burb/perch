import "@perch/ui/i18n/settings";
import { Button, Field, Input, t } from "@perch/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { passkeyAuth, passkeyHome } from "../lib/passkeys.ts";
import { useConfirm } from "./confirm.tsx";
import { Loaded } from "./loaded.tsx";

export function Passkeys() {
  const queryClient = useQueryClient();
  const elsewhere = passkeyHome(window.location);
  const [error, setError] = useState<string | null>(null);
  const passkeys = useQuery({
    queryKey: ["passkeys"],
    queryFn: async () => {
      const result = await passkeyAuth.passkey.listUserPasskeys();
      if (result.error) throw new Error(result.error.message ?? t("common.error"));
      return result.data ?? [];
    },
  });
  const add = useMutation({
    mutationFn: async (name: string) => {
      const result = await passkeyAuth.passkey.addPasskey({ name });
      if (result?.error) throw new Error(result.error.message ?? t("common.error"));
    },
    onSuccess: () => {
      setError(null);
      void queryClient.invalidateQueries({ queryKey: ["passkeys"] });
    },
    onError: (err) => setError(err.message),
  });
  const remove = useMutation({
    mutationFn: async (id: string) => {
      const result = await passkeyAuth.passkey.deletePasskey({ id });
      if (result.error) throw new Error(result.error.message ?? t("common.error"));
    },
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ["passkeys"] }),
  });
  const { ask, question } = useConfirm();

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const name =
      String(new FormData(form).get("name") ?? "").trim() || t("security.defaultPasskeyName");
    add.mutate(name, { onSuccess: () => form.reset() });
  }

  return (
    <section aria-labelledby="passkeys-heading" className="flex max-w-lg flex-col gap-3">
      <h2 id="passkeys-heading" className="text-md font-semibold">
        {t("security.passkeys")}
      </h2>
      <Loaded query={passkeys}>
        {(rows) =>
          rows.length === 0 ? (
            <p className="text-sm text-fg-muted">{t("security.passkeysEmpty")}</p>
          ) : (
            <ul aria-label={t("security.passkeys")} className="flex flex-col gap-2">
              {rows.map((pk) => (
                <li
                  key={pk.id}
                  className="flex items-center justify-between rounded border border-border px-3 py-2"
                >
                  <span>{pk.name ?? pk.id}</span>
                  <Button
                    variant="danger"
                    size="sm"
                    aria-label={t("security.removePasskey", { name: pk.name ?? pk.id })}
                    onClick={() =>
                      ask({
                        title: t("security.removePasskeyTitle", { name: pk.name ?? pk.id }),
                        words: t("security.removePasskeyWords"),
                        action: t("common.delete"),
                        onConfirm: () => remove.mutate(pk.id),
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
      {remove.error ? (
        <p role="alert" className="text-sm text-danger">
          {remove.error.message}
        </p>
      ) : null}
      {question}
      {elsewhere ? (
        <p className="text-sm text-fg-muted">
          {t("security.passkeysElsewhere", { url: elsewhere })}
        </p>
      ) : (
        <form onSubmit={onSubmit} className="flex flex-col gap-3">
          <Field id="passkey-name" label={t("security.passkeyName")} error={error}>
            {(control) => <Input {...control} name="name" maxLength={80} autoComplete="off" />}
          </Field>
          <Button type="submit" variant="primary" disabled={add.isPending}>
            {t("security.addPasskey")}
          </Button>
        </form>
      )}
    </section>
  );
}
