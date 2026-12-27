/**
 * The plain OAuth2 lane (spec §3.5: "plain OAuth2 providers via Arctic driven by
 * connectors/<provider>/manifest.yaml"; task 1.16).
 *
 * Arctic speaks the authorization-code flow with PKCE; the manifest says where a provider's
 * endpoints are and which scopes to ask for, so a new provider needs no code. The client secret,
 * when the provider insisted on one, comes from the vault at the moment of the exchange.
 */
import { CodeChallengeMethod, generateCodeVerifier, generateState, OAuth2Client } from "arctic";
import { type Manifest, sendable } from "./manifest.ts";

export class OAuthError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "OAuthError";
  }
}

export type OAuthStart = {
  /** Where to send the person. */
  url: string;
  /** Kept server-side until the callback proves it came back unchanged. */
  state: string;
  codeVerifier: string;
};

/**
 * The parameters the flow itself owns. A manifest that names one of these is ignored rather than
 * obeyed: an `authorize_params` that could change `redirect_uri` or `state` would be a manifest
 * that could redirect a person's code somewhere else (task 3.25).
 */
const RESERVED = new Set([
  "client_id",
  "code_challenge",
  "code_challenge_method",
  "redirect_uri",
  "response_type",
  "scope",
  "state",
]);

function clientFor(manifest: Manifest, clientId: string, redirectUri: string): OAuth2Client {
  if (!manifest.oauth) throw new OAuthError(`${manifest.name} has no OAuth2 lane`);
  return new OAuth2Client(clientId, null, redirectUri);
}

/** The URL to send someone to, plus the state and verifier the callback will be checked against. */
export function startAuthorization(options: {
  manifest: Manifest;
  clientId: string;
  redirectUri: string;
  /** Overrides the manifest's default scopes, when a caller wants fewer. */
  scopes?: readonly string[];
}): OAuthStart {
  const { manifest } = options;
  if (!manifest.oauth) throw new OAuthError(`${manifest.name} has no OAuth2 lane`);
  const state = generateState();
  const codeVerifier = generateCodeVerifier();
  const client = clientFor(manifest, options.clientId, options.redirectUri);
  const scopes = [...(options.scopes ?? manifest.oauth.scopes)];
  const url = client.createAuthorizationURLWithPKCE(
    manifest.oauth.authorize_url,
    state,
    CodeChallengeMethod.S256,
    codeVerifier,
    // Arctic joins with spaces; a provider that wants another separator gets it below.
    manifest.oauth.scope_separator === " " ? scopes : [],
  );
  if (manifest.oauth.scope_separator !== " " && scopes.length > 0) {
    url.searchParams.set("scope", scopes.join(manifest.oauth.scope_separator));
  }
  // What this provider needs beyond the standard parameters: Google's `access_type=offline`,
  // Atlassian's `audience` (task 3.25). Last, so a manifest cannot quietly rewrite the flow.
  for (const [name, value] of Object.entries(manifest.oauth.authorize_params)) {
    if (RESERVED.has(name)) continue;
    url.searchParams.set(name, value);
  }
  return { url: url.toString(), state, codeVerifier };
}

export type OAuthTokens = {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: Date;
  scopes: string[];
};

/**
 * Trades the code for tokens at the endpoint the manifest names. Nothing here is logged: the answer
 * is a secret in both directions.
 */
export async function exchangeCode(options: {
  manifest: Manifest;
  clientId: string;
  clientSecret?: string | null | undefined;
  redirectUri: string;
  code: string;
  codeVerifier: string;
  fetcher?: ((input: string, init?: RequestInit) => Promise<Response>) | undefined;
}): Promise<OAuthTokens> {
  const { manifest, ...rest } = options;
  if (!manifest.oauth) throw new OAuthError(`${manifest.name} has no OAuth2 lane`);
  const tokenUrl = manifest.oauth.token_url;
  // Who is asking is said once: with the secret when there is one, else in the form (RFC 6749 §2.3).
  return await exchangeCodeAt({ ...rest, tokenUrl, idInForm: !options.clientSecret });
}

/**
 * What a token endpoint answered. A no is an `OAuthError` with a status, also from a provider that
 * says it with a 200 (GitHub, Slack), and with the protocol's word for why (RFC 6749 §5.2) when
 * there is one. Nothing else of the answer is repeated: it may have a secret in it.
 */
