/**
 * The preview proxy (spec §5.6, §7.1 `GET /p/{ws}/{port}/*`; task 1.18).
 *
 * Two doors to the same room, and neither is on Perch's own origin, where a previewed page could do
 * whatever the person looking at it can. **Path mode** is `/p/{ws}/{port}/…` on a listener of its own
 * (`preview-app.ts`, ADR-0197) and works with no DNS at all. **Wildcard mode** is
 * `<port>--<workspace>.<PERCH_PREVIEW_DOMAIN>`, matched on the Host header before anything else is
 * routed, which gives the dev server an origin of its own — its cookies, its storage, its service
 * worker.
 *
 * Getting in takes either a Perch session that belongs to the workspace or a share token for that
 * exact port (§5.6: expiring, revocable, and never with the inspector). Everything else is passed
 * through as-is, HMR's WebSocket included, because a dev server is not ours to reinterpret.
 *
 * Outside the OpenAPI document on purpose: the contract here is the dev server's, not Perch's.
 */
import type { Workspace } from "@perch/db";
import { inspectorClient } from "@perch/inspector";
import {
  INSPECTOR_PATH,
  type PreviewTarget,
  type PreviewTicket,
  PreviewUnreachable,
  type ProxyTarget,
  parsePreviewHost,
  parsePreviewPath,
  proxyRequest,
  SHARE_COOKIE,
  SHARE_QUERY,
  TICKET_COOKIE,
  TICKET_PATH,
  TICKET_QUERY,
  upstreamWebSocketUrl,
  verifyPreviewTicket,
  withInspector,
} from "@perch/preview";
import type { Context, Hono, MiddlewareHandler } from "hono";
import { getCookie } from "hono/cookie";
import type { WSContext } from "hono/ws";
import { authenticate } from "../auth/middleware.ts";
import { tokenAllows } from "../auth/token-gate.ts";
import type { AppEnv, Deps } from "../context.ts";
import { PerchError } from "../errors.ts";
import { mayStayQuiet } from "../idle.ts";
import { findMembership } from "../repos/workspaces.ts";
import {
  type TunnelSocket,
  type TunnelTarget,
  tunnelRequest,
  tunnelSocket,
} from "../services/preview-tunnel.ts";
import { credentialOf, type OpenedBy, previewsOff } from "../services/previews.ts";
import type { WsServer } from "../ws/server.ts";

/**
 * Whether this request is for a preview hostname rather than for Perch. The framing and isolation
 * headers Perch sets for itself (X-Frame-Options, COOP/COEP) would keep a preview out of the Preview
 * tab's own iframe, and they are not the dev server's to inherit anyway (spec §5.6 relaxes them for
 * previews); the shell skips them here.
 */
export function isPreviewRequest(
  host: string | null | undefined,
  previewDomain: string | null | undefined,
): boolean {
  return parsePreviewHost(host, previewDomain) !== null;
}

/** What a resolved preview request carries into the proxy. */
type Resolved = {
  workspace: Workspace;
  /** Where the dev server is, when the api can reach it; absent on the tunnel lane (task 1.19). */
  target?: ProxyTarget;
  /** The runner to tunnel through, when the api cannot reach the port itself. */
  tunnel?: TunnelTarget;
  port: number;
  path: string;
  prefix?: string;
  /** Whose right this was opened with, for what stays open after the answer. */
  by: OpenedBy;
  /**
   * Whether the inspector may be injected into this page (spec §5.6): a member looking at their own
   * workspace's preview, never a share link.
   */
  inspectable: boolean;
  /** Set when a share token or a member's ticket arrived on the query and should become a cookie. */
  keepShare?: KeepShare;
};

type KeepShare = { name: string; token: string; expiresAt: Date };

/** One preview request, whichever door it came through. */
type Door = (
  c: Context<AppEnv>,
  next: () => Promise<void>,
  target: PreviewTarget,
) => Promise<Response | undefined>;

