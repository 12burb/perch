/**
 * Putting the inspector into a previewed page (spec §5.6 "injected by the proxy only for
 * authenticated preview-pane requests (nonce-bound; ~15 KB script before </head>; origin-checked
 * postMessage)"; task 2.16).
 *
 * Three rules, all of them here rather than at the call site so that no route can get them wrong:
 * only HTML is touched, only a page that came with a ticket is touched, and a share link is never
 * touched — §5.6 says a shared preview is the dev server's page and nothing else.
 */

/** The path the client is served from, on the preview's own origin so nothing is cross-origin. */
export const INSPECTOR_PATH = "/__perch/inspector.js";

export type InjectOptions = {
  /** The per-response nonce the client signs its messages with. */
  nonce: string;
  /** Where the client script lives, as this page should ask for it. */
  scriptUrl: string;
  /** The page's own origin, as the browser has it: a policy names a script by its whole address. */
  origin: string;
};

/** Whether this response is a page rather than an asset, an API answer, or a stream. */
export function isHtml(response: Response): boolean {
  const type = response.headers.get("content-type") ?? "";
  return type.split(";")[0]?.trim().toLowerCase() === "text/html";
}

function scriptTag(options: InjectOptions): string {
  return (
    `<script data-perch-inspector="${options.nonce}" ` +
    `src="${options.scriptUrl}?nonce=${encodeURIComponent(options.nonce)}" defer nonce="${options.nonce}"></script>`
  );
}

const ATTRIBUTES = `(?:[^>"']|"[^"]*"|'[^']*')*`;
const HEAD_ENDS = /^<\/head\s*>/i;
const BODY_BEGINS = new RegExp(`^<body(?![^\\s/>])${ATTRIBUTES}>`, "i");
/** What is in one of these is text, whatever it looks like. */
const TEXT_BEGINS = new RegExp(`^<(script|style|title|textarea)(?![^\\s/>])${ATTRIBUTES}>`, "i");
const TELLING = ["<!--", "</head", "<body", "<script", "<style", "<title", "<textarea"];
/** The most a page is kept waiting for a tag to end, and the longest end of a text. */
const LONGEST_TAG = 64 * 1024;
const LONGEST_END = "</textarea>".length;

/**
 * Puts the tag in a page while it arrives: before `</head>`, and at the top of `<body>` in a page that
 * has a body and never closed its head. A document with neither is not a page the inspector can attach
 * to, and stays as it was. Every byte is looked at as one character, whatever the page is encoded in,
 * and handed on as the byte it was; only a tag that has begun and not ended waits for the next piece.
 */
class Inserter {
  #held = "";
  /** The end of the comment or the text this is in the middle of. */
  #until: RegExp | null = null;
  #done = false;

  constructor(private readonly tag: string) {}