async function tokensFrom(response: Response): Promise<OAuthTokens> {
  const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  const said = typeof body?.error === "string" ? body.error : null;
  if (!response.ok || said !== null) {
    const status = response.ok ? 400 : response.status;
    const why = said !== null && /^[a-z_]{3,64}$/.test(said) ? `${said} ` : "";
    throw new OAuthError(`the token endpoint answered ${why}(${response.status})`, status);
  }
  const access = typeof body?.access_token === "string" ? body.access_token : "";
  if (!access) throw new OAuthError("the token endpoint answered without an access token");
  if (!sendable(access)) {
    throw new OAuthError("the token endpoint answered with a token that no request can carry");
  }
  const expiresIn = typeof body?.expires_in === "number" ? body.expires_in : undefined;
  const scope = typeof body?.scope === "string" ? body.scope : "";
  return {
    accessToken: access,
    ...(typeof body?.refresh_token === "string" ? { refreshToken: body.refresh_token } : {}),
    ...(expiresIn ? { expiresAt: new Date(Date.now() + expiresIn * 1000) } : {}),
    // One each, whether the provider puts spaces or commas between them.
    scopes: scope.split(/[\s,]+/).filter(Boolean),
  };
}

/**
 * The same authorization-code flow, against endpoints discovered rather than written down (spec
 * §3.5 "MCP OAuth discovery … → PKCE"; task 2.14). `resource` is RFC 8707: it says which MCP server
 * the token is for, so a token minted for one resource is not usable at another.
 */
export function startAuthorizationAt(options: {
  authorizeUrl: string;
  clientId: string;
  redirectUri: string;
  scopes?: readonly string[] | undefined;
  resource?: string | undefined;
}): OAuthStart {
  const state = generateState();
  const codeVerifier = generateCodeVerifier();
  const client = new OAuth2Client(options.clientId, null, options.redirectUri);
  const url = client.createAuthorizationURLWithPKCE(
    options.authorizeUrl,
    state,
    CodeChallengeMethod.S256,
    codeVerifier,
    [...(options.scopes ?? [])],
  );
  if (options.resource) url.searchParams.set("resource", options.resource);
  return { url: url.toString(), state, codeVerifier };
}

/**
 * The token request, written out rather than driven by a client library: the MCP lane needs
 * `resource` on it, and a server that registered us on the spot may or may not have given us a
 * secret. Nothing here is logged — the request and the answer are both secrets.
 */
