/**
 * An amount as somebody typed it: `2,5` on a phone whose decimal key is a comma, `2.5` on another.
 * Null for an empty box, undefined for what cannot be read, and the two are never the same: an empty
 * box may mean "no limit", and a limit nobody could read must not.
 *
 * One mark with three digits after it is the only text that says two things (`1,234`), so there the
 * person's own language decides which it is.
 */
export function readAmount(text: string, locale?: string): number | null | undefined {
  // Spaces and apostrophes only ever group digits, and only by three.
  const typed = text.trim().replace(/(\d)[\s'’](?=\d{3}(?!\d))/g, "$1");
  if (typed === "") return null;
  if (!/^\d+([.,]\d+)*$|^[.,]\d+$/.test(typed)) return undefined;
  const marks = typed.replace(/\d/g, "");
  const last = marks.at(-1);
  if (!last) return Number(typed);
  const grouped = /^[1-9]\d{0,2}([.,]\d{3})+$/.test(typed);
  let decimal: string | null = last;
  if (new Set(marks).size === 1 && grouped) {
    const own = new Intl.NumberFormat(locale)
      .formatToParts(1.5)
      .find((part) => part.type === "decimal")?.value;
    if (marks.length > 1 || last !== own) decimal = null;
  }
  const [whole = "", part = "", ...rest] = decimal ? typed.split(decimal) : [typed];
  if (rest.length > 0) return undefined;
  if (/[.,]/.test(whole) && !/^[1-9]\d{0,2}([.,]\d{3})+$/.test(whole)) return undefined;
  return Number(`${whole.replace(/[.,]/g, "") || "0"}.${part || "0"}`);
}
