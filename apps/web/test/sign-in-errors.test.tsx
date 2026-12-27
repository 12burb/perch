import { expect, test } from "bun:test";
import { t } from "@perch/ui";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { SingleSignOn } from "../src/components/single-sign-on.tsx";
import { instanceQuery } from "../src/lib/queries.ts";
import { ssoSearch } from "../src/lib/redirect.ts";
import { refused, signInRefusal, ssoFailure } from "../src/lib/refused.ts";
import { fire, mount } from "./mini-dom.ts";

/** What sign-in says when it fails, and connecting single sign-on to an account (ADR-0224). */

test("only a 401 is about the email and the password", async () => {
  const said = (status: number) =>
    refused(
      async () => ({ error: { status } }),
      (refusal) => signInRefusal(refusal, "https://perch.example.com"),
    );
  const wrong = t("auth.invalidCredentials");
  expect(await said(401)).toBe(wrong);
  for (const status of [0, 403, 429, 500]) {
    expect(await said(status)).not.toBe(wrong);
  }
  expect(await said(403)).toContain("https://perch.example.com");
});

test("a code in the address is one of Perch's own sentences, never its own text", () => {
  expect(ssoSearch({ error: "account_not_linked" })).toEqual({ error: "account_not_linked" });
  expect(ssoSearch({ error: ["x"] })).toEqual({});
  expect(ssoFailure("account_not_linked")).toContain("Security");
  expect(ssoFailure("call this number")).toBe(t("auth.ssoFailed"));
});

async function section(props: { oidc: boolean; providers: string[]; error?: string }) {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: 60_000 } } });
  client.setQueryData(instanceQuery.queryKey, { auth: { oidc: props.oidc } } as never);
  client.setQueryData(
    ["accounts"],
    props.providers.map((providerId) => ({ providerId })),
  );
  return mount(
    <QueryClientProvider client={client}>
      <SingleSignOn {...(props.error ? { error: props.error } : {})} />
    </QueryClientProvider>,
  );
}

test("a password account is connected from its own settings, and says when it is", async () => {
  const page = await section({
    oidc: true,
    providers: ["credential"],
    error: "email_does_not_match",
  });
  expect(page.all("p").map((one) => one.textContent)).toContain(t("auth.ssoOtherEmail"));
  // There is no server to answer here, which is one of the ways it does not go through.
  await fire(page.all("button")[0], "onClick", {});
  await Bun.sleep(50);
  expect(page.all("p").map((one) => one.textContent)).toContain(t("auth.ssoFailed"));
  await page.unmount();

  const done = await section({ oidc: true, providers: ["credential", "oidc"] });
  expect(done.all("button")).toHaveLength(0);
  expect(done.all("p").map((one) => one.textContent)).toContain(t("security.ssoConnected"));
  await done.unmount();
});

test("an instance without single sign-on says nothing about it", async () => {
  const page = await section({ oidc: false, providers: [] });
  expect(page.all("h2")).toHaveLength(0);
  await page.unmount();
});
