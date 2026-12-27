import { createFileRoute } from "@tanstack/react-router";
import { ProfileSettings } from "../../../components/profile.tsx";

export const Route = createFileRoute("/_app/settings/profile")({ component: ProfileSettings });
