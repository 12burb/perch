import { createFileRoute } from "@tanstack/react-router";
import { ForgotPassword } from "../components/reset-password.tsx";
import { instanceQuery } from "../lib/queries.ts";

/** Public: asks for a mail with a link to set a new password, where this Perch can send one. */
export const Route = createFileRoute("/forgot-password")({
  loader: ({ context }) => context.queryClient.ensureQueryData(instanceQuery),
  component: Forgot,
});

function Forgot() {
  return <ForgotPassword mail={Route.useLoaderData().mail} />;
}
