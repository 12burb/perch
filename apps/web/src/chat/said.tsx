/**
 * The words of a message (spec §5.2 "Markdown, code blocks with Open in IDE"): the same renderer a
 * README gets, with the mentions in it drawn as names and its links held to what a chat may link to.
 *
 * The parser is a chunk of its own and most messages are a plain sentence, so it is loaded when the
 * first one arrives that has anything to parse. Until then, and if it never comes, a message is the
 * characters it was written with.
 */
import "@perch/ui/i18n/chat";
import { parseFenceInfo } from "@perch/events/code-blocks";
import { t } from "@perch/ui";
// With the page and not with the parser: a stylesheet that is asked for as Perch goes away is an error
// that nobody can catch.
import "../code/markdown.css";
import { type ReactNode, useEffect, useMemo, useSyncExternalStore } from "react";
import type { Destination } from "../code/markdown.tsx";
import { AppLink } from "../components/app-link.tsx";
import { internalHref } from "./cards.ts";

type Renderer = Pick<typeof import("../code/markdown.tsx"), "renderMessage">;

let renderer: Renderer | null = null;
let asked = false;
const waiting = new Set<() => void>();

function loadRenderer(): void {
  if (asked) return;
  asked = true;
  import("../code/markdown.tsx").then(
    (module) => {
      renderer = module;
      for (const ready of waiting) ready();
    },
    () => {
      // Offline, or a new version is out: the next message with something to parse asks again.
      asked = false;
    },
  );
}

function subscribe(ready: () => void): () => void {
  waiting.add(ready);
  return () => waiting.delete(ready);
}

function useRenderer(wanted: boolean): Renderer | null {
  const loaded = useSyncExternalStore(
    subscribe,
    () => renderer,
    () => renderer,
  );
  useEffect(() => {
    if (wanted) loadRenderer();
  }, [wanted]);
  return wanted ? loaded : null;
}

