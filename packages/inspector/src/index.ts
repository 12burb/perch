/**
 * @perch/inspector — what Perch itself uses: the client the preview proxy injects into an
 * authenticated preview pane, and the edit that writes a tweak to its file (spec §5.6; tasks 2.16 and
 * 3.21). The dev plugins that tag JSX with where it came from are `./vite` and `./webpack`, and bring a
 * parser that Perch has no use for.
 */
export {
  CLIENT_MESSAGE,
  type ClientMessage,
  type ConsoleLine,
  type ElementNode,
  type FailedRequest,
  HOST_MESSAGE,
  type HostMessage,
  INSPECTOR_CLIENT,
  inspectorClient,
  type Selection,
} from "./client.ts";
export {
  applyElementEdit,
  type EditApplied,
  type EditRefusal,
  type EditResult,
  type ElementAt,
  type ElementEdit,
  parseSource,
} from "./edit.ts";

export const packageName = "@perch/inspector";
