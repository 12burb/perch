import { QueryClient } from "@tanstack/react-query";

/** The page's query cache, and how it behaves on a connection that comes and goes. */
export function newQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false, refetchOnWindowFocus: false },
      // Tried whatever the browser says about the network, and refused at once when there is none.
      // By default a change made offline waits without a word, and those that waited all go out
      // together on reconnect, in any order: whoever pressed the button is told nothing either way.
      mutations: { networkMode: "always" },
    },
  });
}
