/**
 * Tagging elements with where they came from (spec §5.6 "@perch/inspector dev plugin … tagging
 * data-perch-src=\"src/components/Button.tsx:42:7\""; task 2.16).
 *
 * The file is parsed, because in TSX only a parser can tell `<Button>` from `useRef<Button>`, and the
 * elements it finds get one attribute each after the tag name. Nothing else in the file moves. A file
 * the parser does not take is left alone: an element without a tag costs the inspector a source link,
 * and a tag in the wrong place would cost the build (ADR-0217).
 */
import { type ParserPlugin, parse } from "@babel/parser";

/** Where an element was written, as the attribute carries it. */
export const SOURCE_ATTRIBUTE = "data-perch-src";

export type TagOptions = {
  /** The file's path as the agent should see it: relative to the project, with forward slashes. */
  file: string;
};

export type TagResult = { code: string; tagged: number };

/**
 * The host elements a lowercase tag can be. One that is not of the DOM belongs to another renderer
 * (a mesh in a three.js scene), where an attribute is a property to set and this one would be an error.
 */
const HTML_TAGS = new Set(
  (
    "a abbr address area article aside audio b base bdi bdo blockquote body br button canvas " +
    "caption cite code col colgroup data datalist dd del details dfn dialog div dl dt em embed " +
    "fieldset figcaption figure footer form h1 h2 h3 h4 h5 h6 head header hgroup hr html i iframe " +
    "img input ins kbd label legend li link main map mark menu meta meter nav noscript object ol " +
    "optgroup option output p param picture pre progress q rp rt ruby s samp script section select " +
    "slot small source span strong style sub summary sup table tbody td template textarea tfoot th " +
    "thead time title tr track u ul var video wbr svg path circle rect line polygon polyline g defs " +
    "clipPath mask pattern text tspan use"
  ).split(" "),
);

/** A tag Perch will tag: a component (uppercase or dotted) or a known host element. */
export function taggable(name: string): boolean {
  // React refuses a fragment any prop but its key, and says so in the page's console.
  if (/(^|\.)Fragment$/.test(name)) return false;
  const head = name.split(/[.:]/)[0] ?? "";
  if (/^[A-Z]/.test(head)) return true;
  if (name.includes(".")) return true;
  return HTML_TAGS.has(name);
}

/** What is read of the parser's tree: every node has a type and its place, the rest is asked for. */
type TreeNode = { type: string; start: number; end: number; [key: string]: unknown };

function isNode(value: unknown): value is TreeNode {
  return typeof value === "object" && value !== null && "type" in value && "start" in value;
}

/** Every opening element of the file, in no particular order; null when it does not parse. */
function openingElements(code: string, file: string): TreeNode[] | null {
  const types: ParserPlugin = file.endsWith(".jsx") ? "flow" : "typescript";
  let tree: unknown;
  try {
    tree = parse(code, {
      sourceType: "module",
      plugins: ["jsx", types, "decorators-legacy", "decoratorAutoAccessors"],
      allowUndeclaredExports: true,
    }).program;
  } catch {
    return null;
  }
  const found: TreeNode[] = [];
  const waiting: unknown[] = [tree];
  while (waiting.length > 0) {
    const one = waiting.pop();
    if (Array.isArray(one)) for (const item of one) waiting.push(item);
    else if (isNode(one)) {
      if (one.type === "JSXOpeningElement") found.push(one);
      for (const value of Object.values(one)) {
        if (typeof value === "object" && value !== null) waiting.push(value);
      }
    }
  }
  return found;
}

/** The file with one attribute more in each of its elements, on the line the element was on. */
export function tagSource(code: string, options: TagOptions): TagResult {
  const file = options.file.replace(/\\/g, "/");
  const elements = openingElements(code, file)
    ?.filter((element) => {
      const { name, attributes } = element as TreeNode & { name: TreeNode; attributes: TreeNode[] };
      return (
        taggable(code.slice(name.start, name.end)) &&
        !attributes.some((one) => isNode(one.name) && one.name.name === SOURCE_ATTRIBUTE)
      );
    })
    .sort((a, b) => a.start - b.start);
  if (!elements?.length) return { code, tagged: 0 };

  const out: string[] = [];
  let copied = 0;
  let line = 1;
  let lineStart = 0;
  for (const element of elements) {
    // Lines as an editor and `parseSource` count them: by their line feeds.
    for (let end = code.indexOf("\n", lineStart); end >= 0 && end < element.start; ) {
      line += 1;
      lineStart = end + 1;
      end = code.indexOf("\n", lineStart);
    }
    // `<Row<Item> …>`: the type argument belongs to the name.
    const last = [element.typeParameters, element.typeArguments, element.name].find(isNode);
    const after = last?.end ?? element.start;
    const where = `${file}:${line}:${element.start - lineStart + 1}`;
    out.push(code.slice(copied, after), ` ${SOURCE_ATTRIBUTE}="${where}"`);
    copied = after;
  }
  out.push(code.slice(copied));
  return { code: out.join(""), tagged: elements.length };
}

/** Whether this file is one the transform should touch at all. */
export function taggableFile(id: string): boolean {
  const path = id.split("?")[0] ?? "";
  if (/\/node_modules\//.test(path)) return false;
  return /\.(jsx|tsx)$/.test(path);
}