function previewDoor(deps: Deps, wsServer?: WsServer): Door {
  const resolved = new WeakMap<Request, Resolved>();

  /** HMR and anything else the dev server speaks over a socket (spec §5.6 "WS passthrough"). */
  const upgrade = wsServer?.upgradeWebSocket((c: Context<AppEnv>) => {
    const found = resolved.get(c.req.raw);
    const log = c.get("log");
    let upstream: WebSocket | null = null;
    let tunnelled: TunnelSocket | null = null;
    let left = false;
    let letGo = () => {};
    const backlog: (string | ArrayBuffer)[] = [];
    return {
      onOpen(_evt, ws: WSContext<unknown>) {
        if (!found) {
          ws.close(1011, "no preview target");
          return;
        }
        letGo = deps.previews.hold(found.by, () =>
          ws.close(1008, "this preview is no longer yours to open"),
        );
        if (found.tunnel) {
          // A laptop's port is reached back through the socket it opened (task 1.19).
          const target = found.tunnel;
          tunnelSocket(target, c.req.raw, found.path)
            .then(async (socket) => {
              // The browser may have gone while the runner was opening it.
              if (left) {
                socket.ready.catch(() => {});
                socket.close();
                return;
              }
              tunnelled = socket;
              await socket.ready;
              socket.onMessage((frame) => {
                if (ws.readyState === 1) ws.send(frame as string);
              });
              socket.onClose((code, reason) => {
                if (ws.readyState === 1) ws.close(closeCode(code), reason || undefined);
              });
              for (const frame of backlog.splice(0)) socket.send(frame as string);
            })
            .catch((error: unknown) => {
              log.debug({ err: error, port: target.port }, "preview tunnel socket failed");
              if (ws.readyState === 1) ws.close(1011, "the dev server's socket failed");
            });
          return;
        }
        const direct = found.target as ProxyTarget;
        // Sec-WebSocket-Protocol matters to Vite: its HMR client asks for "vite-hmr".
        const protocols = c.req.header("sec-websocket-protocol");
        const url = upstreamWebSocketUrl(direct, found.path);
        const socket = protocols
          ? new WebSocket(
              url,
              protocols.split(",").map((p) => p.trim()),
            )
          : new WebSocket(url);
        socket.binaryType = "arraybuffer";
        upstream = socket;
        socket.addEventListener("open", () => {
          for (const frame of backlog.splice(0)) socket.send(frame);
        });
        socket.addEventListener("message", (event: MessageEvent) => {
          if (ws.readyState !== 1) return;
          ws.send(event.data as string | ArrayBuffer);
        });
        socket.addEventListener("close", (event: CloseEvent) => {
          if (ws.readyState === 1) ws.close(closeCode(event.code), event.reason || undefined);
        });
        socket.addEventListener("error", () => {
          log.debug({ port: direct.port }, "preview socket failed");
          if (ws.readyState === 1) ws.close(1011, "the dev server's socket failed");
        });
      },
      onMessage(evt) {
        const frame = evt.data as string | ArrayBuffer;
        if (found?.tunnel) {
          if (tunnelled) tunnelled.send(frame as string);
          else backlog.push(frame);
          return;
        }
        if (!upstream || upstream.readyState === WebSocket.CONNECTING) {
          backlog.push(frame);
          return;
        }
        if (upstream.readyState === WebSocket.OPEN) upstream.send(frame);
      },
      onClose() {
        left = true;
        letGo();
        upstream?.close();
        tunnelled?.close();
      },
    };
  });

  /**
   * Resolves the workspace and checks the caller. Shared by both doors, because the only difference
   * between them is how the URL spells the workspace and the port. Somebody who is not let in is told
   * the same whether there is such a workspace or not.
   */
  async function enter(
    c: Context<AppEnv>,
    target: PreviewTarget,
  ): Promise<{ workspace: Workspace; admission: Admission | { signIn: string } }> {
    const workspace = await deps.previews.workspaceOf(target.workspace);
    const admission = workspace && (await admitted(c, deps, workspace, target.port));
    if (!workspace || !admission) throw PerchError.notFound("preview");
    return { workspace, admission };
  }

  /** Finds the port for somebody who is let in. */
  function resolve(target: PreviewTarget, workspace: Workspace, admission: Admission): Resolved {
    const { by } = admission;
    const reach = deps.previews.reach(workspace.id, target.port);
    const out: Resolved = {
      workspace,
      ...(reach.kind === "direct"
        ? { target: { host: reach.host, port: reach.port } }
        : {
            tunnel: {
              link: reach.link,
              port: reach.port,
              workspaceId: workspace.id,
              userId: by.userId,
            },
          }),
      port: reach.port,
      path: target.path,
      by,
      inspectable: admission.member,
    };
    const prefix = prefixOf(target);
    if (prefix) out.prefix = prefix;
    if (admission.keepShare) out.keepShare = admission.keepShare;
    return out;
  }

  /**
   * An answer that may go on for as long as the page is open, an event stream say, is as open a door
   * as a socket. One whose length the dev server stated ends by itself.
   */
  function held(answer: Response, method: string, by: OpenedBy): Response {
    if (!answer.body || method === "HEAD" || answer.headers.has("content-length")) return answer;
    const reader = answer.body.getReader();
    const letGo = deps.previews.hold(by, () => {
      reader.cancel().catch(() => {});
    });
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (!done) return controller.enqueue(value);
          letGo();
          controller.close();
        } catch (error) {
          letGo();
          controller.error(error);
        }
      },
      cancel(reason) {
        letGo();
        return reader.cancel(reason);
      },
    });
    return new Response(body, {
      status: answer.status,
      statusText: answer.statusText,
      headers: answer.headers,
    });
  }

  /** How far a preview's cookie goes, and whether it has to survive a frame on another site. */
  function cookieReach(c: Context<AppEnv>, prefix: string | undefined): CookieReach {
    // On a preview hostname the whole host is one preview.
    if (!prefix) {
      const secure = isHttps(c.req.url);
      return { path: "/", secure, crossSite: secure, partitioned: false };
    }
    // In path mode the scheme is the one browsers use, which a proxy in front has already ended. On
    // Perch's own host the frame is same-site whatever the port; on another it may not be, since two
    // names under a tunnel provider's domain are two sites.
    const origin = deps.previews.origin ?? c.req.url;
    const secure = isHttps(origin);
    const crossSite = secure && new URL(origin).hostname !== new URL(deps.env.publicUrl).hostname;
    return { path: prefix, secure, crossSite, partitioned: crossSite };
  }

  /**
   * The share token or the ticket arrived on the URL; from here on it is a cookie, so the dev
   * server's own links work without it trailing through every address bar. The response is the
   * proxy's own, so the cookie is set on it rather than on the context.
   */
  function remember(
    answer: Response,
    c: Context<AppEnv>,
    keep: KeepShare | undefined,
    prefix: string | undefined,
  ): void {
    if (keep) answer.headers.append("set-cookie", previewCookie(keep, cookieReach(c, prefix)));
  }

  /** One preview request: a socket upgrade, or a proxied round trip. */
  return async (c, next, target) => {
    const { workspace, admission } = await enter(c, target);
    if ("signIn" in admission) {
      c.header("cache-control", "no-store");
      return c.redirect(admission.signIn, 302);
    }
    const asked = target.path.split("?")[0];
    // A Preview tab that is still open, with a newer ticket (ADR-0197). Whether the runner is there
    // just now has nothing to do with it.
    if (asked === TICKET_PATH) {
      const answer = new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
      remember(answer, c, admission.keepShare, prefixOf(target));
      return answer;
    }
    const found = resolve(target, workspace, admission);
    // The inspector's own script, on the preview's origin so nothing about it is cross-origin. It
    // is served from here rather than from the dev server, which has never heard of it.
    if (asked === INSPECTOR_PATH) {
      if (!found.inspectable) throw PerchError.forbidden("a shared preview carries no inspector");
      const nonce = new URL(c.req.url).searchParams.get("nonce") ?? "";
      return new Response(inspectorClient(nonce, new URL(deps.env.publicUrl).origin), {
        headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" },
      });
    }
    if (isUpgrade(c)) {
      if (!upgrade) throw PerchError.conflict("this instance cannot proxy preview sockets");
      resolved.set(c.req.raw, found);
      return upgrade(c, next) as Promise<Response | undefined>;
    }
    // The dev server answers when it is ready, and an event stream when it has something to say.
    mayStayQuiet(c);
    try {
      const proxied = found.tunnel
        ? await tunnelRequest(found.tunnel, c.req.raw, found.path, found.prefix)
        : await proxyRequest({
            target: found.target as ProxyTarget,
            path: found.path,
            request: c.req.raw,
            ...(found.prefix ? { prefix: found.prefix } : {}),
          });
      const live = held(proxied, c.req.method, found.by);
      // §5.6: injected only for an authenticated preview-pane request, and never into a share.
      const answer = found.inspectable
        ? await withInspector(live, {
            nonce: crypto.randomUUID(),
            scriptUrl: `${found.prefix ?? ""}${INSPECTOR_PATH}`,
          })
        : live;
      remember(answer, c, found.keepShare, found.prefix);
      return answer;
    } catch (error) {
      if (error instanceof PreviewUnreachable) {
        throw PerchError.conflict(`nothing is listening on port ${found.port} yet`, {
          port: found.port,
        });
      }
      throw error;
    }
  };
}

