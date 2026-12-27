import { createFileRoute } from "@tanstack/react-router";
import { Hub } from "../../../components/hub.tsx";

export const Route = createFileRoute("/_app/$workspace/hub")({ component: Hub });
