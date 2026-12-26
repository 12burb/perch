import type { SyntaxNode } from "@lezer/common";
import { GFM, type MarkdownConfig, parser } from "@lezer/markdown";
import "@perch/ui/i18n/code";
import { t } from "@perch/ui";
import { type ReactNode, useMemo } from "react";

/**
 * Markdown (spec §5.1, §5.2) rendered from the @lezer/markdown tree straight into React elements: no
 * HTML pass-through, so neither a repository's README nor somebody's message can script the app.
 * Covers CommonMark plus GFM tables, strikethrough, and task lists; raw HTML blocks show as text.
 */

const gfm = parser.configure(GFM);

/** `<@handle>` and `<#name>` in a chat message; in a code span they are the characters they are. */
const mentions: MarkdownConfig = {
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
  ],
};
const chat = gfm.configure(mentions);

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

export type MarkdownProps = {
  source: string;
  /** Turns a relative image path into a URL the browser can load (project files). */
  resolveImage?: (src: string) => string;
  className?: string;
};

/** Where a link leads, and whether that is inside this Perch. */
export type Destination = { href: string; here: boolean };

/** What a chat message does its own way; everything else is as in a file. */
export type MessageParts = {
  mention: (token: string, key: number) => ReactNode;
  /** A fenced block, with the words after its fence. */
  code: (code: string, info: string, key: number) => ReactNode;
  /** Null for a link that is not followed: its words are shown and lead nowhere. */
  destination: (href: string) => Destination | null;
  className: string;
};

type Context = {
  resolveImage?: ((src: string) => string) | undefined;
  message?: MessageParts | undefined;
  key: { n: number };
};

function text(source: string, node: SyntaxNode): string {
  return source.slice(node.from, node.to);
}

function childOfType(node: SyntaxNode, type: string): SyntaxNode | null {
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.type.name === type) return child;
  }
  return null;
}

/** All of a node's code: inside a list or a quote the parser gives a block one node per line. */
function codeOf(source: string, node: SyntaxNode): string {
  let out = "";
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.type.name === "CodeText") out += text(source, child);
  }
  return out;
}

/** Where a link or an image points: the URL in its parentheses, not one its text happens to hold. */
function targetOf(source: string, node: SyntaxNode): SyntaxNode | null {
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.type.name !== "URL") continue;
    const mark = child.prevSibling;
    if (mark?.type.name === "LinkMark" && text(source, mark) === "(") return child;
  }
  return null;
}

/** An address written out in the text (GFM), and what following it means. */
function bareHref(address: string): string | undefined {
  if (/^www\./i.test(address)) return `http://${address}`;
  if (/^[^\s/:]+@/.test(address)) return `mailto:${address}`;
  return safeHref(address);
}

function safeHref(href: string): string | undefined {
  const trimmed = href.trim();
  if (/^(https?:|mailto:|#|\/|\.)/i.test(trimmed)) return trimmed;
  return undefined;
}

/** A link in a file goes where it says; one in a message only where the chat lets it. */
function link(ctx: Context, href: string | undefined, words: ReactNode): ReactNode {
  const key = ctx.key.n++;
  const to = !ctx.message
    ? href && { href, here: !/^https?:/i.test(href) }
    : href && ctx.message.destination(href);
  if (!to) return <span key={key}>{words}</span>;
  return (
    <a
      key={key}
      href={to.href}
      rel="noreferrer noopener"
      target={to.here || to.href.startsWith("mailto:") ? undefined : "_blank"}
    >
      {words}
    </a>
  );
}

function renderChildren(source: string, node: SyntaxNode, ctx: Context): ReactNode[] {
  const out: ReactNode[] = [];
  let cursor = node.from;
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.from > cursor) out.push(source.slice(cursor, child.from));
    if (child.type.name === "HardBreak") out.push(<br key={ctx.key.n++} />);
    else if (child.type.name === "URL" && node.type.name !== "LinkReference") {
      const address = text(source, child);
      if (node.type.name === "Link" || node.type.name === "Image") {
        // Part of the link's own words, or where it points, which is not said out loud.
        if (child.from !== targetOf(source, node)?.from) out.push(address);
      } else {
        out.push(link(ctx, bareHref(address), address));
      }
    } else if (!MARKS.has(child.type.name)) out.push(render(source, child, ctx));
    cursor = child.to;
  }
  if (node.to > cursor) out.push(source.slice(cursor, node.to));
  return out;
}