/**
 * Previews on Perch's own listener: those with a hostname each, and for the rest only the way to
 * where they are.
 */
export function registerPreview(app: Hono<AppEnv>, deps: Deps, wsServer?: WsServer): void {
  // Wildcard mode is decided on the Host header, so it has to run before any path routing: a
  // preview hostname's "/" is the dev server's "/", not Perch's.
  if (deps.env.previewDomain) {
    const handle = previewDoor(deps, wsServer);
    const byHost: MiddlewareHandler<AppEnv> = async (c, next) => {
      const url = new URL(c.req.url);
      const target = parsePreviewHost(
        c.req.header("host"),
        deps.env.previewDomain,
        url.pathname,
        url.search,
      );
      if (!target) return next();
      await authenticate(deps)(c, async () => {});
      return handle(c, next, target);
    };
    app.use("*", byHost);
  }

  // Path mode was here once, and links to it are still about (ADR-0197). Somebody opening one is
  // sent on. A page fetching one is refused: whatever it got would be on Perch's own origin.
  app.all("/p/*", async (c) => {
    const url = new URL(c.req.url);
    const target = parsePreviewPath(url.pathname, url.search);
    if (!target) throw PerchError.notFound("preview");
    c.header("cache-control", "no-store");
    if (c.req.method === "GET" && c.req.header("service-worker") === "script") {
      c.header("content-type", "text/javascript; charset=utf-8");
      c.header("service-worker-allowed", "/");
      return c.body(LEAVING_WORKER);
    }
    if (!isNavigation(c)) {
      throw PerchError.forbidden("previews are not served on Perch's own address", {
        reason: "preview_origin",
      });
    }
    const moved = await deps.previews.movedTo(target);
    if (moved) return c.redirect(moved, 302);
    throw deps.env.previewDomain ? PerchError.notFound("preview") : previewsOff();
  });
}

