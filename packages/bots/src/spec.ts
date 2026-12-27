/**
 * Spec bots (spec §5.3 "spec bots bots/<handle>/bot.yaml + SYSTEM.md + skills/ in the Agent Skills
 * format, hot-reload on push"; task 3.1).
 *
 * A bot that lives in a repository rather than in a form. The directory is the bot: `bot.yaml` says
 * who it is, `SYSTEM.md` is what it was told, and `skills/<name>/SKILL.md` is what it knows how to
 * do. Nothing here touches a database or a runner — it turns files into the same `BotSpec` the
 * Forge produces, so a spec bot and a form bot are the same bot to everything downstream.
 *
 * The YAML is written the way the spec's example writes it: `daily_usd`, `long_term`, `max_steps`,
 * and triggers that are bare words. This is where that becomes the camel-cased shape §6 stores.
 */
import {
  type BotBudget,
  type BotSpec,
  type BotVisibility,
  botBudgetSchema,
  botSpecSchema,
} from "@perch/db";
import { isMap, isScalar, isSeq, LineCounter, parseDocument, parse as parseYaml } from "yaml";
import type { z } from "zod";
import { triggersProblem } from "./triggers.ts";

/** Where a project keeps its bots, and what names the one file that must be there. */
export const SPEC_BOTS_DIR = "bots";
export const SPEC_BOT_FILE = "bot.yaml";
export const SPEC_PERSONA_FILE = "SYSTEM.md";
/** A code bot's own JavaScript, beside its bot.yaml (spec §5.3; task 3.2). */
export const SPEC_CODE_FILE = "bot.js";
export const SPEC_SKILLS_DIR = "skills";

/** A handle is what people type after an `@`, so it is what a handle may be. */
const HANDLE = /^[a-z0-9][a-z0-9_-]{1,31}$/;

export class SpecBotError extends Error {
  constructor(
    readonly file: string,
    message: string,
    /** Where in the file, when one line is to blame. */
    readonly line?: number,
  ) {
    super(`${file}${line === undefined ? "" : `:${line}`}: ${message}`);
    this.name = "SpecBotError";
  }
}

export type SpecBotFiles = {
  /** `bots/<handle>/bot.yaml`, as it was written. */
  yaml: string;
  /** `bots/<handle>/SYSTEM.md`, when the directory has one. */
  systemMd?: string | undefined;
  /** `bots/<handle>/bot.js`, when the directory has one: this is a code bot rather than a spec one. */
  code?: string | undefined;
  /** Every `bots/<handle>/skills/**\/SKILL.md`, by path inside the bot's directory. */
  skills?: { path: string; text: string }[] | undefined;
};

/** What a bot directory turns into: the row's columns, and the spec for the `spec` column. */
export type SpecBot = {
  handle: string;
  name: string;
  /** `code` when the directory has a `bot.js`, `spec` otherwise (spec §5.3's four ways). */
  level: "spec" | "code";
  /**
   * What the file asked for, or null when it did not say. Who may have what is not the file's to
   * decide: the sync resolves it against the role of whoever is syncing (ADR-0176).
   */
  visibility: BotVisibility | null;
  orchestrator: boolean;
  budget: BotBudget;
  spec: BotSpec;
  /** The JavaScript a code bot runs, or null. */
  code: string | null;
};

type Loose = Record<string, unknown>;
type Path = readonly (string | number)[];

/** Everything a `bot.yaml` may say, as it is stored. Whatever else is in one is refused by name. */
const BOT_FIELDS: ReadonlySet<string> = new Set([
  "handle",
  "name",
  "persona",
  "brain",
  "tools",
  "triggers",
  "scope",
  "memory",
  "maxSteps",
  "timezone",
  "engine",
  "projects",
  "mcp",
  "connection",
  "pullRequest",
  "visibility",
  "orchestrator",
  "budget",
]);

