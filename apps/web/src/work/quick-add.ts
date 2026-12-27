import type { CycleRow } from "../lib/queries.ts";
import type { Person } from "./people.ts";

export type QuickAdd = {
  title: string;
  assignee?: Person;
  priority?: number;
  cycle?: CycleRow;
  /** What looked like a name or a cycle and is none here. It stays in the title. */
  unknown: string[];
};

const plain = (name: string) =>
  name
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, "-");

/** `12` is the cycle called 12, or Cycle 12, or the one other whose name ends in 12. */
function cycleNamed(cycles: CycleRow[], typed: string): CycleRow | undefined {
  const open = cycles.filter((one) => one.status !== "closed");
  const name = plain(typed);
  const ending = open.filter((one) => plain(one.name).endsWith(`-${name}`));
  return (
    open.find((one) => plain(one.name) === name) ??
    open.find((one) => plain(one.name) === `cycle-${name}`) ??
    (ending.length === 1 ? ending[0] : undefined)
  );
}

/**
 * One line, read the way spec §4 has it: `fix login redirect @dawn p1 cycle:12` is a title, who it is
 * for, how urgent it is and which cycle it is in. The first of each counts; every other word is the
 * title's.
 */
export function readQuickAdd(line: string, people: Person[], cycles: CycleRow[]): QuickAdd {
  const read: QuickAdd = { title: "", unknown: [] };
  const title: string[] = [];
  for (const word of line.trim().split(/\s+/)) {
    const [, handle] = word.match(/^@([\w.-]+)$/) ?? [];
    const [, priority] = word.match(/^p([1-4])$/i) ?? [];
    const [, named] = word.match(/^cycle:(.+)$/i) ?? [];
    if (handle && !read.assignee) {
      const person = people.find((one) => one.handle.toLowerCase() === handle.toLowerCase());
      if (person) read.assignee = person;
      else read.unknown.push(word);
      if (person) continue;
    } else if (priority && !read.priority) {
      read.priority = Number(priority);
      continue;
    } else if (named && !read.cycle) {
      const cycle = cycleNamed(cycles, named);
      if (cycle) read.cycle = cycle;
      else read.unknown.push(word);
      if (cycle) continue;
    }
    title.push(word);
  }
  return { ...read, title: title.join(" ") };
}