/** Path mode's previews, for the listener that serves them and nothing else (`preview-app.ts`). */
export function registerPathPreviews(app: Hono<AppEnv>, deps: Deps, wsServer?: WsServer): void {
  const handle = previewDoor(deps, wsServer);
  const byPath: MiddlewareHandler<AppEnv> = async (c, next) => {
    // Closed until somebody says where it is: this listener cannot tell that it is not on Perch's
    // own origin.
    if (!deps.previews.origin) throw previewsOff();
    const url = new URL(c.req.url);
    const target = parsePreviewPath(url.pathname, url.search);
    if (!target) throw PerchError.notFound("preview");
    // Everything a preview serves is inside its own directory. Its address without the last slash is
    // in the one above, which a workspace's previews share: a script served there could be a service
    // worker over all of them, and a browser takes none from a redirect. Relative links want the
    // slash too. A socket has no directory, and nothing follows a redirect to open one.
    if (/^\/p\/[^/]+\/[^/]+$/.test(url.pathname) && !isUpgrade(c)) {
      c.header("cache-control", "no-store");
      return c.redirect(`${target.prefix}/${url.search}`, 308);
    }
    // Perch's session cookie does reach another port of its host. It says that a member is looking,
    // and that is all it does here: this listener has nothing else to do as them.
    await authenticate(deps)(c, async () => {});
    return handle(c, next, target);
  };
  app.all("/p/:ws/:port", byPath);
  app.all("/p/:ws/:port/*", byPath);
}

