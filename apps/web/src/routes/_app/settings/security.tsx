import { t } from "@perch/ui";
import { createFileRoute } from "@tanstack/react-router";
import { ChangePassword } from "../../../components/change-password.tsx";
import { Passkeys } from "../../../components/passkeys-section.tsx";
import { SingleSignOn } from "../../../components/single-sign-on.tsx";
import { Tokens } from "../../../components/tokens-section.tsx";
import { ssoSearch } from "../../../lib/redirect.ts";
import { useAppShell } from "../../../shell/app-shell.tsx";
import { ModePage } from "../../../shell/mode-page.tsx";

// The settings strings come with SingleSignOn: a route that imports them only for their effect has them in
// the first download.
export const Route = createFileRoute("/_app/settings/security")({
  validateSearch: ssoSearch,
  component: SecuritySettings,
});

function SecuritySettings() {
  const { shell } = useAppShell();
  const search = Route.useSearch();
  return (
    <ModePage title={t("settings.security")} shell={shell}>
      <div className="flex flex-col gap-8 p-4">
        <ChangePassword />
        <Passkeys />
        <SingleSignOn {...search} />
        <Tokens />
        <ConnectAnAgent />
      </div>
    </ModePage>
  );
}

/** Where an agent outside Perch connects (spec §7.5 `/mcp/perch`; task 3.12). */
function ConnectAnAgent() {
  const url = `${window.location.origin}/mcp/perch`;
  return (
    <section aria-labelledby="mcp-heading" className="flex max-w-lg flex-col gap-2">
      <h2 id="mcp-heading" className="text-md font-semibold">
        {t("security.mcpTitle")}
      </h2>
      <p className="text-sm text-fg-muted">{t("security.mcpHint")}</p>
      <output className="block break-all rounded border border-border px-3 py-2 font-mono text-sm">
        {url}
      </output>
    </section>
  );
}
