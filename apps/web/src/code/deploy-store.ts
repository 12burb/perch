/**
 * The last deploy somebody asked for from here, by project. The panel that shows it is there only
 * while its tab is, and a build takes minutes: whoever comes back to the tab finds it, still followed
 * and with Check again.
 */
import { create } from "zustand";

export type Deployment = {
  id: string;
  state: "queued" | "building" | "ready" | "error" | "canceled";
  target: "preview" | "production";
  url: string | null;
  inspector_url: string | null;
  message_id: string;
};

/** A deploy, and the connection it was made on: whatever is picked by now, that one is asked. */
export type Deployed = { deployment: Deployment; connectionId: string };

export const useDeploys = create<{
  last: Record<string, Deployed>;
  set: (projectId: string, deployed: Deployed) => void;
}>((set) => ({
  last: {},
  set: (projectId, deployed) =>
    set((state) => ({ last: { ...state.last, [projectId]: deployed } })),
}));