/**
 * What a service worker's update check is given at an old preview address. A page previewed while
 * path mode was on Perch's origin may have left a worker there, which would go on answering for
 * these addresses, or for all of Perch. This version of it takes itself away.
 */
const LEAVING_WORKER = `self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.registration.unregister()));
`;

/** In path mode, what the dev server's own paths are under. */
function prefixOf(target: PreviewTarget): string | undefined {
  return target.mode === "path" ? `/p/${target.workspace}/${target.port}` : undefined;
}

/** A socket being opened: HMR's, or the app's own. */
function isUpgrade(c: Context<AppEnv>): boolean {
  return c.req.header("upgrade")?.toLowerCase() === "websocket";
}

/** Somebody opening an address, rather than a page fetching one. Older browsers do not say. */
function isNavigation(c: Context<AppEnv>): boolean {
  if (c.req.method !== "GET" && c.req.method !== "HEAD") return false;
  if (c.req.header("upgrade")) return false;
  const mode = c.req.header("sec-fetch-mode");
  return mode === undefined || mode === "navigate";
}

/** Who got in, and what to remember them by: the user the request then acts as (§7.6). */
type Admission = {
  by: OpenedBy;
  /** True for a member of the workspace; false for the holder of a share link (spec §5.6). */
  member: boolean;
  keepShare?: KeepShare;
};

/**
 * Whether this caller may open this port: a member of the workspace, or the holder of a live share
 * for that port. A share arrives on the query string once and becomes a cookie, so the dev server's
 * own links keep working without the token trailing through every URL. One that is for members sends a
 * browser that is not known to be one's to sign in, which is on Perch's own address.
 */
