import { createFileRoute, redirect } from "@tanstack/react-router";
import { SetupWizard } from "../components/setup-wizard.tsx";
import { instanceQuery } from "../lib/queries.ts";

export const Route = createFileRoute("/setup")({
  beforeLoad: async ({ context }) => {
    const instance = await context.queryClient.ensureQueryData(instanceQuery);
    if (instance.setup_complete) throw redirect({ to: "/" });
  },
  component: SetupWizard,
});
