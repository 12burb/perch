// @perch/connect — Provider manifests, OAuth flows (CIMD, DCR, pre-registered, token), MCP gateway, GitHub App (spec §3.5).
export const packageName = "@perch/connect";

export { CIMD_PATH, type ClientMetadata, callbackUrl, clientMetadata, webhookUrl } from "./cimd.ts";
export {
  type AuthorizationServer,
  authorizationServer,
  type ChooseClientOptions,
  type ClientChoice,
  chooseClient,
  DiscoveryError,
  type ProtectedResource,
  protectedResource,
  REGISTRATION_LANES,
  type RegisteredClient,
  type RegistrationLane,
  registerClient,
  resourceMetadataFromChallenge,
  resourceMetadataUrls,
  sameResource,
  serverMetadataUrls,
} from "./discovery.ts";
export {
  appJwt,
  type FetchLike,
  GitHubAppError,
  type InstallationToken,
  installationToken,
  installUrl,
} from "./github-app.ts";
export {
  checkManifest,
  type Finding,
  type ManifestReport,
  reportLines,
} from "./harness.ts";
export {
  AUTH_KINDS,
  type AuthKind,
  accountFrom,
  apiBaseOf,
  type DbManifest,
  gitOriginsOf,
  lanesOf,
  type Manifest,
  ManifestError,
  mcpTokenHeaders,
  mcpUrlOf,
  parseManifest,
  SIGNATURE_KINDS,
  type SignatureKind,
  secretIsTheProviders,
  tokenHeaders,
  type WebhookScheme,
} from "./manifest.ts";
export {
  allowed,
  argsHash,
  callUpstreamTool,
  type LineStream,
  listUpstreamTools,
  McpError,
  type McpFailure,
  mcpFailure,
  openLocal,
  openUpstream,
  permits,
  type UpstreamOptions,
  type UpstreamTool,
} from "./mcp.ts";
export {
  deleteGitHubGrant,
  exchangeCode,
  exchangeCodeAt,
  OAuthError,
  type OAuthStart,
  type OAuthTokens,
  refreshTokens,
  revokeToken,
  startAuthorization,
  startAuthorizationAt,
} from "./oauth.ts";
export {
  type Delivery,
  ed25519Keypair,
  type OpenedDelivery,
  openDelivery,
  readProviderSecret,
  signDelivery,
  type Verdict,
  valueAt,
  verifyDelivery,
  webhookSecret,
} from "./webhooks.ts";