/** The file's shorthands for a trigger: what each fires on, and the field its value becomes. */
const SHORTHANDS = {
  schedule: { on: "schedule", field: "cron" },
  keyword: { on: "keyword", field: "match" },
  reaction: { on: "reaction", field: "match" },
} as const;

/** What a stored field is called in the file, where that is more than a matter of underscores. */
const WRITTEN_AS: Record<string, readonly string[]> = {
  profile: ["model"],
  cron: ["schedule"],
  match: ["keyword", "reaction"],
};

/** `daily_usd` → `dailyUsd`. The file is written the way the spec writes it; the column is not. */
function camel(key: string): string {
  return key.replace(/_([a-z0-9])/g, (_, ch: string) => ch.toUpperCase());
}

/** One `bot.yaml`, which knows the line of everything it says. */
class BotFile {
  private readonly lines = new LineCounter();
  private readonly root: unknown;
  readonly doc: Loose;

  constructor(
    private readonly file: string,
    text: string,
  ) {
    const parsed = parseDocument(text, { lineCounter: this.lines });
    const [error] = parsed.errors;
    if (error) throw new SpecBotError(file, error.message);
    this.root = parsed.contents;
    let doc: unknown;
    try {
      doc = parsed.toJS();
    } catch (error) {
      // An alias to an anchor that is not there, or one that unfolds without end.
      throw new SpecBotError(file, error instanceof Error ? error.message : String(error));
    }
    this.doc = this.block(doc ?? {}, [], "bot.yaml");
  }

  /** An error about what is at `path`, with the line it is on. */
  wrong(path: Path, message: string): SpecBotError {
    const { at } = this.find(path);
    return new SpecBotError(
      this.file,
      message,
      at === undefined ? undefined : this.lines.linePos(at).line,
    );
  }

  /** `wrong` for a key that means nothing where it is, by the name it has in the file. */
  unknown(path: Path, where: string): SpecBotError {
    const key = this.find(path).key ?? String(path.at(-1));
    return this.wrong(path, `\`${key}\` is not something ${where} has`);
  }

  /** Where the deepest part of `path` that is in the file begins, and the last key on the way. */
  private find(path: Path): { at?: number | undefined; key?: string } {
    let node = this.root;
    let at: number | undefined;
    let key: string | undefined;
    for (const step of path) {
      if (isMap(node)) {
        const names = [String(step), ...(WRITTEN_AS[String(step)] ?? [])];
        const pair = node.items.find(
          (one) => isScalar(one.key) && names.includes(camel(String(one.key.value))),
        );
        if (!pair || !isScalar(pair.key)) break;
        at = pair.key.range?.[0] ?? at;
        key = String(pair.key.value);
        node = pair.value;
      } else if (isSeq(node) && typeof step === "number") {
        const item = node.items[step] as { range?: [number, number, number] | null } | undefined;
        if (!item) break;
        at = item.range?.[0] ?? at;
        node = item;
      } else break;
    }
    return { at, ...(key === undefined ? {} : { key }) };
  }

  /** A block of keys, camel-cased. The same key written both ways is two answers to one question. */
  block(value: unknown, path: Path, where: string): Loose {
    const out: Loose = {};
    for (const [key, one] of Object.entries(object(value, (why) => this.wrong(path, why), where))) {
      const name = camel(key);
      if (Object.hasOwn(out, name)) {
        throw this.wrong([...path, name], `\`${key}\` is there twice, written two ways`);
      }
      out[name] = one;
    }
    return out;
  }

  /** A top-level field that is text, or undefined when the file does not have it. */
  text(field: string): string | undefined {
    const value = this.doc[field];
    if (value === undefined || value === null) return undefined;
    if (typeof value !== "string") throw this.wrong([field], `\`${field}\` should be text`);
    return value;
  }

