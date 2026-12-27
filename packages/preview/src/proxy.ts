import { ask, asUnpacked, ConnectionFailed } from "./ask.ts";
import { withoutPerchQuery } from "./routing.ts";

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

/** What Perch says anew, and what it has answered itself. */
const SAID_ANEW = new Set(["host", "expect", "x-forwarded-proto", "x-forwarded-host"]);

/** The tokens Perch makes, for a person, a model key, a runner and a bot; not Stripe's own `pk_`. */
const PERCH_TOKEN = /^\s*bearer\s+(pat_|pk_(?!test_|live_)|prt_|pbot_)/i;

export type ProxyTarget = {
  /** Where the dev server actually listens, as the api can reach it. */
  host: string;
  port: number;
};

/** The address a browser has for the preview. A proxy in front ends TLS, and the api hears http. */
export type PublicAddress = { proto: "http" | "https"; host: string };

export type ProxyOptions = {
  target: ProxyTarget;
  /** The path (with query) to ask the dev server for. */
  path: string;
  request: Request;
  /**
   * In path mode every preview shares an origin and the path is prefixed, so a redirect to "/foo"
   * has to come back as "/p/<ws>/<port>/foo". Absent in wildcard mode, where the origin is the
   * preview's own.
   */
  prefix?: string;
  /** The request's own address when it is left out. */
  address?: PublicAddress;
  /** Milliseconds without a word from the dev server (default 30s: a cold Vite start is slow). */
  timeoutMs?: number;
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

/** The dev server is there, and gave no answer there is something to do with. */
export class PreviewFailed extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "PreviewFailed";
  }
}

/** Said of a dev server that took the request and went quiet, on both lanes. */
export const NO_ANSWER = "the preview did not answer in time";

/** Said to nobody but the log, and on both lanes as well. */
export const BROWSER_LEFT = "the browser has left";

/** The cookies that are the app's own; null when there is none. */
function ownCookies(header: string): string | null {
  const own = header
    .split(";")
    .map((one) => one.trim())
    .filter((one) => one !== "" && !PERCH_COOKIE.test(one));
  return own.length > 0 ? own.join("; ") : null;
}

/** The address a request was made to, as far as the request itself can tell. */
function addressOf(request: Request): PublicAddress {
  const { protocol, host } = new URL(request.url);
  return { proto: protocol === "https:" ? "https" : "http", host };
}

/**
 * The request's headers as the dev server should see them, whichever lane takes them there. What the
 * app set and what it sends to itself goes along, so that signing in inside a preview works. What is
 * Perch's stays: its cookies, its tokens, and a ticket or a share on the page's address (ADR-0209).
 */
export function upstreamHeaders(
  request: Request,
  to: { port: number; address?: PublicAddress },
): Headers {
  const headers = new Headers();
  for (const [name, value] of request.headers) {
    const key = name.toLowerCase();
    if (HOP_BY_HOP.has(key) || SAID_ANEW.has(key)) continue;
    if (key === "authorization" && PERCH_TOKEN.test(value)) continue;
    if (key === "cookie") {
      const own = ownCookies(value);
      if (own !== null) headers.append(name, own);
      continue;
    }
    headers.append(name, key === "referer" ? withoutPerchQuery(value) : value);
  }
  // The dev server is asked as itself, by the name it has on its own machine, wherever the api found
  // it: Vite and others answer to nothing else (`allowedHosts`), least of all a container's name.
  headers.set("host", `127.0.0.1:${to.port}`);
  // And told where the browser is, for the addresses it builds itself.
  const address = to.address ?? addressOf(request);
  headers.set("x-forwarded-proto", address.proto);
  headers.set("x-forwarded-host", address.host);
  return headers;
}

/**
 * Of those, what goes with a WebSocket. The handshake is each hop's own, and the page's origin is not
 * the dev server's, which is a reason for some of them to refuse a socket Perch has let in.
 */
export function socketHeaders(headers: Iterable<[string, string]>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of headers) {
    if (!/^(sec-websocket-.*|origin)$/i.test(name)) out[name.toLowerCase()] = value;
  }
  return out;
}