function render(source: string, node: SyntaxNode, ctx: Context): ReactNode {
  const key = ctx.key.n++;
  const name = node.type.name;
  const inner = () => renderChildren(source, node, ctx);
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
      return <h1 key={key}>{inner()}</h1>;
    case "ATXHeading2":
    case "SetextHeading2":
      return <h2 key={key}>{inner()}</h2>;
    case "ATXHeading3":
      return <h3 key={key}>{inner()}</h3>;
    case "ATXHeading4":
      return <h4 key={key}>{inner()}</h4>;
    case "ATXHeading5":
      return <h5 key={key}>{inner()}</h5>;
    case "ATXHeading6":
      return <h6 key={key}>{inner()}</h6>;
    case "Blockquote":
      return <blockquote key={key}>{inner()}</blockquote>;
    case "BulletList":
      return <ul key={key}>{inner()}</ul>;
    case "OrderedList": {
      // "2. and then" is the second of something, wherever the first one was said.
      const first = childOfType(node, "ListItem");
      const mark = first ? childOfType(first, "ListMark") : null;
      const start = mark ? Number.parseInt(text(source, mark), 10) : 1;
      return (
        <ol key={key} start={start === 1 ? undefined : start}>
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
      const url = targetOf(source, node);
      return link(ctx, url ? safeHref(text(source, url)) : undefined, inner());
    }
    case "Image": {
      const url = targetOf(source, node);
      const raw = url ? text(source, url).trim() : "";
      const alt = renderChildren(source, node, ctx)
        .map((part) => (typeof part === "string" ? part : ""))
        .join("")
        .replace(/^!?\[|\]$/g, "");
      // Drawn, it would tell whoever posted it who has read the message, and when.
      if (ctx.message) return link(ctx, safeHref(raw), alt || raw);
      const src = /^https?:/i.test(raw) ? raw : ctx.resolveImage ? ctx.resolveImage(raw) : "";
      return src ? (
        <img key={key} src={src} alt={alt} className="max-w-full" />
      ) : (
        <span key={key}>{alt}</span>
      );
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
    case "Autolink": {
      const address = text(source, node).replace(/^<|>$/g, "");
      const href = bareHref(address);
      return href ? link(ctx, href, address) : <span key={key}>{text(source, node)}</span>;
    }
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

function renderCells(source: string, row: SyntaxNode, ctx: Context, tag: "th" | "td"): ReactNode[] {
  const cells: ReactNode[] = [];
  for (let child = row.firstChild; child; child = child.nextSibling) {
    if (child.type.name !== "TableCell") continue;
    const Tag = tag;
    cells.push(<Tag key={ctx.key.n++}>{renderChildren(source, child, ctx)}</Tag>);
  }
  return cells;
}

export function renderMarkdown(source: string, resolveImage?: (src: string) => string): ReactNode {
  return render(source, gfm.parse(source).topNode, { resolveImage, key: { n: 0 } });
}

/** What somebody said in a chat, as they wrote it: the same tree and the same rules, in one piece. */
export function renderMessage(source: string, message: MessageParts): ReactNode {
  return render(source, chat.parse(source).topNode, { message, key: { n: 0 } });
}

export function Markdown(props: MarkdownProps) {
  const rendered = useMemo(
    () => renderMarkdown(props.source, props.resolveImage),
    [props.source, props.resolveImage],
  );
  return (
    <div className={props.className ?? "prose-perch"} data-testid="markdown-preview">
      {rendered}
    </div>
  );
}
