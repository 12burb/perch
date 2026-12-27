import { afterEach, expect, spyOn, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { BrainsSection } from "../src/components/brains-section.tsx";
import { api } from "../src/lib/api.ts";
import { credentialsQuery, modelProfilesQuery, providersQuery } from "../src/lib/queries.ts";
import { fire, mount } from "./mini-dom.ts";

/** What a form holds, as the handlers read it; the document these mount in has no real forms. */
class Held {
  constructor(readonly form: { held: Record<string, string> }) {}
  get(name: string): string | null {
    return this.form.held[name] ?? null;
  }
}

const RealFormData = globalThis.FormData;
const post = spyOn(api, "POST");
afterEach(() => {
  globalThis.FormData = RealFormData;
  post.mockReset();
});

const client = () => {
  const queries = new QueryClient({ defaultOptions: { queries: { staleTime: 60_000 } } });
  const put = (query: { queryKey: readonly unknown[] }, data: unknown) =>
    queries.setQueryData(query.queryKey, data);
  put(providersQuery("w"), { providers: [], ollama: null });
  put(credentialsQuery("w"), []);
  put(modelProfilesQuery("w"), []);
  return queries;
};

/** Sends a form that the api refuses, then one that it takes, and says when the form was emptied. */
async function emptied(section: ReactNode, form: number): Promise<boolean[]> {
  const page = await mount(<QueryClientProvider client={client()}>{section}</QueryClientProvider>);
  globalThis.FormData = Held as unknown as typeof FormData;
  const seen: boolean[] = [];
  for (const status of [422, 201]) {
    let reset = false;
    post.mockResolvedValue({
      ...(status === 201
        ? { data: {} }
        : { error: { error: { code: "validation_failed", message: "no" } } }),
      response: new Response(null, { status }),
    } as never);
    const currentTarget = {
      held: { secret: "sk-typed", label: "mine", name: "n", model_id: "m" },
      reset: () => {
        reset = true;
      },
    };
    await fire(page.all("form")[form], "onSubmit", { currentTarget });
    await Bun.sleep(5);
    seen.push(reset);
  }
  await page.unmount();
  return seen;
}

test("a refused model provider key and a refused model keep what was typed", async () => {
  const brains = <BrainsSection workspaceId="w" canAdmin />;
  expect(await emptied(brains, 0)).toEqual([false, true]);
  expect(await emptied(brains, 1)).toEqual([false, true]);
});

test("an endpoint may have a key, and a brain whose credential was removed says so", async () => {
  const queries = client();
  queries.setQueryData(providersQuery("w").queryKey, {
    providers: [
      { id: "openai", name: "OpenAI", kind: "api_key", base_url: "https://api.openai.com/v1" },
      { id: "custom", name: "OpenAI-compatible endpoint", kind: "endpoint", base_url: "" },
    ],
    ollama: null,
  } as never);
  queries.setQueryData(modelProfilesQuery("w").queryKey, [
    { id: "1", name: "Cloud", model_id: "gpt-5", default_for: null, credential_removed: true },
    { id: "2", name: "Local", model_id: "qwen", default_for: null, credential_removed: false },
  ] as never);
  const page = await mount(
    <QueryClientProvider client={queries}>
      <BrainsSection workspaceId="w" canAdmin />
    </QueryClientProvider>,
  );
  const [cloud, local] = page.all("li").map((one) => one.textContent ?? "");
  expect(cloud).toContain("Its credential was removed");
  expect(local).not.toContain("Its credential was removed");
  const key = () => page.all("input").find((one) => one.name === "secret");
  expect(key()?.getAttribute("required")).not.toBeNull();
  await fire(page.all("select")[0], "onChange", { target: { value: "custom" } });
  expect(key()).toBeDefined();
  expect(key()?.getAttribute("required")).toBeNull();
  globalThis.FormData = Held as unknown as typeof FormData;
  post.mockResolvedValue({ data: {}, response: new Response(null, { status: 201 }) } as never);
  const held = { label: "vLLM", secret: "sk-its-own", base_url: "https://models.example/v1" };
  await fire(page.all("form")[0], "onSubmit", { currentTarget: { held, reset: () => {} } });
  expect(post.mock.calls[0]?.[1]).toMatchObject({
    body: { provider: "custom", kind: "endpoint", secret: "sk-its-own" },
  });
  await page.unmount();
});

test("a form that was taken is emptied at once, not over what is typed while the list loads", async () => {
  // The list is read again, and does not come back before the form is asked about.
  const get = spyOn(api, "GET").mockReturnValue(new Promise(() => {}) as never);
  const brains = <BrainsSection workspaceId="w" canAdmin />;
  expect(await emptied(brains, 0)).toEqual([false, true]);
  expect(get).toHaveBeenCalled();
  get.mockRestore();
});