/** What to ask the dev server for, and how. */
export function upstreamRequest(options: ProxyOptions): {
  url: string;
  method: string;
  headers: Headers;
  body: ReadableStream<Uint8Array> | null;
} {
  const { target, path, request, address } = options;
  const { method } = request;
  return {
    url: `http://${hostOf(target)}:${target.port}${path}`,
    method,
    headers: upstreamHeaders(request, { port: target.port, ...(address ? { address } : {}) }),
    body: method === "GET" || method === "HEAD" ? null : request.body,
  };
}

/** An IPv6 address wears brackets in a URL. */
function hostOf(target: ProxyTarget): string {
  return target.host.includes(":") ? `[${target.host}]` : target.host;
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
 * would send it there. A name Perch reads would be read as Perch's own. In path mode a cookie for all
 * of the app is one for its prefix, and the previews beside it are not sent it.
 */
export function confineCookie(cookie: string, prefix?: string): string | null {
  if (PERCH_COOKIE.test(cookie)) return null;
  return cookie
    .split(";")
    .filter((part, at) => at === 0 || !/^\s*domain\s*(=|$)/i.test(part))
    .map((part, at) => {
      const path = at > 0 && prefix ? /^(\s*path\s*=)\s*(\/.*?)\s*$/i.exec(part) : null;
      if (!path || !prefix) return part;
      return `${path[1]}${path[2] === "/" ? prefix : moved(path[2] ?? "", prefix)}`;
    })
    .join(";");
}

/** How an answer is handed back: where it came from, and where the browser thinks it is. */
export type Answering = { prefix?: string; target: ProxyTarget; address?: PublicAddress };

const SITE_WIDE = new Set(["clear-site-data", "strict-transport-security"]);

/**
 * The headers of a dev server's answer as the browser should see them, whichever lane brought it.
 * What would reach past the preview itself — into the host's cookies, or over the other previews of
 * a shared origin — stays behind (ADR-0197).
 */
export function downstreamHeaders(
  upstream: Iterable<[string, string]>,
  options: Answering,
): Headers {
  const headers = new Headers();
  for (const [name, value] of upstream) {
    const key = name.toLowerCase();
    // `Clear-Site-Data: "cookies"` clears the whole site's, which would sign the viewer out of Perch.
    // Strict-Transport-Security is for every port of the host, and for the names under it.
    if (HOP_BY_HOP.has(key) || SITE_WIDE.has(key)) continue;
    // It widens a service worker past its own directory: on a shared origin, over other previews.
    if (key === "service-worker-allowed" && options.prefix) continue;
    if (key === "set-cookie") {
      const own = confineCookie(value, options.prefix);
      if (own !== null) headers.append(name, own);
      continue;
    }
    headers.append(name, value);
  }
  asUnpacked(headers);
  // A dev server redirecting to its own origin means "somewhere else on me", and the browser has it
  // at another address.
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
export function downstreamResponse(upstream: Response, options: Answering): Response {
  return new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: downstreamHeaders(upstream.headers, options),
  });
}

/**
 * A Location that points at the dev server, moved onto the URL the browser is actually using; null
 * when it is one already, or points somewhere else entirely. The dev server was asked as itself, so
 * a framework that builds whole addresses names a machine the browser is not on.
 */
