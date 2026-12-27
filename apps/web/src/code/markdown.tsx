import type { SyntaxNode, Tree } from "@lezer/common";
import { GFM, type MarkdownConfig, parser } from "@lezer/markdown";
import "@perch/ui/i18n/code";
import { t } from "@perch/ui";
import { Fragment, type ReactNode, useMemo } from "react";
import { withPlainBreaks } from "./file-text.ts";
import "./markdown.css";

/**
 * Markdown (spec §5.1, §5.2) rendered from the @lezer/markdown tree straight into React elements: no
 * HTML pass-through, so neither a repository's README nor somebody's message can script the app.
 * Covers CommonMark plus GFM tables, strikethrough, and task lists; raw HTML blocks show as text.
 *
 * A file is a stranger's, so where its links lead is decided here and nowhere else. A web address
 * or a mail address goes outside, in a tab of its own; a path is a file of the project and opens in
 * the editor; `#usage` is a heading of the page. Anything else, a path out of the project included, is
 * only words. A message's links go where the chat lets them (`MessageParts.destination`).
 */

const gfm = parser.configure(GFM);

/** How far an address is looked for: longer than any that is followed by hand. */
const LONGEST_ADDRESS = 4_096;

/**
 * The address at the start of a text: up to a space, or a bracket that was opened before it, and
 * without what ends the sentence it is in.
 */
function addressAt(text: string): string | null {
  const [run = ""] = /^https?:\/\/[^\s<>]+/i.exec(text) ?? [];
  let round = 0;
  let square = 0;
  let end = 0;
  for (; end < run.length && round >= 0 && square >= 0; end += 1) {
    if (run[end] === "(") round += 1;
    else if (run[end] === ")") round -= 1;
    else if (run[end] === "[") square += 1;
    else if (run[end] === "]") square -= 1;
  }
  if (round < 0 || square < 0) end -= 1;
  const address = run.slice(0, end).replace(/[?!.,:;*_~'"]+$/, "");
  return /:\/\/[^/?#]/.test(address) ? address : null;
}

/**
 * What a chat message has besides: `<@handle>` and `<#name>`, which in a code span are the
 * characters they are, and addresses GFM does not take for one. It wants a dot in the host's name,
 * which a machine on somebody's own network does not have, and leaves out a query that follows the
 * host.
 */
const spoken: MarkdownConfig = {
  defineNodes: ["Mention"],
  parseInline: [
    {
      name: "Mention",
      before: "HTMLTag",
      parse(cx, next, pos) {
        if (next !== 60) return -1;
        const token = /^<[@#][a-z0-9._-]{1,64}>/i.exec(cx.slice(pos, Math.min(cx.end, pos + 67)));
        return token ? cx.addElement(cx.elt("Mention", pos, pos + token[0].length)) : -1;
      },
    },
    {
      name: "WebAddress",
      before: "Autolink",
      parse(cx, next, pos) {
        if (next !== 104 && next !== 72) return -1;
        if (pos > cx.offset && /\w/.test(cx.slice(pos - 1, pos))) return -1;
        const address = addressAt(cx.slice(pos, Math.min(cx.end, pos + LONGEST_ADDRESS)));
        return address ? cx.addElement(cx.elt("URL", pos, pos + address.length)) : -1;
      },
    },
  ],
};
const chat = gfm.configure(spoken);

const MARKS = new Set([
  "HeaderMark",
  "EmphasisMark",
  "CodeMark",
  "LinkMark",
  "ListMark",
  "QuoteMark",
  "TableDelimiter",
  "StrikethroughMark",
  "TaskMarker",
  "CodeInfo",
  "URL",
  "LinkTitle",
  "LinkLabel",
  "HardBreak",
]);

/** What the page around a rendered file does for it. */
export type MarkdownPlace = {
  /** The file's own path in the project, which its relative links start from. */
  path?: string;
  /** Opens a file of the project, at a line when the link names one (`src/app.ts#L42`). */
  onOpenPath?: (path: string, line?: number) => void;
  /** Draws a picture that is a file of the project. */
  image?: (path: string, alt: string) => ReactNode;
};

export type MarkdownProps = MarkdownPlace & { source: string; className?: string };

/** Where a link leads, and whether that is inside this Perch. */
export type Destination = { href: string; here: boolean };

/** What a chat message does its own way; everything else is as in a file. */
export type MessageParts = {
  mention: (token: string, key: number) => ReactNode;
  /** A fenced block, with the words after its fence. */
  code: (code: string, info: string, key: number) => ReactNode;
  /** Null for a link that is not followed: its words are shown and lead nowhere. */
  destination: (href: string) => Destination | null;
  /** How the app draws a link to a place of its own, so that following it loads no page afresh. */
  here?: (href: string, words: ReactNode, key: number) => ReactNode;
  className: string;
};

type Context = MarkdownPlace & {
  message?: MessageParts;
  key: { n: number };
  depth: number;
  /** `[label]: address`, by label: a link may be written before the line that says where it leads. */
  references: Map<string, string>;
  /** How many headings have had this name so far. */
  headings: Map<string, number>;
};

/** Quotes and lists inside each other further than this are the characters they are. */
const DEEPEST = 50;

/** Before the id of a heading, so that a file cannot name an element the app looks for. */
const HEADING = "md-";

function text(source: string, node: SyntaxNode): string {
  return source.slice(node.from, node.to);
}

function childOfType(node: SyntaxNode, type: string): SyntaxNode | null {
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.type.name === type) return child;
  }
  return null;
}

/** The named characters people write; any other name shows as it is written. */
const NAMED: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: "\u00a0",
  copy: "©",
  reg: "®",
  trade: "™",
  hellip: "…",
  mdash: "—",
  ndash: "–",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
  laquo: "«",
  raquo: "»",
  bull: "•",
  middot: "·",
  times: "×",
  divide: "÷",
  plusmn: "±",
  le: "≤",
  ge: "≥",
  ne: "≠",
  deg: "°",
  sect: "§",
  para: "¶",
  larr: "←",
  uarr: "↑",
  rarr: "→",
  darr: "↓",
  harr: "↔",
  check: "✓",
  cross: "✗",
  euro: "€",
  pound: "£",
  ensp: "\u2002",
  emsp: "\u2003",
  shy: "\u00ad",
};

/** `&amp;`, `&#38;` or `&#x26;` as the character it stands for. */
function entity(written: string): string {
  const name = written.slice(1, -1);
  if (!name.startsWith("#")) return NAMED[name] ?? written;
  const code = /^#x/i.test(name) ? Number.parseInt(name.slice(2), 16) : Number(name.slice(1));
  // Zero, half a character and what is past the last one stand for "no such character".
  const real = code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff);
  return String.fromCodePoint(real ? code : 0xfffd);
}