/** `<@handle>` and `<#name>` split out of a line so they can be drawn as what they are. */
export function splitMentions(
  text: string,
): { kind: "text" | "user" | "channel"; value: string }[] {
  const out: { kind: "text" | "user" | "channel"; value: string }[] = [];
  const pattern = /<([@#])([a-z0-9._-]{1,64})>/gi;
  let at = 0;
  for (const match of text.matchAll(pattern)) {
    const index = match.index ?? 0;
    if (index > at) out.push({ kind: "text", value: text.slice(at, index) });
    out.push({ kind: match[1] === "@" ? "user" : "channel", value: match[2] ?? "" });
    at = index + match[0].length;
  }
  if (at < text.length) out.push({ kind: "text", value: text.slice(at) });
  return out;
}

/** A message the way a line of text has room for it: mentions as names, and no line breaks. */
export function plainly(text: string): string {
  return splitMentions(text)
    .map(({ kind, value }) => (kind === "text" ? value : `${kind === "user" ? "@" : "#"}${value}`))
    .join("")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Whether there is anything in it that Markdown would draw differently. It may say yes to a message
 * that turns out to be plain, and never no to one that is not.
 */
export function hasMarkup(text: string): boolean {
  const words = splitMentions(text)
    .map((part) => (part.kind === "text" ? part.value : ""))
    .join("");
  return (
    /[*_~`#>|\\[\]<&@]|:\/\/|www\.|mailto:/i.test(words) ||
    /^(?: {0,3}(?:[-+]|\d{1,9}[.)])\s| {4}|\t|\s*[-=]{2,}\s*$)/m.test(words)
  );
}

/** Where a link in a message may lead: the web, a mail program, or a path in this Perch. */
export function destinationOf(raw: string): Destination | null {
  if (/^mailto:/i.test(raw)) return { href: raw, here: false };
  if (!/^https?:\/\//i.test(raw)) {
    const path = internalHref(raw);
    return path === null ? null : { href: path, here: true };
  }
  try {
    const url = new URL(raw);
    return url.origin === globalThis.location?.origin
      ? { href: `${url.pathname}${url.search}${url.hash}`, here: true }
      : { href: raw, here: false };
  } catch {
    return null;
  }
}

function Mention(props: { kind: "user" | "channel"; name: string }) {
  return (
    <span data-testid="mention" className="rounded bg-accent-soft px-1 font-medium text-accent">
      {props.kind === "user" ? "@" : "#"}
      {props.name}
    </span>
  );
}

/** Where the files a message names are: the project of the channel it was said in. */
export type CodeHome = { workspaceSlug: string; projectId: string } | null;

/**
 * Code somebody said. One that names a file of the channel's project opens there; anything else has
 * no place in the IDE to open at, and is code to read and copy.
 */
export function CodeBlock(props: {
  code: string;
  lang?: string | null | undefined;
  path?: string | null | undefined;
  home: CodeHome;
}) {
  const [, path = "", line] =
    /^(.*?)(?::(\d+))?$/.exec(props.path?.replace(/^\.\//, "") ?? "") ?? [];
  const label = path || props.lang;
  const where = new URLSearchParams({ file: path, ...(line ? { line } : {}) });
  return (
    <div className="min-w-0 rounded border border-border bg-raised">
      {label ? (
        <div className="flex items-center gap-2 border-b border-border px-2 py-0.5 text-sm text-fg-muted">
          <span className="min-w-0 truncate font-mono">{label}</span>
          {path && props.home ? (
            <AppLink
              className="ml-auto shrink-0 text-accent underline"
              href={`/${props.home.workspaceSlug}/code/${props.home.projectId}?${where}`}
              aria-label={t("chat.codeOpenFile", { path })}
            >
              {t("chat.sessionOpen")}
            </AppLink>
          ) : null}
        </div>
      ) : null}
      <pre
        // biome-ignore lint/a11y/noNoninteractiveTabindex: it scrolls sideways, and a keyboard has to be able to
        tabIndex={0}
        className="overflow-x-auto p-2 font-mono text-sm"
      >
        <code>{props.code}</code>
      </pre>
    </div>
  );
}

/** What each part of a message looks like. A line break somebody typed is one. */
const LOOK = [
  "flex min-w-0 flex-col gap-1 break-words text-md",
  "[&_p]:whitespace-pre-wrap [&_li_p]:whitespace-pre-line [&_blockquote_p]:whitespace-pre-line",
  "[&_a]:text-accent [&_a]:underline [&_a]:break-all",
  "[&_ul]:list-disc [&_ol]:list-decimal [&_ul]:pl-5 [&_ol]:pl-6",
  "[&_blockquote]:border-l-2 [&_blockquote]:border-border [&_blockquote]:pl-2 [&_blockquote]:text-fg-muted",
  "[&_:not(pre)>code]:rounded [&_:not(pre)>code]:bg-raised [&_:not(pre)>code]:px-1 [&_code]:font-mono [&_code]:text-sm",
  "[&_td]:border [&_td]:border-border [&_td]:px-2 [&_th]:border [&_th]:border-border [&_th]:px-2 [&_th]:text-left",
  "[&_hr]:border-border",
].join(" ");

export function MessageText(props: { text: string; home: CodeHome }): ReactNode {
  const { text, home } = props;
  const markup = useMemo(() => hasMarkup(text), [text]);
  const loaded = useRenderer(markup);
  const drawn = useMemo(
    () =>
      loaded?.renderMessage(text, {
        className: LOOK,
        destination: destinationOf,
        here: (href, words, key) => (
          <AppLink key={key} href={href}>
            {words}
          </AppLink>
        ),
        mention: (token, key) => (
          <Mention
            key={key}
            kind={token[1] === "@" ? "user" : "channel"}
            name={token.slice(2, -1)}
          />
        ),
        code: (code, info, key) => {
          const { lang, path } = parseFenceInfo(info);
          return <CodeBlock key={key} code={code} lang={lang} path={path} home={home} />;
        },
      }),
    [loaded, text, home],
  );
  if (drawn) return drawn;
  return (
    <p className="whitespace-pre-wrap break-words text-md">
      {splitMentions(text).map((part, i) =>
        part.kind === "text" ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: the pieces of one line have no id
          <span key={i}>{part.value}</span>
        ) : (
          // biome-ignore lint/suspicious/noArrayIndexKey: the pieces of one line have no id
          <Mention key={i} kind={part.kind} name={part.value} />
        ),
      )}
    </p>
  );
}