export function rewriteLocation(location: string, options: Answering): string | null {
  const { prefix = "", target, address } = options;
  const whole = /^https?:\/\/([^/?#]*)(.*)$/i.exec(location);
  if (whole) {
    const [, host = "", rest = ""] = whole;
    const own = [hostOf(target), "127.0.0.1", "localhost", "[::1]"].flatMap((name) => [
      `${name}:${target.port}`,
      ...(target.port === 80 ? [name] : []),
    ]);
    if (address) own.push(address.host);
    if (!own.includes(host.toLowerCase())) return null;
    const path = moved(rest.startsWith("/") ? rest : `/${rest}`, prefix);
    // Two slashes at the beginning would be another host.
    return path.startsWith("//") ? `/.${path}` : path;
  }
  // A root-relative redirect is relative to the dev server's root, not the preview origin's.
  if (prefix && location.startsWith("/") && !location.startsWith("//")) {
    return moved(location, prefix);
  }
  return null;
}

/** A path of the app's, where the browser has it. An app that was told its prefix has it already. */
function moved(path: string, prefix: string): string {
  return path === prefix || path.startsWith(`${prefix}/`) ? path : `${prefix}${path}`;
}

/**
 * Lets Perch's own pages put this one in a frame, which is what the Preview tab is. Frameworks refuse
 * everybody else that by default, and the tab would be empty with nothing to say why. Whoever else the
 * page allows or refuses stays as it was (ADR-0209).
 */
export function framableBy(headers: Headers, origins: readonly string[]): void {
  const ours = origins.join(" ");
  const option = /^\s*(deny|sameorigin)\s*(?:,|$)/i.exec(headers.get("x-frame-options") ?? "")?.[1];
  headers.delete("x-frame-options");
  let named = false;
  // One header can hold several policies, a comma between them, and all of them count.
  const policies = (headers.get("content-security-policy") ?? "").split(",").map((policy) =>
    policy
      .split(";")
      .map((directive) => {
        const ancestors = /^\s*frame-ancestors(\s.*)?$/i.exec(directive);
        if (!ancestors) return directive.trim();
        named = true;
        const others = (ancestors[1] ?? "").replace(/'none'/gi, " ").trim();
        return `frame-ancestors ${others ? `${others} ` : ""}${ours}`;
      })
      .filter(Boolean)
      .join("; "),
  );
  // A browser that finds frame-ancestors looks at nothing else.
  if (!named && option) {
    const own = option.toLowerCase() === "sameorigin" ? "'self' " : "";
    policies[0] = [policies[0], `frame-ancestors ${own}${ours}`].filter(Boolean).join("; ");
  }
  if (named || option) headers.set("content-security-policy", policies.join(", "));
}

/** One proxied request, start to finish. */
export async function proxyRequest(options: ProxyOptions): Promise<Response> {
  const { url, method, headers, body } = upstreamRequest(options);
  // For the answer to begin, counted from the last the dev server was sent: a large upload takes as
  // long as it takes. The answer's body may go on for as long as the page is open.
  const giveUp = new AbortController();
  // The browser may leave at any time, and nobody is asked anything on its behalf after that.
  const { signal } = options.request;
  const left = () => giveUp.abort(new PreviewFailed(BROWSER_LEFT));
  if (signal.aborted) left();
  signal.addEventListener("abort", left, { once: true });
  const silence = () =>
    setTimeout(() => giveUp.abort(new PreviewFailed(NO_ANSWER)), options.timeoutMs ?? 30_000);
  let waiting = true;
  let timer = silence();
  let upstream: Response;
  try {
    upstream = await ask(url, {
      method,
      headers,
      body,
      signal: giveUp.signal,
      onSent() {
        clearTimeout(timer);
        if (waiting) timer = silence();
      },
    });
  } catch (error) {
    if (error instanceof ConnectionFailed) {
      throw new PreviewUnreachable(options.target, error.cause);
    }
    if (error instanceof PreviewFailed) throw error;
    throw new PreviewFailed(error instanceof Error ? error.message : String(error), {
      cause: error,
    });
  } finally {
    waiting = false;
    clearTimeout(timer);
  }
  return downstreamResponse(upstream, {
    target: options.target,
    ...(options.prefix ? { prefix: options.prefix } : {}),
    ...(options.address ? { address: options.address } : {}),
  });
}

/** The dev server's WebSocket URL for a path: what HMR connects to (spec §5.6 "WS passthrough"). */
export function upstreamWebSocketUrl(target: ProxyTarget, path: string): string {
  return `ws://${hostOf(target)}:${target.port}${path.startsWith("/") ? path : `/${path}`}`;
}
