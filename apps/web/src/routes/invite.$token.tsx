import { createFileRoute } from "@tanstack/react-router";
import { InvitePage } from "../components/invite.tsx";

export const Route = createFileRoute("/invite/$token")({ component: Invite });

function Invite() {
  return <InvitePage token={Route.useParams().token} />;
}
