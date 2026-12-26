/**
 * The preview proxy (spec §5.6; task 1.18): Perch in front of a dev server running on a runner.
 *
 * It is deliberately thin. A dev server is a moving target — HMR over WebSockets, chunked
 * responses, `Vary` on everything, absolute redirects to its own origin — so the safest proxy is
 * one that changes as little as it can get away with: strip the hop-by-hop headers HTTP/1.1 says
 * are not ours to forward, rewrite redirects that point back at the dev server's own origin, and
 * pass the body through as a stream.
 */

/** Headers that belong to one hop and must not be forwarded (RFC 9110 §7.6.1). */
const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

/** Headers Perch's own auth rides on, which a dev server has no business seeing. */
const PERCH_ONLY = new Set(["cookie", "authorization"]);

export type ProxyTarget = {
  /** Where the dev server actually listens, as the api can reach it. */
  host: string;
  port: number;
};

export type ProxyOptions = {
  target: ProxyTarget;
  /** The path (with query) to ask the dev server for. */
  path: string;
  request: Request;
  /**
   * In path mode every preview shares an origin and the path is prefixed, so a redirect to "/foo"
   * has to come back as "/p/<ws>/<port>/foo". Absent in wildcard mode, where the origin is the
   * preview's own and nothing needs rewriting.
   */
  prefix?: string;
  /** Milliseconds before giving up on the dev server (default 30s: a cold Vite start is slow). */
  timeoutMs?: number;
  fetch?: typeof fetch;
};

export class PreviewUnreachable extends Error {
  constructor(
    readonly target: ProxyTarget,
    override readonly cause: unknown,
  ) {
    super(`nothing is listening on port ${target.port}`);
    this.name = "PreviewUnreachable";
  }
}

/** The request as the dev server should see it. */
export function upstreamRequest(options: ProxyOptions): Request {
  const url = `http://${options.target.host}:${options.target.port}${options.path}`;
  const headers = new Headers();
  for (const [name, value] of options.request.headers) {
    const key = name.toLowerCase();
    if (HOP_BY_HOP.has(key) || PERCH_ONLY.has(key)) continue;
    // The dev server is not on Perch's host and should not think it is: Vite's allowedHosts and
    // every framework's absolute-URL helper read this.
    if (key === "host") continue;
    headers.append(name, value);
  }
  headers.set("host", `${options.target.host}:${options.target.port}`);
  // Say what we are, so a dev server that cares can build correct absolute URLs.
  const forwarded = options.request.headers.get("x-forwarded-for");
  if (forwarded) headers.set("x-forwarded-for", forwarded);
  headers.set("x-forwarded-proto", new URL(options.request.url).protocol.replace(":", ""));
  headers.set("x-forwarded-host", new URL(options.request.url).host);
  const body =
    options.request.method === "GET" || options.request.method === "HEAD"
      ? undefined
      : options.request.body;
  return new Request(url, {
    method: options.request.method,
    headers,
    ...(body ? { body, duplex: "half" } : {}),
    redirect: "manual",
  } as RequestInit & { duplex?: "half" });
}

/** Codings `fetch` unpacks by itself, leaving the header that announced them in place. */
const UNPACKED = /^(x-)?gzip$|^deflate$|^br$|^zstd$/i;

/**
 * Takes the coding off an answer `fetch` has already unpacked, and the length with it, which was
 * the packed one. Passed on as they came, the browser would unpack plain text and show an error.
 */
export function asUnpacked(headers: Headers): void {
  if (!UNPACKED.test(headers.get("content-encoding")?.trim() ?? "")) return;
  headers.delete("content-encoding");
  headers.delete("content-length");
}

/**
 * The names of Perch's own cookies: better-auth's (`__Secure-` in front over https), and the
 * preview's ticket and share. A cookie with no name is sent back as its value alone, and that can be
 * spelled like one of these, so a leading `=` is looked past.
 */
const PERCH_COOKIE = /^[\s=]*(__[a-z-]+-)?(better-auth|perch)/i;

