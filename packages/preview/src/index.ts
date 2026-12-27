/**
 * @perch/preview — port discovery, the preview proxy, the inspector's injection, and share links
 * (spec §5.6; tasks 1.18 and 2.16). A share link never carries the inspector (§5.6).
 */
export { type AskOptions, ask, asUnpacked, ConnectionFailed } from "./ask.ts";
export {
  allowScript,
  INSPECTOR_PATH,
  type InjectOptions,
  injectInspector,
  isHtml,
  withInspector,
} from "./inject.ts";
export {
  type Answering,
  BROWSER_LEFT,
  confineCookie,
  downstreamHeaders,
  downstreamResponse,
  framableBy,
  NO_ANSWER,
  PreviewFailed,
  PreviewUnreachable,
  type ProxyOptions,
  type ProxyTarget,
  type PublicAddress,
  proxyRequest,
  rewriteLocation,
  socketHeaders,
  upstreamHeaders,
  upstreamRequest,
  upstreamWebSocketUrl,
} from "./proxy.ts";
export {
  type PreviewTarget,
  type PreviewUrlOptions,
  parsePreviewHost,
  parsePreviewPath,
  parsePreviewRequest,
  previewUrl,
  SHARE_COOKIE,
  SHARE_QUERY,
  shareUrl,
  withoutPerchQuery,
} from "./routing.ts";
export {
  hashShareToken,
  mintShareToken,
  SHARE_DEFAULT_MS,
  SHARE_MAX_MS,
  type ShareRecord,
  type ShareVerdict,
  shareAllows,
} from "./share.ts";
export {
  mintPreviewTicket,
  type PreviewTicket,
  TICKET_COOKIE,
  TICKET_MS,
  TICKET_PATH,
  TICKET_QUERY,
  verifyPreviewTicket,
} from "./ticket.ts";

export const packageName = "@perch/preview";
