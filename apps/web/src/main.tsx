import { initTheme } from "@perch/ui";
import { QueryClientProvider } from "@tanstack/react-query";
import { createRouter, RouterProvider } from "@tanstack/react-router";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { RouteError } from "./components/route-error.tsx";
import { ensureWorker } from "./lib/push.ts";
import { newQueryClient } from "./lib/query-client.ts";
import { reloadOnMissingChunk } from "./lib/stale-build.ts";
import { routeTree } from "./routeTree.gen";
import "./styles.css";

initTheme();
reloadOnMissingChunk();
// The worker is what makes a mention reach a phone; registering it costs a request (task 2.3).
void ensureWorker();

const queryClient = newQueryClient();

const router = createRouter({
  routeTree,
  defaultPreload: "intent",
  defaultErrorComponent: RouteError,
  context: { queryClient },
});

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}

const rootElement = document.getElementById("root");
if (!rootElement) throw new Error("missing #root");

createRoot(rootElement).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  </StrictMode>,
);