/**
 * A dev server's Set-Cookie as it may reach the browser; null when it may not. Cookies know hosts
 * and not ports, so in path mode this one is sent to Perch as well, and in wildcard mode a Domain
 * would send it there. A name Perch reads would be read as Perch's own.
 */
export function confineCookie(cookie: string): string | null {
  if (PERCH_COOKIE.test(cookie)) return null;
  return cookie
    .split(";")
    .filter((part, at) => at === 0 || !/^\s*domain\s*(=|$)/i.test(part))
    .join(";");
}

/**
 * The headers of a dev server's answer as the browser should see them, whichever lane brought it.
 * What would reach past the preview itself — into the host's cookies, or over the other previews of
 * a shared origin — stays behind (ADR-0197).
 */
export function downstreamHeaders(
  upstream: Iterable<[string, string]>,
  options: { prefix?: string; target: ProxyTarget },
): Headers {
  const headers = new Headers();
  for (const [name, value] of upstream) {
    const key = name.toLowerCase();
    // `Clear-Site-Data: "cookies"` clears the whole site's, which would sign the viewer out of Perch.
    if (HOP_BY_HOP.has(key) || key === "clear-site-data") continue;
    // It widens a service worker past its own directory: on a shared origin, over other previews.
    if (key === "service-worker-allowed" && options.prefix) continue;
    if (key === "set-cookie") {
      const own = confineCookie(value);
      if (own !== null) headers.append(name, own);
      continue;
    }
    headers.append(name, value);
  }
  asUnpacked(headers);
  // A dev server redirecting to its own origin means "somewhere else on me", which in path mode is
  // somewhere else under the prefix.
  const location = headers.get("location");
  if (location) {
    const rewritten = rewriteLocation(location, options);
    if (rewritten !== null) headers.set("location", rewritten);
  }
  // Nothing here is Perch's to cache, and a stale preview is a confusing preview.
  if (!headers.has("cache-control")) headers.set("cache-control", "no-store");
  return headers;
}

/** The dev server's answer as the browser should see it. */
export function downstreamResponse(
  upstream: Response,
  options: { prefix?: string; target: ProxyTarget },
): Response {
  return new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: downstreamHeaders(upstream.headers, options),
  });
}

/** A Location that points at the dev server, moved onto the URL the browser is actually using. */
export function rewriteLocation(
  location: string,
  options: { prefix?: string; target: ProxyTarget },
): string | null {
  const prefix = options.prefix;
  if (!prefix) return null;
  const origin = `http://${options.target.host}:${options.target.port}`;
  if (location.startsWith(origin)) {
    const rest = location.slice(origin.length) || "/";
    return `${prefix}${rest.startsWith("/") ? rest : `/${rest}`}`;
  }
  // A root-relative redirect is relative to the dev server's root, not the preview origin's.
  if (location.startsWith("/") && !location.startsWith("//")) return `${prefix}${location}`;
  return null;
}

/** One proxied request, start to finish. */
export async function proxyRequest(options: ProxyOptions): Promise<Response> {
  const call = options.fetch ?? fetch;
  const request = upstreamRequest(options);
  // For the answer to begin. Its body may go on for as long as the page is open: an event stream, a
  // large download.
  const giveUp = new AbortController();
  const timer = setTimeout(() => giveUp.abort(), options.timeoutMs ?? 30_000);
  let upstream: Response;
  try {
    upstream = await call(request, { signal: giveUp.signal, redirect: "manual" });
  } catch (error) {
    throw new PreviewUnreachable(options.target, error);
  } finally {
    clearTimeout(timer);
  }
  const rest: { prefix?: string; target: ProxyTarget } = { target: options.target };
  if (options.prefix) rest.prefix = options.prefix;
  return downstreamResponse(upstream, rest);
}

/** The dev server's WebSocket URL for a path: what HMR connects to (spec §5.6 "WS passthrough"). */
export function upstreamWebSocketUrl(target: ProxyTarget, path: string): string {
  return `ws://${target.host}:${target.port}${path.startsWith("/") ? path : `/${path}`}`;
}