  /**
   * One trigger, in any of the three ways the spec writes them: a bare word (`dm`), a shorthand
   * block (`{schedule: "0 9 * * 1-5", prompt: "…"}`, `{keyword: "ship it"}`), or the long form the
   * column stores (`{on: keyword, match: "ship it"}`).
   */
  trigger(value: unknown, path: Path): Loose {
    if (typeof value === "string") return { on: value.trim() };
    const block = this.block(value, path, "a trigger");
    for (const [key, { on, field }] of Object.entries(SHORTHANDS)) {
      if (typeof block[key] !== "string") continue;
      const { [key]: said, ...rest } = block;
      if ((rest.on !== undefined && rest.on !== on) || rest[field] !== undefined) {
        throw this.wrong(path, `a trigger with \`${key}\` says what it fires on twice`);
      }
      return { ...rest, on, [field]: said };
    }
    return block;
  }
}

function object(value: unknown, wrong: (message: string) => SpecBotError, where: string): Loose {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw wrong(`${where} should be a block of keys`);
  }
  return value as Loose;
}

/**
 * The Agent Skills format: YAML frontmatter with a name and the line that says when to use it,
 * then the instructions. A file without frontmatter is still a skill — its name comes from its
 * directory, which is how a skill written in a hurry still works.
 */
export function parseSkill(path: string, raw: string): BotSpecSkill {
  const fenced = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(raw);
  const body = (fenced ? raw.slice(fenced[0].length) : raw).trim();
  const front = fenced
    ? object(
        parseYaml(fenced[1] ?? "") ?? {},
        (why) => new SpecBotError(path, why),
        "the frontmatter",
      )
    : {};
  const fallback = path
    .split("/")
    .filter((part) => part !== "" && part.toUpperCase() !== "SKILL.MD")
    .pop();
  const name = typeof front.name === "string" && front.name.trim() ? front.name.trim() : fallback;
  if (!name) throw new SpecBotError(path, "a skill needs a name, in its frontmatter or its folder");
  if (body === "") throw new SpecBotError(path, "a skill with no instructions does nothing");
  return {
    name: name.slice(0, 64),
    description: typeof front.description === "string" ? front.description.slice(0, 500) : "",
    instructions: body.slice(0, 20_000),
  };
}

type BotSpecSkill = NonNullable<BotSpec["skills"]>[number];

/** The first thing a schema would not take, by the name and on the line it has in the file. */
function refused(yaml: BotFile, under: Path, issues: readonly z.core.$ZodIssue[]): SpecBotError {
  const issue = issues[0];
  if (!issue) return yaml.wrong(under, "is not a bot");
  const path = [
    ...under,
    ...issue.path.map((one) => (typeof one === "number" ? one : String(one))),
  ];
  const unknown = issue.code === "unrecognized_keys" ? issue.keys[0] : undefined;
  if (unknown !== undefined) {
    return yaml.unknown([...path, unknown], path.length > 0 ? `\`${path.join(".")}\`` : "a bot");
  }
  return yaml.wrong(path, `${path.join(".")} ${issue.message}`);
}

/**
 * A bot directory, read. `dir` is the folder's name, which is the handle when the file does not
 * say one — a bot should not have to repeat itself.
 */