/** All of a node's code: inside a list or a quote the parser gives a block one node per line. */
function codeOf(source: string, node: SyntaxNode): string {
  let out = "";
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.type.name === "CodeText") out += text(source, child);
  }
  return out;
}

/** An address as it is meant: out of its angle brackets, escapes and entities undone. */
function unwritten(address: string): string {
  return address
    .replace(/^<([\s\S]*)>$/, "$1")
    .replace(/\\([!-/:-@[-`{-~])|&(?:#\d+|#x[\da-f]+|\w+);/gi, (all, escaped?: string) =>
      escaped === undefined ? entity(all) : escaped,
    );
}

/** The words of a link or an image: what stands between its first two brackets. */
function wordsOf(node: SyntaxNode): { from: number; to: number } {
  const open = node.firstChild;
  let close = open?.nextSibling ?? null;
  while (close && close.type.name !== "LinkMark") close = close.nextSibling;
  return { from: open?.to ?? node.from, to: close?.from ?? node.to };
}

const labelKey = (label: string) => label.trim().replace(/\s+/g, " ").toLowerCase();

/**
 * Where a link or an image points: the address in its parentheses, or the one its label has further
 * down. Null when nothing gives it one, and then the brackets are only brackets.
 */
function addressOf(source: string, node: SyntaxNode, ctx: Context): string | null {
  const words = wordsOf(node);
  let label = "";
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.from < words.to) continue;
    if (child.type.name === "URL") return unwritten(text(source, child));
    if (child.type.name === "LinkMark" && text(source, child) === ")") return "";
    if (child.type.name === "LinkLabel") label = text(source, child).slice(1, -1);
  }
  const key = labelKey(label || source.slice(words.from, words.to));
  return ctx.references.get(key) ?? null;
}

/** Every `[label]: address` of the document; the first one of a label counts. */
function referencesIn(source: string, tree: Tree): Map<string, string> {
  const found = new Map<string, string>();
  tree.iterate({
    enter: ({ node }) => {
      if (node.type.name !== "LinkReference") return;
      const label = childOfType(node, "LinkLabel");
      const url = childOfType(node, "URL");
      if (!label || !url) return;
      const key = labelKey(text(source, label).slice(1, -1));
      if (!found.has(key)) found.set(key, unwritten(text(source, url)));
    },
  });
  return found;
}

/** Where a link of a file leads. */
type Goes =
  | { to: "outside"; href: string }
  | { to: "page"; href: string }
  | { to: "file"; path: string; line?: number };

/**
 * The path a link of `from` names, from the project's root. Null when that is outside of it, and for
 * a directory (`docs/`), which the editor has no page for.
 */
function inProject(address: string, from: string): string | null {
  const [written = ""] = address.split(/[?#]/);
  let path = written;
  try {
    path = decodeURIComponent(written);
  } catch {
    // A stray % is part of the name.
  }
  if (/(^|\/)\.{0,2}$/.test(path)) return null;
  const parts = path.startsWith("/") ? [] : from.split("/").slice(0, -1);
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part !== "..") parts.push(part);
    else if (parts.pop() === undefined) return null;
  }
  return parts.join("/") || null;
}

/** What following an address means, or null for one that is not followed. */
function followed(written: string, from: string | undefined): Goes | null {
  const address = written.trim();
  if (/^(https?:\/\/|mailto:|\/\/)/i.test(address)) return { to: "outside", href: address };
  if (address.startsWith("#")) {
    return { to: "page", href: `#${HEADING}${address.slice(1).toLowerCase()}` };
  }
  // Any other scheme, `javascript:` for one, and a file nobody said the place of.
  if (!address || /^[a-z][a-z\d+.-]*:/i.test(address) || from === undefined) return null;
  const path = inProject(address, from);
  if (!path) return null;
  const line = Number(/#L(\d+)/.exec(address)?.[1]);
  return { to: "file", path, ...(line > 0 ? { line } : {}) };
}

function Outside(props: { href: string; children: ReactNode }) {
  const mail = /^mailto:/i.test(props.href);
  return (
    <a href={props.href} rel="noreferrer noopener" target={mail ? undefined : "_blank"}>
      {props.children}
    </a>
  );
}

/** A file of the project: opened in the editor, or by its own address in a tab of its own. */
function ToFile(props: {
  path: string;
  line?: number;
  onOpenPath: (path: string, line?: number) => void;
  children: ReactNode;
}) {
  const { path, line } = props;
  const at = line === undefined ? "" : `&line=${line}`;
  return (
    <a
      href={`?file=${encodeURIComponent(path)}${at}`}
      onClick={(event) => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        props.onOpenPath(path, line);
      }}
    >
      {props.children}
    </a>
  );
}

/** A link in a message goes only where the chat lets it. */
function said(message: MessageParts, address: string, words: ReactNode, key: number): ReactNode {
  const to = message.destination(address.trim());
  if (!to) return <span key={key}>{words}</span>;
  if (to.here && message.here) return message.here(to.href, words, key);
  const inPlace = to.here || /^mailto:/i.test(to.href);
  return (
    <a key={key} href={to.href} rel="noreferrer noopener" target={inPlace ? undefined : "_blank"}>
      {words}
    </a>
  );
}

/** An address written out in the text (GFM). */
function bareAddress(address: string, ctx: Context, asWritten = address): ReactNode {
  const key = ctx.key.n++;
  const href = /^www\./i.test(address)
    ? `http://${address}`
    : /^[^\s/:]+@/.test(address)
      ? `mailto:${address}`
      : address;
  if (ctx.message) {
    const leads = ctx.message.destination(href) !== null;
    return said(ctx.message, href, leads ? address : asWritten, key);
  }
  if (followed(href, undefined)?.to !== "outside") return <span key={key}>{asWritten}</span>;
  return (
    <Outside key={key} href={href}>
      {address}
    </Outside>
  );
}

/** What a node holds, or the stretch of it between two places. */
function renderChildren(
  source: string,
  node: SyntaxNode,
  ctx: Context,
  part: { from: number; to: number } = node,
): ReactNode[] {
  const out: ReactNode[] = [];
  let cursor = part.from;
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.from < part.from || child.to > part.to) continue;
    if (child.from > cursor) out.push(source.slice(cursor, child.from));
    if (child.type.name === "HardBreak") out.push(<br key={ctx.key.n++} />);
    else if (child.type.name === "URL") {
      // Among a link's own words an address is only words.
      const inLink = node.type.name === "Link" || node.type.name === "Image";
      out.push(inLink ? text(source, child) : bareAddress(text(source, child), ctx));
    } else if (!MARKS.has(child.type.name)) out.push(render(source, child, ctx));
    cursor = child.to;
  }
  if (part.to > cursor) out.push(source.slice(cursor, part.to));
  return out;
}

/** The words of a node without anything they are dressed in. */
function plain(
  source: string,
  node: SyntaxNode,
  part: { from: number; to: number },
  depth = 0,
): string {
  if (depth > DEEPEST) return source.slice(part.from, part.to);
  let out = "";
  let cursor = part.from;
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.from < part.from || child.to > part.to) continue;
    out += source.slice(cursor, child.from);
    if (child.type.name === "Entity") out += entity(text(source, child));
    else if (child.type.name === "Escape") out += text(source, child).slice(1);
    else if (!MARKS.has(child.type.name)) out += plain(source, child, child, depth + 1);
    cursor = child.to;
  }
  return out + source.slice(cursor, part.to);
}

