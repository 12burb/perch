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
