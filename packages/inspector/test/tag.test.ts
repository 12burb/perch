import { describe, expect, test } from "bun:test";
import { SOURCE_ATTRIBUTE, taggable, taggableFile, tagSource } from "../src/tag.ts";

/**
 * Task 2.16 (spec §5.6): the source tag. What matters is not how many elements get one but that
 * nothing else in the file moves — a tag that is missed costs a source link, a tag written into a
 * string costs a build.
 */

describe("tagging elements with where they came from", () => {
  test("a component and a host element each get the file, line and column of their `<`", () => {
    const code = [
      "export const A = () => (",
      '  <div className="x">',
      "    <Button />",
      "  </div>",
      ");",
      "",
    ].join("\n");
    const { code: out, tagged } = tagSource(code, { file: "src/A.tsx" });
    expect(tagged).toBe(2);
    expect(out).toContain(`<div ${SOURCE_ATTRIBUTE}="src/A.tsx:2:3" className="x">`);
    expect(out).toContain(`<Button ${SOURCE_ATTRIBUTE}="src/A.tsx:3:5" />`);
    // The closing tag is left alone, and so is everything that was already there.
    expect(out).toContain("</div>");
    expect(out.replace(new RegExp(` ${SOURCE_ATTRIBUTE}="[^"]*"`, "g"), "")).toBe(code);
  });

  test("nothing inside a string, a comment or a template is touched", () => {
    const code = [
      'const s = "<div>not jsx</div>";',
      "// <div>not jsx</div>",
      "/* <div>not jsx</div> */",
      "const t = `<div>not jsx</div>`;",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a template substitution is the subject
      "const u = `${<div>jsx</div>}`;",
      "",
    ].join("\n");
    const { code: out, tagged } = tagSource(code, { file: "a.tsx" });
    // Only the one inside the template's substitution, which is code again.
    expect(tagged).toBe(1);
    expect(out).toContain(`\${<div ${SOURCE_ATTRIBUTE}="a.tsx:5:14">jsx</div>}`);
    expect(out).toContain('const s = "<div>not jsx</div>";');
    expect(out).toContain("// <div>not jsx</div>");
    expect(out).toContain("/* <div>not jsx</div> */");
  });

  test("a comparison is not an element", () => {
    const code = "const ok = a < b && c > d;\nconst g = x <y> 1;\n";
    expect(tagSource(code, { file: "a.tsx" })).toEqual({ code, tagged: 0 });
  });

  test("an element that already says where it came from is left as it is", () => {
    const code = `<div ${SOURCE_ATTRIBUTE}="other.tsx:1:1" />\n`;
    expect(tagSource(code, { file: "a.tsx" }).tagged).toBe(0);
  });

  test("attributes with braces and quotes do not confuse the scan", () => {
    const code = '<Button onClick={() => set({ a: ">" })} title="a > b">go</Button>\n';
    const { code: out, tagged } = tagSource(code, { file: "a.tsx" });
    expect(tagged).toBe(1);
    expect(out.startsWith(`<Button ${SOURCE_ATTRIBUTE}="a.tsx:1:1" onClick=`)).toBe(true);
  });

  test("a fragment has no name to tag", () => {
    expect(tagSource("<>\n  <p>hi</p>\n</>\n", { file: "a.tsx" }).tagged).toBe(1);
  });

  test("a type argument is not an element, and what comes out still compiles", () => {
    const jsx = new Bun.Transpiler({ loader: "tsx" });
    const untouched = [
      "const a = useRef<HTMLDivElement>(null);",
      "const b = useState<User>(null);",
      "const c = useState<Map<string, User>>(new Map());",
      "async function d(): Promise<Response> { return new Response(); }",
      "const e = forwardRef<HTMLButtonElement, Props>(f);",
      "class G extends Component<Props, State> {}",
      "const h = <T,>(x: T) => x;",
      "const i = <T extends object>(x: T): Array<T> => [x];",
      "const j = createContext<Ctx | null>(null);",
      "const k = a <B && c > d;",
      "const l = /<div>/.test(s) ? 1 : 2;",
      "const m = value as Array<Foo>;",
    ];
    for (const code of untouched) {
      expect(() => jsx.transformSync(code)).not.toThrow();
      expect(tagSource(code, { file: "a.tsx" })).toEqual({ code, tagged: 0 });
    }
    // And beside them, in the file a team really has, the elements are found.
    const code = [
      "export function Card<T>({ items }: { items: T[] }) {",
      "  const box = useRef<HTMLDivElement>(null);",
      "  // don't lose count over an apostrophe",
      "  return <div ref={box}>it's {items.map((one) => <Row<T> item={one} />)}</div>;",
      "}",
    ].join("\n");
    const { code: out, tagged } = tagSource(code, { file: "a.tsx" });
    expect(tagged).toBe(2);
    expect(() => jsx.transformSync(out)).not.toThrow();
    expect(out).toContain("useRef<HTMLDivElement>(null)");
    expect(out).toContain(`<div ${SOURCE_ATTRIBUTE}="a.tsx:4:10" ref={box}>`);
    // After the type argument, which belongs to the name.
    expect(out).toContain(`<Row<T> ${SOURCE_ATTRIBUTE}="a.tsx:4:50" item={one} />`);
  });

  test("a fragment by name is not an element, and a file that does not parse is left alone", () => {
    // React refuses a fragment any prop but its key, and says so in the page's console.
    const code =
      "const a = <React.Fragment key={1}><Fragment><Foo.Fragment /></Fragment></React.Fragment>;";
    expect(tagSource(code, { file: "a.tsx" })).toEqual({ code, tagged: 0 });
    const broken = "const a = <div><b></div>;";
    expect(tagSource(broken, { file: "a.tsx" })).toEqual({ code: broken, tagged: 0 });
  });

  test("lines are counted as an editor counts them, and decorators are no obstacle", () => {
    const code =
      "@observer\r\nclass A extends B { @state accessor x = 1;\r\n  render = () => <p>é</p>;\r\n}\r\n";
    expect(tagSource(code, { file: "a.tsx" }).code).toContain(
      `=> <p ${SOURCE_ATTRIBUTE}="a.tsx:3:18">`,
    );
  });

  test("which names and which files", () => {
    expect(taggable("div")).toBe(true);
    expect(taggable("Button")).toBe(true);
    expect(taggable("Menu.Item")).toBe(true);
    expect(taggable("notatag")).toBe(false);
    expect(taggableFile("/app/src/A.tsx")).toBe(true);
    expect(taggableFile("/app/src/a.ts")).toBe(false);
    expect(taggableFile("/app/node_modules/x/B.tsx")).toBe(false);
    expect(taggableFile("/app/src/A.tsx?v=1")).toBe(true);
  });
});