  push(piece: Uint8Array): Uint8Array {
    if (this.#done) return piece;
    const text = this.#held + Buffer.from(piece).toString("latin1");
    this.#held = "";
    let at = 0;
    for (;;) {
      if (this.#until) {
        const end = this.#until.exec(text.slice(at));
        if (!end) return this.#hold(text, Math.max(at, text.length - LONGEST_END));
        at += end.index + end[0].length;
        this.#until = null;
      }
      at = text.indexOf("<", at);
      if (at < 0) return bytes(text);
      const rest = text.slice(at, at + LONGEST_TAG);
      const body = BODY_BEGINS.exec(rest);
      if (body || HEAD_ENDS.test(rest)) {
        this.#done = true;
        const here = at + (body?.[0].length ?? 0);
        return bytes(`${text.slice(0, here)}${this.tag}${text.slice(here)}`);
      }
      const begun = TEXT_BEGINS.exec(rest);
      if (rest.startsWith("<!--")) {
        this.#until = /-->/;
        at += 4;
      } else if (begun) {
        this.#until = new RegExp(`</${begun[1]}`, "i");
        at += begun[0].length;
      } else if (rest.length < LONGEST_TAG && mayBecomeTelling(rest)) {
        return this.#hold(text, at);
      } else at += 1;
    }
  }

  /** What was still waiting when the page ended. */
  end(): Uint8Array {
    return bytes(this.#held);
  }

  #hold(text: string, from: number): Uint8Array {
    this.#held = text.slice(from);
    return bytes(text.slice(0, from));
  }
}

/** Whether this could still turn into one of the tags that matter, given the rest of it. */
function mayBecomeTelling(rest: string): boolean {
  const seen = rest.slice(0, LONGEST_END).toLowerCase();
  return TELLING.some((tag) =>
    seen.length < tag.length
      ? tag.startsWith(seen)
      : /^[\s/]?$/.test(seen.charAt(tag.length)) && seen.startsWith(tag),
  );
}

function bytes(text: string): Uint8Array {
  return Buffer.from(text, "latin1");
}

/** The page with the script tag in it, once; or as it was, when there is nowhere to put it. */
export function injectInspector(html: string, options: InjectOptions): string {
  if (html.includes(`data-perch-inspector="${options.nonce}"`)) return html;
  const inserter = new Inserter(scriptTag(options));
  return Buffer.concat([inserter.push(Buffer.from(html)), inserter.end()]).toString();
}

/**
 * The response with the client in it, or the response as it was. The page goes on as it arrives, so a
 * loading state is seen for as long as it lasts, and in the encoding it came in.
 */
export async function withInspector(response: Response, options: InjectOptions): Promise<Response> {
  if (!isHtml(response) || !response.body) return response;
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  // The nonce is this answer's. A copy the browser kept, or was told is still good, would have an old
  // one, and the client in it would be one the pane has already let go of.
  headers.delete("etag");
  headers.delete("last-modified");
  headers.set("cache-control", "no-store");
  // The dev server's CSP, if it has one, has never heard of this script; it is named there rather than
  // the rule being dropped (§5.6 "CSP relaxed only for the injected script").
  const csp = headers.get("content-security-policy");
  if (csp) headers.set("content-security-policy", allowScript(csp, options));
  const reader = response.body.getReader();
  const inserter = new Inserter(scriptTag(options));
  const page = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        for (;;) {
          const { done, value } = await reader.read();
          const next = done ? inserter.end() : inserter.push(value);
          if (next.byteLength > 0) controller.enqueue(next);
          if (done) return controller.close();
          if (next.byteLength > 0) return;
        }
      },
      cancel: (reason) => reader.cancel(reason),
    },
    { highWaterMark: 0 },
  );
  return new Response(page, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/** A source that has a browser take no notice of 'unsafe-inline'. */
const STRICT = /^'(nonce-|sha(256|384|512)-|strict-dynamic')/i;

/**
 * A policy that lets this one script in and everything it let in before. A header can carry several,
 * and a browser wants every one of them kept.
 */
export function allowScript(policies: string, options: InjectOptions): string {
  return policies
    .split(",")
    .map((policy) => allowIn(policy, options))
    .join(", ");
}

function allowIn(policy: string, { nonce, origin, scriptUrl }: InjectOptions): string {
  const directives = policy
    .split(";")
    .map((one) => one.trim().split(/\s+/))
    .filter(([name]) => name);
  // What a `<script>` goes by: the first of these the policy has, and the first of that name.
  const rule = ["script-src-elem", "script-src", "default-src"]
    .map((name) => directives.find((one) => one[0]?.toLowerCase() === name))
    .find((one) => one);
  if (!rule) return policy.trim();
  const sources = rule.slice(1);
  // A nonce would switch 'unsafe-inline' off, and with it every inline script of the page's own.
  const inline =
    sources.some((one) => one.toLowerCase() === "'unsafe-inline'") &&
    !sources.some((one) => STRICT.test(one));
  const ours = inline ? `${origin}${scriptUrl}` : `'nonce-${nonce}'`;
  // What everything else goes by stays as it was; scripts get a rule of their own.
  if (rule[0]?.toLowerCase() === "default-src") directives.push(["script-src", ...sources, ours]);
  else rule.push(ours);
  return directives.map((one) => one.join(" ")).join("; ");
}
