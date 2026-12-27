/**
 * The policy document (spec §5.7 ".perch/policy.yaml at workspace and project level"; task 2.11).
 *
 * One YAML file says what may happen here: which branches are protected, which commands are
 * refused, which paths an agent may write, which models a channel or a project may use, what may be
 * spent, and how far bots may go tagging each other. A workspace has one; a project may have its
 * own, which narrows the workspace's and never widens it.
 *
 * Pure: no database, no HTTP, no filesystem. The caller reads the documents and asks.
 */
import { isMap, isScalar, isSeq, parseDocument, parse as parseYaml, type Scalar } from "yaml";
import { z } from "zod";

const pattern = z.string().min(1).max(500);

export const policySchema = z
  .object({
    /** The shape of this file. One, today. */
    version: z.literal(1).optional(),
    git: z
      .object({
        /** Branches nothing may push to. Globs: `main`, `release/*`. */
        protectedBranches: z.array(pattern).max(100).optional(),
        /** Whether a force push is allowed at all. Off by default. */
        allowForcePush: z.boolean().optional(),
      })
      .strict()
      .optional(),
    commands: z
      .object({
        /** Substrings or `/regex/` sources a command must not match. */
        deny: z.array(pattern).max(200).optional(),
      })
      .strict()
      .optional(),
    paths: z
      .object({
        /** Globs an agent may write. Absent means anywhere the runner allows. */
        allow: z.array(pattern).max(200).optional(),
        /** Globs an agent may never write, whatever `allow` says. */
        deny: z.array(pattern).max(200).optional(),
      })
      .strict()
      .optional(),
    models: z
      .object({
        /** Globs over `provider/model_id` and over profile names. Absent means anything. */
        allow: z.array(pattern).max(200).optional(),
        deny: z.array(pattern).max(200).optional(),
        /** Per channel, by name: `general: { allow: ["ollama/*"] }` — local models only. */
        channels: z
          .record(
            z.string().min(1),
            z
              .object({
                allow: z.array(pattern).max(200).optional(),
                deny: z.array(pattern).max(200).optional(),
              })
              .strict(),
          )
          .optional(),
        /** Per project, by key. */
        projects: z
          .record(
            z.string().min(1),
            z
              .object({
                allow: z.array(pattern).max(200).optional(),
                deny: z.array(pattern).max(200).optional(),
              })
              .strict(),
          )
          .optional(),
      })
      .strict()
      .optional(),
    budgets: z
      .object({
        /** Ceilings nothing here may exceed, whatever its own budget says. */
        dailyUsd: z.number().min(0).optional(),
        perRunUsd: z.number().min(0).optional(),
        perThreadUsd: z.number().min(0).optional(),
      })
      .strict()
      .optional(),
    secrets: z
      .object({
        /** Whether every diff is read before it is committed. On unless the workspace says no. */
        scan: z.boolean().optional(),
        /** Globs where a key-shaped string is the point: fixtures, examples, a scanner's tests. */
        ignorePaths: z.array(pattern).max(200).optional(),
        /** Rules to leave out, by id, when one of them keeps being wrong about this repo. */
        allowRules: z.array(pattern).max(100).optional(),
      })
      .strict()
      .optional(),
    bots: z
      .object({
        /** Whether bots may tag other bots at all (spec §5.4). */
        toBots: z.boolean().optional(),
        /** How far a chain may go from the message that started it. */
        maxHops: z.number().int().min(1).max(20).optional(),
        /** Channel names where bots may talk to each other. Absent means everywhere. */
        channels: z.array(pattern).max(200).optional(),
      })
      .strict()
      .optional(),
    deploys: z
      .object({
        /** Who may deploy to production. Admins, unless this says members too. */
        production: z.enum(["admins", "members"]).optional(),
        /** Who may deploy a preview. The same default. */
        preview: z.enum(["admins", "members"]).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export type Policy = z.infer<typeof policySchema>;

export const EMPTY_POLICY: Policy = {};

/** Parses `.perch/policy.yaml`. An empty file is an empty policy, not an error. */
export function parsePolicy(text: string): Policy {
  const raw: unknown = text.trim() === "" ? {} : parseYaml(text);
  return policySchema.parse(raw ?? {});
}

/** Names no document has in mind: a file at the top, and one far down in folders of its own. */
const ANY_FILE = ["zq7zq7", "zq7/zq7.d/zq7zq7.zq7"];

/**
 * What a document says that Perch could not hold anybody to, in words for whoever is saving it: a
 * rule that is stored and then does nothing is worse than one that was never written. `workspace`
 * is given for a project's document, which may only narrow it.
 */
export function policyProblems(policy: Policy, workspace?: Policy): string[] {
  const out: string[] = [];
  for (const one of policy.commands?.deny ?? []) {
    const source = REGEX_PATTERN.exec(one);
    if (!source) continue;
    try {
      asRegExp(source);
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      out.push(
        `commands.deny: ${one} is in slashes, so it is read as a regular expression, and it is not one (${why})`,
      );
    }
  }
  if (!workspace) return out;
  for (const one of everything(policy.secrets?.ignorePaths)) {
    out.push(
      `secrets.ignorePaths: ${one} matches every file, and only the workspace may turn the secret scan off`,
    );
  }
  const allowed = new Set(workspace.secrets?.allowRules ?? []);
  for (const one of policy.secrets?.allowRules ?? []) {
    if (allowed.has(one)) continue;
    out.push(`secrets.allowRules: ${one} is not left out by the workspace, so a project may not`);
  }
  return out;
}

function everything(globs: readonly string[] | undefined): string[] {
  return (globs ?? []).filter((glob) => ANY_FILE.some((path) => globToRegExp(glob).test(path)));
}

/**
 * Layers a project's policy over its workspace's, for somebody to read. The first layer is what it
 * says; every layer after it narrows and never widens — lists join, allow-lists shrink to what both
 * have, ceilings take the lower number, a switch that is off stays off, and one that is off by
 * default cannot be turned on further down. A project can tighten what it inherits, which is the
 * only merge that makes a policy mean anything. What may happen is asked of each document in turn
 * (`evaluateLayers`): two lists of patterns are only compared here as far as patterns can be.
 */
export function mergePolicies(...layers: readonly Policy[]): Policy {
  const [first, ...rest] = layers;
  let out: Policy = first ? structuredClone(first) : {};
  for (const layer of rest) out = narrowWith(out, layer);
  return prune(out);
}

function narrowWith(base: Policy, layer: Policy): Policy {
  return {
    git: {
      protectedBranches: join(base.git?.protectedBranches, layer.git?.protectedBranches),
      // Off by default (spec §5.7): a layer further down cannot turn a force push on.
      allowForcePush: base.git?.allowForcePush === true && layer.git?.allowForcePush !== false,
    },
    commands: { deny: join(base.commands?.deny, layer.commands?.deny) },
    paths: {
      allow: narrow(base.paths?.allow, layer.paths?.allow),
      deny: join(base.paths?.deny, layer.paths?.deny),
    },
    models: {
      allow: narrow(base.models?.allow, layer.models?.allow),
      deny: join(base.models?.deny, layer.models?.deny),
      channels: narrowEach(base.models, layer.models, "channels"),
      projects: narrowEach(base.models, layer.models, "projects"),
    },
    budgets: {
      dailyUsd: lower(base.budgets?.dailyUsd, layer.budgets?.dailyUsd),
      perRunUsd: lower(base.budgets?.perRunUsd, layer.budgets?.perRunUsd),
      perThreadUsd: lower(base.budgets?.perThreadUsd, layer.budgets?.perThreadUsd),
    },
    secrets: {
      // Only the workspace may turn scanning off: a project narrows, and this would loosen.
      scan: base.secrets?.scan,
      // Its own fixtures, though, a project does know about. Not that everything is one.
      ignorePaths: join(base.secrets?.ignorePaths, somewhere(layer.secrets?.ignorePaths)),
      // A list of rules to leave out, so the workspace's is the longest there is.
      allowRules: layer.secrets?.allowRules
        ? base.secrets?.allowRules?.filter((one) => layer.secrets?.allowRules?.includes(one))
        : base.secrets?.allowRules,
    },
    bots: {
      // On by default (spec §5.4): any layer saying no is what counts.
      toBots:
        base.bots?.toBots === false || layer.bots?.toBots === false ? false : base.bots?.toBots,
      maxHops: lower(base.bots?.maxHops, layer.bots?.maxHops),
      channels: narrow(base.bots?.channels, layer.bots?.channels),
    },
    deploys: {
      production: fewer(base.deploys?.production, layer.deploys?.production),
      preview: fewer(base.deploys?.preview, layer.deploys?.preview),
    },
  };
}

type Who = "admins" | "members" | undefined;

/** Members only where the workspace says so and the project does not take it back. */
function fewer(base: Who, layer: Who): Who {
  return base === "members" ? (layer ?? base) : (base ?? (layer && "admins"));
}

function somewhere(globs: string[] | undefined): string[] | undefined {
  const all = new Set(everything(globs));
  return globs?.filter((one) => !all.has(one));
}

/** The rules of each channel or project two layers name, each held to what holds in the other. */
function narrowEach(
  base: Policy["models"],
  layer: Policy["models"],
  of: "channels" | "projects",
): Record<string, ModelRule> {
  const out: Record<string, ModelRule> = {};
  for (const name of Object.keys({ ...base?.[of], ...layer?.[of] })) {
    const above = base?.[of]?.[name];
    const below = layer?.[of]?.[name];
    // A list of its own stands in place of the layer's general one, so each brings what it has.
    const allow =
      above?.allow || below?.allow
        ? narrow(above?.allow ?? base?.allow, below?.allow ?? layer?.allow)
        : undefined;
    const deny = join(above?.deny, below?.deny);
    out[name] = { ...(allow ? { allow } : {}), ...(deny ? { deny } : {}) };
  }
  return out;
}

function join(a: string[] | undefined, b: string[] | undefined): string[] | undefined {
  if (!a && !b) return undefined;
  return [...new Set([...(a ?? []), ...(b ?? [])])];
}

/** Two allow-lists narrow to what both allow, which may be nothing; one allow-list is that one. */
function narrow(a: string[] | undefined, b: string[] | undefined): string[] | undefined {
  // An empty list is not a list of nothing: it is one nobody filled in.
  if (!a?.length) return b?.length ? [...b] : undefined;
  if (!b?.length) return [...a];
  const both = [
    ...a.filter((one) => b.some((wider) => covers(wider, one))),
    ...b.filter((one) => a.some((wider) => covers(wider, one))),
  ];
  return both.length > 0 ? [...new Set(both)] : [NOTHING];
}

/** What is left of two lists that have nothing in common: a pattern no name and no path has. */
const NOTHING = "(nothing both lists allow)";

/** Whether everything one pattern matches is matched by another, as far as the two show it. */
function covers(wider: string, one: string): boolean {
  if (wider === one) return true;
  const star = "\u0001";
  const named = (between: string) =>
    one.replaceAll("**/", between).replaceAll("**", `${star}/${star}`).replace(/[*?]/g, star);
  const re = globToRegExp(wider);
  return [`${star}/${star}/`, ""].every((between) => re.test(named(between)));
}

function lower(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return Math.min(a, b);
}

/** Drops the empty objects the merge leaves behind, so a merged policy reads like a written one. */
function prune(policy: Policy): Policy {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(policy)) {
    if (value === undefined) continue;
    if (typeof value === "object" && value !== null && !Array.isArray(value)) {
      const inner: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (v === undefined) continue;
        if (Array.isArray(v) && v.length === 0) continue;
        if (typeof v === "object" && v !== null && Object.keys(v).length === 0) continue;
        inner[k] = v;
      }
      if (Object.keys(inner).length > 0) out[key] = inner;
      continue;
    }
    out[key] = value;
  }
  return out as Policy;
}

export type PolicyRequest =
  | { kind: "git.push"; branch: string; force?: boolean }
  | { kind: "exec"; command: string }
  | { kind: "fs.write"; path: string }
  | {
      kind: "model";
      /** `provider/model_id`, and the profile's name when it has one. */
      ref: string;
      profile?: string;
      channel?: string;
      /** The channel itself, for a rule that is held by it and not by a name (`bindChannels`). */
      channelId?: string;
      project?: string;
    }
  | { kind: "budget"; of: "dailyUsd" | "perRunUsd" | "perThreadUsd"; usd: number }
  | { kind: "bot.mention"; channel?: string; channelId?: string; hop?: number }
  | {
      kind: "deploy";
      target: "preview" | "production";
      /** Whether whoever asks is an owner or an admin of the workspace. */
      admin: boolean;
    };

export type PolicyDecision = { allow: true } | { allow: false; rule: string; reason: string };

const ALLOWED: PolicyDecision = { allow: true };

/** Turns a glob (`*`, `**`, `?`) into a regular expression anchored at both ends. */
export function globToRegExp(glob: string): RegExp {
  let source = "";
  for (let i = 0; i < glob.length; i += 1) {
    const char = glob[i] ?? "";
    if (char === "*") {
      if (glob[i + 1] === "*") {
        const starts = i === 0 || glob[i - 1] === "/";
        i += 1;
        // `**/` is whole folders, or none: `**/x` matches `x` and `a/b/x`, and not `latex`.
        if (starts && glob[i + 1] === "/") {
          source += "(?:.*/)?";
          i += 1;
        } else source += ".*";
        continue;
      }
      source += "[^/]*";
      continue;
    }
    if (char === "?") {
      source += "[^/]";
      continue;
    }
    source += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${source}$`, "is");
}

export function matchesAny(value: string, patterns: readonly string[] | undefined): boolean {
  if (!patterns || patterns.length === 0) return false;
  return patterns.some((glob) => globToRegExp(glob).test(value));
}

const REGEX_PATTERN = /^\/(.*)\/([a-z]*)$/;

function asRegExp(pattern: RegExpExecArray): RegExp {
  return new RegExp(pattern[1] ?? "", pattern[2] || "i");
}

/** A denied command is a plain substring, or `/…/` for a regular expression. */
function commandMatches(command: string, pattern: string): boolean {
  const asRegex = REGEX_PATTERN.exec(pattern);
  if (asRegex) {
    try {
      return asRegExp(asRegex).test(command);
    } catch {
      // Stored before it was refused (`policyProblems`): it is at least what it says, as text.
      return command.toLowerCase().includes((asRegex[1] ?? "").toLowerCase());
    }
  }
  return command.toLowerCase().includes(pattern.toLowerCase());
}

/** How a rule names a channel it is held by; no channel can be called this. */
const heldBy = (channelId: string) => `id:${channelId}`;

/** Every channel a document names, as it is written: the keys of one list, the entries of another. */
export function channelNames(policy: Policy): string[] {
  return [
    ...new Set([
      ...Object.keys(policy.models?.channels ?? {}),
      ...(policy.bots?.channels ?? []).filter((one) => !/[*?]/.test(one)),
    ]),
  ];
}

/**
 * The document with the channels it names in place of their names, so that a rule stays with its
 * channel when somebody renames it, and is not taken over by the next one of that name (ADR-0227).
 */
export function bindChannels(policy: Policy, channels: Readonly<Record<string, string>>): Policy {
  const bound = (name: string) => {
    const id = Object.hasOwn(channels, name) ? channels[name] : undefined;
    return id ? heldBy(id) : name;
  };
  const out = structuredClone(policy);
  if (out.models?.channels) {
    out.models.channels = Object.fromEntries(
      Object.entries(out.models.channels).map(([name, rule]) => [bound(name), rule]),
    );
  }
  if (out.bots?.channels) out.bots.channels = out.bots.channels.map(bound);
  return out;
}

/** The text of a document with some of its channels under another name, and nothing else touched. */
export function renameChannels(text: string, names: Readonly<Record<string, string>>): string {
  const doc = parseDocument(text);
  if (doc.errors.length > 0) return text;
  const models = doc.getIn(["models", "channels"], true);
  const bots = doc.getIn(["bots", "channels"], true);
  const said = [
    ...(isMap(models) ? models.items.map((pair) => pair.key) : []),
    ...(isSeq(bots) ? bots.items : []),
  ].filter((node): node is Scalar => isScalar(node));
  let out = text;
  for (const node of said.sort((a, b) => (b.range?.[0] ?? 0) - (a.range?.[0] ?? 0))) {
    const was = String(node.value);
    const now = Object.hasOwn(names, was) ? names[was] : undefined;
    if (!now || now === was || !node.range) continue;
    // A name that is all digits, or a word YAML has a meaning for, is a name only in quotes.
    const plain = /^[a-z]/.test(now) && typeof parseYaml(now) === "string";
    out = `${out.slice(0, node.range[0])}${plain ? now : JSON.stringify(now)}${out.slice(node.range[1])}`;
  }
  return out;
}

type ModelRule = { allow?: string[] | undefined; deny?: string[] | undefined };

/**
 * Every rule a model is held to here, each with its place in the document and what it speaks for.
 * All of them hold at once: a session in a channel, on a project, is held to both (ADR-0196). A
 * channel or a project with an allow-list of its own has it in place of the workspace's; what the
 * workspace denies is denied everywhere.
 */
function modelRules(
  policy: Policy,
  request: Extract<PolicyRequest, { kind: "model" }>,
): (ModelRule & { where: string; whose: "workspace" | "channel" | "project" })[] {
  const { models } = policy;
  const channel = ofChannel(models?.channels, request);
  const project = request.project ? ofProject(models?.projects, request.project) : undefined;
  const own = channel?.allow ?? project?.allow;
  return [
    {
      where: "models",
      whose: "workspace",
      deny: models?.deny,
      ...(own ? {} : { allow: models?.allow }),
    },
    ...(channel
      ? [{ ...channel, where: `models.channels.${request.channel}`, whose: "channel" as const }]
      : []),
    ...(project
      ? [{ ...project, where: `models.projects.${request.project}`, whose: "project" as const }]
      : []),
  ];
}

/** A channel's rule: the one it is held by, else one that has only a name. */
function ofChannel(
  rules: Readonly<Record<string, ModelRule>> | undefined,
  request: { channel?: string; channelId?: string },
): ModelRule | undefined {
  const keys = [
    ...(request.channelId ? [heldBy(request.channelId)] : []),
    ...(request.channel ? [request.channel] : []),
  ];
  const key = keys.find((one) => rules && Object.hasOwn(rules, one));
  return key === undefined ? undefined : rules?.[key];
}

/** What a session is asked about when nobody told its agent what to run on (ADR-0196). */
const OWN_LOGIN = "engine/default";
const ON_ITS_OWN_LOGIN = "this would run on the agent's own sign-in, whose model Perch cannot see";

/** A project's rule by its key, which is the same key in any case (`citext`). */
function ofProject(
  rules: Readonly<Record<string, ModelRule>> | undefined,
  key: string,
): ModelRule | undefined {
  const wanted = key.toLowerCase();
  return Object.entries(rules ?? {}).find(([one]) => one.toLowerCase() === wanted)?.[1];
}

/** What a project leaves to its workspace: silence about these is not the default, it is no answer. */
function leftToTheWorkspace(project: Policy): Policy {
  return {
    ...project,
    git: { ...project.git, allowForcePush: project.git?.allowForcePush ?? true },
    deploys: { production: "members", preview: "members", ...project.deploys },
  };
}

/**
 * Asks the workspace's document, and then the project's own: whatever either refuses is refused.
 * One after the other rather than the two merged, because two lists of patterns cannot be compared
 * as text, and a project may narrow what it inherits and never widen it (ADR-0196, ADR-0227).
 */
export function evaluateLayers(
  workspace: Policy,
  project: Policy | undefined,
  request: PolicyRequest,
): PolicyDecision {
  const decision = evaluate(workspace, request);
  if (!decision.allow || !project) return decision;
  return evaluate(leftToTheWorkspace(project), request);
}

/** Allow or deny, with the rule that said so. Anything the document is silent about is allowed. */
export function evaluate(policy: Policy, request: PolicyRequest): PolicyDecision {
  switch (request.kind) {
    case "git.push": {
      if (request.force && policy.git?.allowForcePush !== true) {
        return {
          allow: false,
          rule: "git.allowForcePush",
          reason: "a force push is not allowed here",
        };
      }
      if (matchesAny(request.branch, policy.git?.protectedBranches)) {
        return {
          allow: false,
          rule: "git.protectedBranches",
          reason: `${request.branch} is a protected branch`,
        };
      }
      return ALLOWED;
    }
    case "exec": {
      const hit = (policy.commands?.deny ?? []).find((one) => commandMatches(request.command, one));
      return hit
        ? { allow: false, rule: "commands.deny", reason: `this command is refused here (${hit})` }
        : ALLOWED;
    }
    case "fs.write": {
      if (matchesAny(request.path, policy.paths?.deny)) {
        return { allow: false, rule: "paths.deny", reason: `${request.path} may not be written` };
      }
      const allow = policy.paths?.allow;
      if (allow && allow.length > 0 && !matchesAny(request.path, allow)) {
        return {
          allow: false,
          rule: "paths.allow",
          reason: `${request.path} is outside what may be written here`,
        };
      }
      return ALLOWED;
    }
    case "model": {
      const rules = modelRules(policy, request);
      const names = [request.ref, ...(request.profile ? [request.profile] : [])];
      const denied = rules.find((rule) => names.some((name) => matchesAny(name, rule.deny)));
      if (denied) {
        return {
          allow: false,
          rule: `${denied.where}.deny`,
          reason:
            request.ref === OWN_LOGIN
              ? `${ON_ITS_OWN_LOGIN}, and that (${OWN_LOGIN}) is not allowed here. Pick a brain with a key.`
              : `${request.ref} is not allowed here. Pick another brain.`,
        };
      }
      const missing = rules.find(
        ({ allow }) => allow && allow.length > 0 && !names.some((name) => matchesAny(name, allow)),
      );
      if (missing) {
        return {
          allow: false,
          rule: `${missing.where}.allow`,
          reason:
            request.ref === OWN_LOGIN
              ? `${ON_ITS_OWN_LOGIN}, and this ${missing.whose} lists the models it allows. Pick a brain with a key, or ask an admin to make one the default for code or to add ${OWN_LOGIN} to the list.`
              : `${request.ref} is not on this ${missing.whose}'s list of models. Pick another brain, or ask an admin to add it.`,
        };
      }
      return ALLOWED;
    }
    case "budget": {
      const ceiling = policy.budgets?.[request.of];
      if (ceiling !== undefined && request.usd > ceiling) {
        return {
          allow: false,
          rule: `budgets.${request.of}`,
          reason: `$${request.usd.toFixed(2)} is over the $${ceiling.toFixed(2)} ceiling here`,
        };
      }
      return ALLOWED;
    }
    case "bot.mention": {
      if (policy.bots?.toBots === false) {
        return { allow: false, rule: "bots.toBots", reason: "bots do not tag each other here" };
      }
      if (
        request.channel &&
        policy.bots?.channels &&
        policy.bots.channels.length > 0 &&
        !(request.channelId && policy.bots.channels.includes(heldBy(request.channelId))) &&
        !matchesAny(request.channel, policy.bots.channels)
      ) {
        return {
          allow: false,
          rule: "bots.channels",
          reason: `bots do not tag each other in #${request.channel}`,
        };
      }
      if (
        request.hop !== undefined &&
        policy.bots?.maxHops !== undefined &&
        request.hop > policy.bots.maxHops
      ) {
        return {
          allow: false,
          rule: "bots.maxHops",
          reason: `this thread has gone as far as it may (${policy.bots.maxHops} hops)`,
        };
      }
      return ALLOWED;
    }
    case "deploy": {
      // The one rule with a default that refuses, beside the force push (docs/shipping.md).
      if (request.admin || policy.deploys?.[request.target] === "members") return ALLOWED;
      return {
        allow: false,
        rule: `deploys.${request.target}`,
        reason:
          request.target === "production"
            ? "deploying to production is an admin's here"
            : "deploying a preview is an admin's here",
      };
    }
    default:
      return ALLOWED;
  }
}