/** The name GitHub gives a heading, which is what a link to one is written with. */
function headingId(words: string, ctx: Context): string {
  const name = words
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\s_-]/gu, "")
    .replace(/\s/g, "-");
  const before = ctx.headings.get(name) ?? 0;
  ctx.headings.set(name, before + 1);
  return `${HEADING}${name}${before > 0 ? `-${before}` : ""}`;
}

function render(source: string, node: SyntaxNode, ctx: Context): ReactNode {
  const key = ctx.key.n++;
  const name = node.type.name;
  if (ctx.depth > DEEPEST) return <span key={key}>{text(source, node)}</span>;
  const inner = (part?: { from: number; to: number }) => {
    ctx.depth += 1;
    const children = renderChildren(source, node, ctx, part);
    ctx.depth -= 1;
    return children;
  };
  const heading = (Tag: "h1" | "h2" | "h3" | "h4" | "h5" | "h6") => (
    <Tag key={key} id={headingId(plain(source, node, node), ctx)}>
      {inner()}
    </Tag>
  );
  // A message is one thing somebody said, so its headings are loud and not part of the page's outline.
  if (ctx.message && /^(ATX|Setext)Heading/.test(name)) {
    return (
      <p key={key} className="font-semibold">
        {inner()}
      </p>
    );
  }
  switch (name) {
    case "Document":
      return (
        <div key={key} className={ctx.message?.className}>
          {inner()}
        </div>
      );
    case "Mention":
      return ctx.message?.mention(text(source, node), key) ?? text(source, node);
    case "Paragraph":
      return <p key={key}>{inner()}</p>;
    case "ATXHeading1":
    case "SetextHeading1":
      return heading("h1");
    case "ATXHeading2":
    case "SetextHeading2":
      return heading("h2");
    case "ATXHeading3":
      return heading("h3");
    case "ATXHeading4":
      return heading("h4");
    case "ATXHeading5":
      return heading("h5");
    case "ATXHeading6":
      return heading("h6");
    case "Blockquote":
      return <blockquote key={key}>{inner()}</blockquote>;
    case "BulletList":
      return <ul key={key}>{inner()}</ul>;
    case "OrderedList": {
      // The steps after a block of code are a list of their own, which goes on counting.
      const first = Number.parseInt(text(source, node), 10);
      return (
        <ol key={key} start={first === 1 ? undefined : first}>
          {inner()}
        </ol>
      );
    }
    case "ListItem": {
      const task = childOfType(node, "Task");
      return (
        <li key={key} className={task ? "list-none" : undefined}>
          {inner()}
        </li>
      );
    }
    case "Task": {
      const marker = childOfType(node, "TaskMarker");
      const checked = marker ? /x/i.test(text(source, marker)) : false;
      return (
        <span key={key}>
          <input
            type="checkbox"
            checked={checked}
            readOnly
            aria-label={t("markdown.task")}
            className="mr-1"
          />
          {inner()}
        </span>
      );
    }
    case "HorizontalRule":
      return <hr key={key} />;
    case "FencedCode":
    case "CodeBlock": {
      const info = childOfType(node, "CodeInfo");
      const lang = info ? text(source, info).trim() : "";
      if (ctx.message) return ctx.message.code(codeOf(source, node), lang, key);
      return (
        <pre key={key} data-lang={lang || undefined}>
          <code>{codeOf(source, node)}</code>
        </pre>
      );
    }
    case "InlineCode":
      return <code key={key}>{inner()}</code>;
    case "Emphasis":
      return <em key={key}>{inner()}</em>;
    case "StrongEmphasis":
      return <strong key={key}>{inner()}</strong>;
    case "Strikethrough":
      return <del key={key}>{inner()}</del>;
    case "Link": {
      const words = wordsOf(node);
      const inside = inner(words);
      const address = addressOf(source, node, ctx);
      // `[WIP]` and `arr[0]` are what somebody wrote, and so are their brackets.
      if (address === null) {
        return (
          <span key={key}>
            {source.slice(node.from, words.from)}
            {inside}
            {source.slice(words.to, node.to)}
          </span>
        );
      }
      if (ctx.message) return said(ctx.message, address, inside, key);
      const goes = followed(address, ctx.path);
      if (goes?.to === "outside") {
        return (
          <Outside key={key} href={goes.href}>
            {inside}
          </Outside>
        );
      }
      if (goes?.to === "page") {
        return (
          <a key={key} href={goes.href}>
            {inside}
          </a>
        );
      }
      if (goes?.to === "file" && ctx.onOpenPath) {
        return (
          <ToFile key={key} {...goes} onOpenPath={ctx.onOpenPath}>
            {inside}
          </ToFile>
        );
      }
      return <span key={key}>{inside}</span>;
    }
    case "Image": {
      const address = addressOf(source, node, ctx);
      if (address === null) return <span key={key}>{text(source, node)}</span>;
      const alt = plain(source, node, wordsOf(node));
      // Drawn, it would tell whoever posted it who has read the message, and when.
      if (ctx.message) return said(ctx.message, address, alt || address, key);
      const goes = followed(address, ctx.path);
      if (goes?.to === "outside") {
        return <img key={key} src={goes.href} alt={alt} className="max-w-full" />;
      }
      if (goes?.to === "file" && ctx.image) {
        return <Fragment key={key}>{ctx.image(goes.path, alt)}</Fragment>;
      }
      return <span key={key}>{alt}</span>;
    }
    case "LinkReference": {
      // A file has it for its links. In a message it may be all there is.
      const url = ctx.message && childOfType(node, "URL");
      return url ? (
        <p key={key}>
          {source.slice(node.from, url.from)}
          {bareAddress(text(source, url), ctx)}
          {source.slice(url.to, node.to)}
        </p>
      ) : null;
    }
    case "Table":
      return (
        <div key={key} className={ctx.message && "overflow-x-auto"}>
          <table>
            <tbody>{inner()}</tbody>
          </table>
        </div>
      );
    case "TableHeader":
      return <tr key={key}>{renderCells(source, node, ctx, "th")}</tr>;
    case "TableRow":
      return <tr key={key}>{renderCells(source, node, ctx, "td")}</tr>;
    case "TableCell":
      return <td key={key}>{inner()}</td>;
    case "Autolink":
      return bareAddress(text(source, node).replace(/^<|>$/g, ""), ctx, text(source, node));
    case "Entity":
      // In a message it is what was typed.
      return ctx.message ? text(source, node) : entity(text(source, node));
    case "Escape":
      return text(source, node).slice(1);
    case "HTMLBlock":
    case "HTMLTag":
    case "CommentBlock":
    case "ProcessingInstructionBlock":
      return <span key={key}>{text(source, node)}</span>;
    default:
      return <span key={key}>{inner()}</span>;
  }
}

