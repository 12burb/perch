/**
 * Where a git URL goes, read the same way on both ends of the runner protocol (ADR-0171, ADR-0200):
 * the api asks whether a connection's token may go there, and the runner whether the push that is
 * about to happen does. Two readings of one URL are how a token ends up on another host.
 */

export type RemoteOrigin = {
  scheme: "https" | "http" | "ssh";
  /** Lowercased, with a port only where it is not the scheme's default. */
  host: string;
};

const DEFAULT_PORT: Record<RemoteOrigin["scheme"], string> = {
  https: "443",
  http: "80",
  ssh: "22",
};

/** One spelling for a host: lower case, no root dot, no port that goes without saying. */
function normalizeHost(scheme: RemoteOrigin["scheme"], hostname: string, port: string): string {
  const name = hostname.toLowerCase().replace(/\.$/, "");
  return port && port !== DEFAULT_PORT[scheme] ? `${name}:${port}` : name;
}

/**
 * Where a git URL goes: `https://…`, `http://…`, `ssh://…`, or scp's `[user@]host:path`. Anything
 * else — a local path, `file://`, `ext::…`, a remote helper — is null: nothing to give a
 * credential to. So is a host that this reading and git's (or curl's) could take for two different
 * ones: a backslash, a second `@`, an escaped or non-ASCII character in it.
 */
export function remoteOrigin(url: string): RemoteOrigin | null {
  const text = url.trim();
  const absolute = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]*)/i.exec(text);
  if (absolute) {
    const scheme = (absolute[1] ?? "").toLowerCase();
    if (scheme !== "https" && scheme !== "http" && scheme !== "ssh") return null;
    const [host = "", ...user] = (absolute[2] ?? "").split("@").reverse();
    if (user.length > 1 || !/^(?:\[[0-9a-f:.]+\]|[a-z0-9._-]+)(?::\d*)?$/i.test(host)) return null;
    if (/[^\x21-\x7e]|\\/.test(user[0] ?? "")) return null;
    let parsed: URL;
    try {
      parsed = new URL(text);
    } catch {
      return null;
    }
    if (!parsed.hostname) return null;
    return { scheme, host: normalizeHost(scheme, parsed.hostname, parsed.port) };
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) return null;
  // scp-like: no scheme, a host before the first colon, and not `C:\…` or `::` (a remote helper).
  const scp = /^(?:[^@/:\s\\]+@)?([a-z0-9._-]+):(?!:)/i.exec(text);
  if (scp?.[1] && scp[1].length > 1) {
    return { scheme: "ssh", host: normalizeHost("ssh", scp[1], "") };
  }
  return null;
}

export function originText(origin: RemoteOrigin): string {
  return `${origin.scheme}://${origin.host}`;
}

/** The host without its port. */
export function hostnameOf(origin: RemoteOrigin): string {
  return origin.host.replace(/^\[([^\]]+)\](?::\d+)?$/, "$1").replace(/:\d+$/, "");
}

/** Exactly the same place: scheme, host and port. */
export function sameOrigin(a: RemoteOrigin, b: RemoteOrigin): boolean {
  return a.scheme === b.scheme && a.host === b.host;
}

/**
 * The same host, by whichever way in: the port tells two servers apart only within one scheme, and
 * a repository's ssh and https URLs are the same repository.
 */
export function sameHost(a: RemoteOrigin, b: RemoteOrigin): boolean {
  return a.scheme === b.scheme ? a.host === b.host : hostnameOf(a) === hostnameOf(b);
}