export function parseSpecBot(dir: string, files: SpecBotFiles): SpecBot {
  const file = `${SPEC_BOTS_DIR}/${dir}/${SPEC_BOT_FILE}`;
  const yaml = new BotFile(file, files.yaml);
  const { doc } = yaml;
  for (const key of Object.keys(doc)) {
    if (!BOT_FIELDS.has(key)) throw yaml.unknown([key], "a bot");
  }

  const handle = (yaml.text("handle") ?? dir).trim().toLowerCase();
  if (!HANDLE.test(handle)) {
    throw yaml.wrong(["handle"], `\`${handle}\` is not a handle somebody could type after an @`);
  }
  const name = yaml.text("name")?.trim() || handle;

  // The persona is either written here or pointed at; `./SYSTEM.md` is what the spec's example says.
  const written = yaml.text("persona");
  const persona =
    written !== undefined && !/^\.?\/?SYSTEM\.md$/i.test(written.trim()) ? written : files.systemMd;

  const brainRaw = doc.brain === undefined ? undefined : yaml.block(doc.brain, ["brain"], "brain");
  // `model:` in the file names the model profile, because a self-hosted Perch reaches every model
  // through one (ADR-0116): a raw vendor id would be a credential nobody granted.
  const brain =
    brainRaw === undefined
      ? undefined
      : (() => {
          const { model, ...rest } = brainRaw;
          if (model === undefined) return rest;
          if (rest.profile !== undefined) {
            throw yaml.wrong(
              ["brain", "model"],
              "`model` and `profile` are two names for one brain",
            );
          }
          return { ...rest, profile: model };
        })();

  /** A block whose keys are written the file's way, passed on when the file has it. */
  const block = (field: string) =>
    doc[field] === undefined ? {} : { [field]: yaml.block(doc[field], [field], field) };
  /** A field that is stored as it is written. */
  const plain = (field: string) => (doc[field] === undefined ? {} : { [field]: doc[field] });
  const skills = (files.skills ?? []).map((one) => parseSkill(one.path, one.text));
  const listed = Array.isArray(doc.triggers);
  const spec = botSpecSchema.safeParse({
    ...(persona ? { persona } : {}),
    ...(brain ? { brain } : {}),
    ...plain("tools"),
    ...(doc.triggers === undefined
      ? {}
      : {
          triggers: (Array.isArray(doc.triggers) ? doc.triggers : [doc.triggers]).map((one, at) =>
            yaml.trigger(one, listed ? ["triggers", at] : ["triggers"]),
          ),
        }),
    ...block("scope"),
    ...block("memory"),
    ...plain("maxSteps"),
    ...plain("timezone"),
    ...plain("engine"),
    ...plain("projects"),
    ...(Array.isArray(doc.mcp)
      ? { mcp: doc.mcp.map((one, at) => yaml.block(one, ["mcp", at], "an MCP server")) }
      : plain("mcp")),
    ...plain("connection"),
    ...plain("pullRequest"),
    ...(skills.length > 0 ? { skills } : {}),
  });
  if (!spec.success) throw refused(yaml, [], spec.error.issues);
  const triggers = triggersProblem(spec.data);
  if (triggers) throw yaml.wrong(["triggers"], triggers);

  const budget = botBudgetSchema.safeParse(
    doc.budget === undefined ? {} : yaml.block(doc.budget, ["budget"], "budget"),
  );
  if (!budget.success) throw refused(yaml, ["budget"], budget.error.issues);

  const visibility = doc.visibility ?? null;
  if (visibility !== null && visibility !== "private" && visibility !== "workspace") {
    throw yaml.wrong(["visibility"], "`visibility` is `private` or `workspace`");
  }
  const orchestrator = doc.orchestrator ?? false;
  if (typeof orchestrator !== "boolean") {
    throw yaml.wrong(["orchestrator"], "`orchestrator` is `true` or `false`");
  }
  const code = files.code?.trim() ? files.code : null;
  return {
    handle,
    name: name.slice(0, 120),
    level: code ? "code" : "spec",
    visibility,
    orchestrator,
    budget: budget.data,
    spec: spec.data,
    code,
  };
}

/**
 * Which files under a project belong to a bot, and which bot. Everything else in the tree is
 * ignored, so a repository with one `bots/` folder is a repository with bots in it and nothing
 * about the rest of it changes.
 */
export function botDirOf(path: string): string | null {
  // Three parts at least: `bots/<handle>/<something>`. A file lying directly in `bots/` is not a
  // bot, it is a file somebody left there.
  const parts = path.replace(/^\.?\//, "").split("/");
  return parts[0] === SPEC_BOTS_DIR && parts.length >= 3 && parts[1] ? parts[1] : null;
}
