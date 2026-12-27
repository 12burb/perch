import { QueryClient } from "@tanstack/react-query";
import { RequestFailed } from "./api.ts";

/**
 * A read that nobody answered is asked for twice more before the page says so: an api that is being
 * started again is back in a moment. An answer, a refusal included, is an answer.
 */
export function asksAgain(failures: number, error: unknown): boolean {
  return failures < 2 && !(error instanceof RequestFailed && error.status < 500);
}

/** The page's query cache, and how it behaves on a connection that comes and goes. */
export function newQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: asksAgain, refetchOnWindowFocus: false },
      // Tried whatever the browser says about the network, and refused at once when there is none.
      // By default a change made offline waits without a word, and those that waited all go out
      // together on reconnect, in any order: whoever pressed the button is told nothing either way.
      mutations: { networkMode: "always" },
    },
  });
}