/** The parser has no node for an empty cell: it is where one bar follows another. */
function renderCells(source: string, row: SyntaxNode, ctx: Context, Tag: "th" | "td"): ReactNode[] {
  const cells: ReactNode[] = [];
  let afterBar = false;
  for (let child = row.firstChild; child; child = child.nextSibling) {
    const cell = child.type.name === "TableCell";
    if (cell || afterBar) {
      cells.push(<Tag key={ctx.key.n++}>{cell ? renderChildren(source, child, ctx) : null}</Tag>);
    }
    afterBar = !cell;
  }
  return cells;
}

function renderTree(
  file: string,
  read: typeof gfm,
  how: MarkdownPlace & { message?: MessageParts },
): ReactNode {
  // The parser reads lines that end in "\n"; a file from Windows is the same page.
  const source = withPlainBreaks(file);
  const tree = read.parse(source);
  return render(source, tree.topNode, {
    ...how,
    key: { n: 0 },
    depth: 0,
    references: referencesIn(source, tree),
    headings: new Map(),
  });
}

export function renderMarkdown(file: string, place: MarkdownPlace = {}): ReactNode {
  return renderTree(file, gfm, place);
}

/** What somebody said in a chat, as they wrote it: the same tree and the same rules, in one piece. */
export function renderMessage(source: string, message: MessageParts): ReactNode {
  return renderTree(source, chat, { message });
}

/** `onOpenPath` and `image` have to stay the same between renders, or the page is parsed again. */
export function Markdown({ source, className, path, onOpenPath, image }: MarkdownProps) {
  const rendered = useMemo(
    () =>
      renderMarkdown(source, {
        ...(path === undefined ? {} : { path }),
        ...(onOpenPath ? { onOpenPath } : {}),
        ...(image ? { image } : {}),
      }),
    [source, path, onOpenPath, image],
  );
  return (
    <div className={className ?? "prose-perch"} data-testid="markdown-preview">
      {rendered}
    </div>
  );
}