export async function exchangeCodeAt(options: {
  tokenUrl: string;
  clientId: string;
  clientSecret?: string | null | undefined;
  redirectUri: string;
  code: string;
  codeVerifier: string;
  resource?: string | undefined;
  /** Whether the form names the client, beside the header that a secret goes in. */
  idInForm?: boolean | undefined;
  fetcher?: ((input: string, init?: RequestInit) => Promise<Response>) | undefined;
}): Promise<OAuthTokens> {
  const form = new URLSearchParams({
    grant_type: "authorization_code",
    code: options.code,
    redirect_uri: options.redirectUri,
    code_verifier: options.codeVerifier,
  });
  if (options.idInForm !== false) form.set("client_id", options.clientId);
  if (options.resource) form.set("resource", options.resource);
  const headers: Record<string, string> = {
    "content-type": "application/x-www-form-urlencoded",
    accept: "application/json",
  };
  if (options.clientSecret) {
    headers.authorization = `Basic ${btoa(`${options.clientId}:${options.clientSecret}`)}`;
  }
  let response: Response;
  try {
    response = await (options.fetcher ?? fetch)(options.tokenUrl, {
      method: "POST",
      headers,
      body: form.toString(),
    });
  } catch (error) {
    throw new OAuthError(
      `could not reach ${options.tokenUrl}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return await tokensFrom(response);
}

/**
 * A new access token from a refresh token (spec §3.5 "refresh jobs on the Postgres queue"; task
 * 3.11). The same endpoint and the same client as the exchange that issued it — a provider that
 * rotates the refresh token hands back a new one, and a provider that does not says nothing, so the
 * caller keeps the one it had.
 */
export async function refreshTokens(options: {
  tokenUrl: string;
  clientId: string;
  clientSecret?: string | null | undefined;
  refreshToken: string;
  scopes?: readonly string[] | undefined;
  /** RFC 8707: the MCP server the token is for, as on the exchange that issued it. */
  resource?: string | undefined;
  fetcher?: ((input: string, init?: RequestInit) => Promise<Response>) | undefined;
}): Promise<OAuthTokens> {
  const form = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: options.refreshToken,
    client_id: options.clientId,
  });
  if (options.scopes?.length) form.set("scope", options.scopes.join(" "));
  if (options.resource) form.set("resource", options.resource);
  const headers: Record<string, string> = {
    "content-type": "application/x-www-form-urlencoded",
    accept: "application/json",
  };
  if (options.clientSecret) {
    headers.authorization = `Basic ${btoa(`${options.clientId}:${options.clientSecret}`)}`;
  }
  let response: Response;
  try {
    response = await (options.fetcher ?? fetch)(options.tokenUrl, {
      method: "POST",
      headers,
      body: form.toString(),
    });
  } catch (error) {
    throw new OAuthError(
      `could not reach ${options.tokenUrl}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  // Kept, not dropped: a provider that does not rotate sends no refresh_token back.
  return { refreshToken: options.refreshToken, ...(await tokensFrom(response)) };
}

/** How long a provider gets to take a token back before Perch stops waiting (RFC 7009, GitHub). */
const REVOKE_TIMEOUT_MS = 10_000;

/**
 * RFC 7009: hand a token back to the authorization server that issued it, so it stops working
 * there too — revoking a refresh token ends the grant, access tokens included. The server answers
 * 200 whether or not it still knew the token; anything else is an error the caller logs.
 */
export async function revokeToken(options: {
  endpoint: string;
  token: string;
  tokenTypeHint?: "refresh_token" | "access_token" | undefined;
  clientId: string;
  clientSecret?: string | null | undefined;
  fetcher?: ((input: string, init?: RequestInit) => Promise<Response>) | undefined;
}): Promise<void> {
  const form = new URLSearchParams({ token: options.token, client_id: options.clientId });
  if (options.tokenTypeHint) form.set("token_type_hint", options.tokenTypeHint);
  const headers: Record<string, string> = {
    "content-type": "application/x-www-form-urlencoded",
    accept: "application/json",
  };
  if (options.clientSecret) {
    headers.authorization = `Basic ${btoa(`${options.clientId}:${options.clientSecret}`)}`;
  }
  let response: Response;
  try {
    response = await (options.fetcher ?? fetch)(options.endpoint, {
      method: "POST",
      headers,
      body: form.toString(),
      signal: AbortSignal.timeout(REVOKE_TIMEOUT_MS),
    });
  } catch (error) {
    throw new OAuthError(
      `could not reach ${options.endpoint}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  await response.body?.cancel().catch(() => {});
  if (!response.ok) {
    throw new OAuthError(`the revocation endpoint answered ${response.status}`, response.status);
  }
}

/**
 * GitHub's own way to take an OAuth app's authorization back (its OAuth apps have no RFC 7009
 * endpoint): `DELETE /applications/{client_id}/grant`, authenticated as the app, naming a token of
 * the grant. Every token the person ever gave that app stops working with it, so where another
 * connection still has one, `/token` ends the one that is named and no other. 204 is done; 404 is
 * one already gone.
 */
export async function deleteGitHubGrant(options: {
  apiBase: string;
  clientId: string;
  clientSecret: string;
  accessToken: string;
  what?: "grant" | "token" | undefined;
  fetcher?: ((input: string, init?: RequestInit) => Promise<Response>) | undefined;
}): Promise<void> {
  const what = options.what ?? "grant";
  const url = `${options.apiBase.replace(/\/+$/, "")}/applications/${encodeURIComponent(options.clientId)}/${what}`;
  let response: Response;
  try {
    response = await (options.fetcher ?? fetch)(url, {
      method: "DELETE",
      headers: {
        authorization: `Basic ${btoa(`${options.clientId}:${options.clientSecret}`)}`,
        accept: "application/vnd.github+json",
        "content-type": "application/json",
        "user-agent": "perch",
      },
      body: JSON.stringify({ access_token: options.accessToken }),
      signal: AbortSignal.timeout(REVOKE_TIMEOUT_MS),
    });
  } catch (error) {
    throw new OAuthError(
      `could not reach ${options.apiBase}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  await response.body?.cancel().catch(() => {});
  if (!response.ok && response.status !== 404) {
    throw new OAuthError(
      `GitHub answered ${response.status} to the ${what} deletion`,
      response.status,
    );
  }
}