async function admitted(
  c: Context<AppEnv>,
  deps: Deps,
  workspace: Workspace,
  port: number,
): Promise<Admission | { signIn: string } | null> {
  const user = c.get("user");
  const credential = c.get("credential");
  // An api token gets in as its owner only with the read scope and, if bound, in its own workspace.
  if (user && credential && tokenAllows(c, "read", workspace.id)) {
    const membership = await findMembership(deps.db.db, workspace.id, user.id);
    // Asked of its own row: the cookie of a session that was signed out reads as good for a few
    // minutes more (ADR-0199), and here it may stand in front of a share that is.
    if (membership && (await deps.credentials.alive(credential))) {
      return { by: { workspaceId: workspace.id, userId: user.id, credential }, member: true };
    }
  }
  const url = new URL(c.req.url);

  // A member's ticket (ADR-0084): the preview has an origin of its own — which is the point — and on
  // a host of its own Perch's session cookie does not reach it, so the tab that opened the preview
  // brought a short-lived ticket of its own. The one that lasts longer goes first: a page that
  // reloads itself still has the one it was opened with on its address, and by then the tab may have
  // handed over a newer one, which is not to be replaced by it.
  const tickets: { token: string; brought: boolean; claims: PreviewTicket }[] = [];
  for (const [token, brought] of [
    [url.searchParams.get(TICKET_QUERY), true],
    [getCookie(c, TICKET_COOKIE), false],
  ] as const) {
    const claims = token ? await verifyPreviewTicket(deps.env.sessionSecret, token) : null;
    if (!token || claims?.ws !== workspace.id || claims.port !== port) continue;
    tickets.push({ token, brought, claims });
  }
  tickets.sort((a, b) => b.claims.exp - a.claims.exp);
  for (const { token, brought, claims } of tickets) {
    const mintedFor = credentialOf(claims);
    const membership = await findMembership(deps.db.db, workspace.id, claims.user);
    if (!membership || !(await deps.credentials.alive(mintedFor))) continue;
    return {
      by: { workspaceId: workspace.id, userId: claims.user, credential: mintedFor },
      member: true,
      ...(brought
        ? { keepShare: { name: TICKET_COOKIE, token, expiresAt: new Date(claims.exp) } }
        : {}),
    };
  }

  const fromQuery = url.searchParams.get(SHARE_QUERY) ?? "";
  const token = fromQuery || getCookie(c, SHARE_COOKIE) || "";
  const known = await deps.previews.shareFor(token, { workspaceId: workspace.id, port });
  if (!known) return null;
  // Whoever has a link of this workspace's knows that there is one, and may know what became of it.
  if (!known.opens) {
    throw PerchError.forbidden("this link does not open this preview, or no longer does", { port });
  }
  const { share } = known;
  if (!share.public) {
    if (!isNavigation(c)) {
      throw PerchError.forbidden("this link is for members of its workspace", { port });
    }
    const { origin } = new URL(deps.env.publicUrl);
    return { signIn: `${origin}/api/preview-shares/${share.id}/open` };
  }
  return {
    // A shared preview acts for whoever shared it: that is whose runner it is.
    by: { workspaceId: workspace.id, userId: share.createdBy, share },
    member: false,
    ...(fromQuery ? { keepShare: { name: SHARE_COOKIE, token, expiresAt: share.expiresAt } } : {}),
  };
}

function isHttps(url: string): boolean {
  return new URL(url).protocol === "https:";
}

type CookieReach = { path: string; secure: boolean; crossSite: boolean; partitioned: boolean };

/**
 * A preview cookie — a share's or a member's ticket — scoped to the preview it was opened on. Path
 * mode's previews share an origin, so there the path is what keeps two of them apart.
 *
 * The Preview tab frames the preview, so on another site the cookie must survive a third-party
 * context: `SameSite=None; Secure`, and `Partitioned` where path mode has a host of its own, for the
 * browsers that take nothing else there. Plain HTTP cannot have that (a browser drops `None` without
 * `Secure`), so it gets `Lax`, which is enough when the preview is under the same registrable domain
 * as Perch — the layout §8's Caddyfile assumes, and the one the docs recommend.
 */
function previewCookie(keep: KeepShare, reach: CookieReach): string {
  return [
    `${keep.name}=${keep.token}`,
    `Path=${reach.path}`,
    "HttpOnly",
    reach.crossSite ? "SameSite=None" : "SameSite=Lax",
    `Expires=${keep.expiresAt.toUTCString()}`,
    ...(reach.secure ? ["Secure"] : []),
    ...(reach.partitioned ? ["Partitioned"] : []),
  ].join("; ");
}

/** 1005 and 1006 are "no code was given" and may not be sent back on the wire. */
function closeCode(code: number): number {
  return code === 1005 || code === 1006 || code < 1000 ? 1000 : code;
}
