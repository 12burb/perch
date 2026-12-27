import { createFileRoute } from "@tanstack/react-router";
import { ResetPassword } from "../components/reset-password.tsx";

/**
 * Public: where the link in the reset mail ends up. The api has looked at the token by then and says
 * so here: `?token=` to set a new password with, or `?error=` for a link that is over.
 */
export const Route = createFileRoute("/reset-password")({
  validateSearch: (search: Record<string, unknown>): { token?: string } =>
    typeof search.token === "string" && search.token ? { token: search.token } : {},
  component: Reset,
});

function Reset() {
  return <ResetPassword token={Route.useSearch().token} />;
}
