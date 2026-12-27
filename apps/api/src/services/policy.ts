/**
 * The policy engine as the api sees it (spec §5.7; task 2.11).
 *
 * `@perch/policy` owns what a policy document means; this is the half that knows where the
 * documents are (the workspace's, and the project's narrowing it), keeps them parsed, and turns a
 * refusal into the two things a refusal has to be: an error the caller can read (451, spec §7.8)
 * and a `policy.violation` on the bus, which is what makes the card and the audit line.
 */
import { isDeepStrictEqual } from "node:util";
import type { Bus } from "@perch/bus";
import type { Channel, Db, Policy as PolicyRow, Project } from "@perch/db";
import {
  bindChannels,
  channelNames,
  DEFAULT_IGNORED_PATHS,
  EMPTY_POLICY,
  evaluateLayers,
  mergePolicies,
  type Policy,
  type PolicyDecision,
  type PolicyRequest,
  parsePolicy,
  policyProblems,
  renameChannels,
  type SecretFinding,
  scanDiff,
} from "@perch/policy";
import type { ActorContext } from "../auth/authorize.ts";
import { PerchError } from "../errors.ts";
import { findChannelByName, getChannel } from "../repos/channels.ts";
import {
  addPolicyChannel,
  findPolicy,
  listPolicies,
  type PolicyChannels,
  type PolicyKey,
  savePolicy,
} from "../repos/policy.ts";
import { visibleTo } from "./channels.ts";

export type PolicyDeps = { db: Db; bus: Bus };

/** An admin's word that a rule does not hold this once. */
export type PolicyOverride = { reason: string };

/** Who the refusal is about, so the violation says where it happened. */
export type PolicyScope = {
  workspaceId: string;
  project?: Project | undefined;
  subject?: { type: "user" | "bot" | "system"; id?: string | undefined } | undefined;
};

type Cached = { at: number; policy: Policy };

const CACHE_MS = 5_000;

export class PolicyService {
  private readonly cache = new Map<string, Cached>();

  constructor(private readonly deps: PolicyDeps) {}

  /** Forgets what it has read, which a write does so the next ask sees it. */
  forget(key?: string): void {
    if (key) this.cache.delete(key);
    else this.cache.clear();
  }

  /**
   * The document as it was written, with the channels it names called what they are called now, and
   * what in it holds nobody to anything. A private channel the reader is not in keeps the name the
   * document had for it: that it has another is not theirs to know.
   */
  async documentFor(key: PolicyKey, readerId: string): Promise<{ yaml: string; notes: string[] }> {
    const row = await findPolicy(this.deps.db, key);
    if (!row?.yaml) return { yaml: "", notes: [] };
    const { shown, twice } = await this.shownNames(row, readerId);
    const policy = parse(row.yaml);
    const notes = policyProblems(
      policy,
      key.projectId ? await this.workspacePolicy(key.workspaceId) : undefined,
    );
    for (const name of channelNames(policy)) {
      if (row.channels[name] || (await findChannelByName(this.deps.db, key.workspaceId, name))) {
        continue;
      }
      notes.push(`there is no channel called ${name}, so its rule holds for nobody yet`);
    }
    for (const [name, now] of twice) {
      notes.push(
        `${name} is called ${now} now, which has a rule of its own here: the one for ${name} holds`,
      );
    }
    return { yaml: renameChannels(row.yaml, shown), notes };
  }

  /**
   * What each name a document has for a channel is shown to somebody as. One whose name of today is in
   * the document already keeps the old one, and is in `twice`: a document has a name once.
   */
  private async shownNames(
    row: Pick<PolicyRow, "channels" | "yaml">,
    readerId: string,
  ): Promise<{ shown: PolicyChannels; twice: [string, string][] }> {
    const shown: PolicyChannels = {};
    for (const [written, id] of Object.entries(row.channels)) {
      const channel = await getChannel(this.deps.db, id);
      const seen =
        channel?.name &&
        (await visibleTo({ db: { db: this.deps.db }, bus: this.deps.bus }, channel, readerId));
      shown[written] = seen && channel.name ? channel.name : written;
    }
    const others = channelNames(parse(row.yaml ?? "")).map((name) => shown[name] ?? name);
    const twice = Object.entries(shown).filter(
      ([written, now]) => written !== now && others.filter((one) => one === now).length > 1,
    );
    for (const [written] of twice) shown[written] = written;
    return { shown, twice };
  }

  /**
   * Saves a document, or says what in it cannot be held to. The channels it names are kept beside it
   * by what they are: a name is only what one is called today (ADR-0227).
   */
  async write(key: PolicyKey, yaml: string, userId: string, by: ActorContext): Promise<void> {
    let policy: Policy;
    try {
      policy = parsePolicy(yaml);
    } catch (error) {
      throw PerchError.validation(
        `this policy will not parse: ${error instanceof Error ? error.message : "invalid"}`,
      );
    }
    const problems = policyProblems(
      policy,
      key.projectId ? await this.workspacePolicy(key.workspaceId) : undefined,
    );
    if (problems.length > 0) {
      throw PerchError.validation(`this policy was not saved. ${problems.join(". ")}`, {
        problems,
      });
    }
    const row = await findPolicy(this.deps.db, key);
    const before = row?.channels ?? {};
    const shown = row ? Object.entries((await this.shownNames(row, userId)).shown) : [];
    const channels: PolicyChannels = {};
    // Those that go by what they were shown as first: a channel has one rule, and it is that one.
    const known = (name: string) => shown.some(([, now]) => now === name);
    const names = channelNames(policy).sort((a, b) => Number(known(b)) - Number(known(a)));
    for (const name of names) {
      // What this person was shown under that name, then whatever has it, then what had it when
      // the document was last written: a page that was open during the rename still says that.
      const written = shown.find(([, now]) => now === name)?.[0];
      const id =
        (written ? before[written] : undefined) ??
        (await findChannelByName(this.deps.db, key.workspaceId, name))?.id ??
        before[name];
      if (id && !Object.values(channels).includes(id)) channels[name] = id;
    }
    await savePolicy(this.deps.db, key, {
      yaml,
      rules: policy as Record<string, unknown>,
      channels,
      userId,
    });
    this.forget(cacheKey(key));
    if (yaml === (row?.yaml ?? "")) return;
    await this.deps.bus.publish(
      "policy.updated",
      {
        workspaceId: key.workspaceId,
        ...(key.projectId ? { projectId: key.projectId } : {}),
        changes: policyChanges(parse(row?.yaml ?? ""), policy),
      },
      by,
    );
  }

  /**
   * Before a channel gets another name: every rule that has only the name so far, because it was
   * written before there was a channel for it, is that channel's from here on.
   */
  async keepRulesOf(channel: Channel): Promise<void> {
    const { name } = channel;
    if (!name) return;
    for (const row of await listPolicies(this.deps.db, channel.workspaceId)) {
      if (row.channels[name] || !channelNames(parse(row.yaml ?? "")).includes(name)) continue;
      // It has a rule already, from under another name: this one is for whoever is called that next.
      if (Object.values(row.channels).includes(channel.id)) continue;
      await addPolicyChannel(this.deps.db, row.id, name, channel.id);
      this.forget(cacheKey(row));
    }
  }

  async workspacePolicy(workspaceId: string): Promise<Policy> {
    return this.read({ workspaceId });
  }

  private read(key: PolicyKey): Promise<Policy> {
    return this.cached(cacheKey(key), async () => {
      const row = await findPolicy(this.deps.db, key);
      return bindChannels(parse(row?.yaml ?? ""), row?.channels ?? {});
    });
  }

  /** A project's policy is its workspace's, narrowed by its own. */
  async projectPolicy(project: Project): Promise<Policy> {
    const workspace = await this.workspacePolicy(project.workspaceId);
    const own = await this.ownPolicy(project);
    return Object.keys(own).length === 0 ? workspace : mergePolicies(workspace, own);
  }

  /** What a project's own document says, before its workspace's is layered under it. */
  private ownPolicy(project: Project): Promise<Policy> {
    return this.read({ workspaceId: project.workspaceId, projectId: project.id });
  }

  async policyFor(scope: PolicyScope): Promise<Policy> {
    return scope.project
      ? this.projectPolicy(scope.project)
      : this.workspacePolicy(scope.workspaceId);
  }

  /** Allow or deny, with the rule that said so. Nothing is written and nothing is published. */
  async evaluate(scope: PolicyScope, request: PolicyRequest): Promise<PolicyDecision> {
    const { project } = scope;
    return evaluateLayers(
      await this.workspacePolicy(scope.workspaceId),
      project ? await this.ownPolicy(project) : undefined,
      // The project in question is the scope's, whatever the request calls it.
      request.kind === "model" && project ? { ...request, project: project.key } : request,
    );
  }

  /**
   * The enforcement point: a refusal is a 451 and a `policy.violation`, so every place that asks
   * behaves the same way and the audit log gets the line without the feature writing it.
   */
  async check(
    scope: PolicyScope,
    request: PolicyRequest,
    by: ActorContext,
  ): Promise<PolicyDecision> {
    const decision = await this.evaluate(scope, request);
    if (decision.allow) return decision;
    await this.violated(scope, request, decision, by);
    return decision;
  }

  /**
   * The same, but it throws — for handlers, where a refusal is the end of the request. Unless an
   * admin asks for this one thing all the same, and says why: `override` is only ever theirs.
   */
  async enforce(
    scope: PolicyScope,
    request: PolicyRequest,
    by: ActorContext,
    override?: PolicyOverride | undefined,
  ): Promise<void> {
    if (override) {
      const refused = await this.evaluate(scope, request);
      if (!refused.allow) await this.overridden(scope, request, refused, override, by);
      return;
    }
    const decision = await this.check(scope, request, by);
    if (!decision.allow) {
      throw new PerchError("policy_violation", decision.reason, {
        rule: decision.rule,
        kind: request.kind,
        ...(request.kind === "git.push" ? { branch: request.branch } : {}),
      });
    }
  }

  /** Says that an admin let something past a rule, once, and why (spec §5.7; ADR-0227). */
  async overridden(
    scope: PolicyScope,
    request: PolicyRequest,
    decision: Extract<PolicyDecision, { allow: false }>,
    override: PolicyOverride,
    by: ActorContext,
  ): Promise<void> {
    await this.deps.bus.publish(
      "policy.overridden",
      {
        workspaceId: scope.workspaceId,
        rule: decision.rule,
        subjectType: scope.subject?.type ?? "user",
        ...(scope.subject?.id ? { subjectId: scope.subject.id } : {}),
        details: {
          kind: request.kind,
          refused: decision.reason,
          reason: override.reason,
          ...(scope.project ? { projectId: scope.project.id } : {}),
        },
      },
      by,
    );
  }

  /** Says a rule refused something, once, wherever it was refused. */
  async violated(
    scope: PolicyScope,
    request: PolicyRequest,
    decision: Extract<PolicyDecision, { allow: false }>,
    by: ActorContext,
  ): Promise<void> {
    await this.deps.bus.publish(
      "policy.violation",
      {
        workspaceId: scope.workspaceId,
        rule: decision.rule,
        subjectType: scope.subject?.type ?? "user",
        ...(scope.subject?.id ? { subjectId: scope.subject.id } : {}),
        details: {
          kind: request.kind,
          reason: decision.reason,
          ...(scope.project ? { projectId: scope.project.id } : {}),
        },
      },
      by,
    );
  }

  /**
   * What a diff is about to commit (spec §5.7 "secret scanning on every agent diff before commit";
   * task 2.12). Findings are where and what, never the secret itself.
   */
  async secretsIn(scope: PolicyScope, diff: string): Promise<SecretFinding[]> {
    const policy = await this.policyFor(scope);
    if (policy.secrets?.scan === false) return [];
    const found = scanDiff(diff, {
      ignorePaths: [...DEFAULT_IGNORED_PATHS, ...(policy.secrets?.ignorePaths ?? [])],
    });
    const allowed = new Set(policy.secrets?.allowRules ?? []);
    return found.filter((one) => !allowed.has(one.rule));
  }

  /** Whether what is committed here is read at all, which only a workspace can turn off. */
  async scansSecrets(scope: PolicyScope): Promise<boolean> {
    return (await this.policyFor(scope)).secrets?.scan !== false;
  }

  private async cached(key: string, read: () => Promise<Policy>): Promise<Policy> {
    const found = this.cache.get(key);
    if (found && Date.now() - found.at < CACHE_MS) return found.policy;
    const policy = await read();
    this.cache.set(key, { at: Date.now(), policy });
    return policy;
  }
}

/**
 * What one document says that the other did not, by the names of its settings: `secrets.scan=false`,
 * `git.protectedBranches` for a list, `-bots.maxHops` for one that was taken out.
 */
export function policyChanges(before: Policy, after: Policy): string[] {
  const settings = (policy: Policy) =>
    new Map(
      Object.entries(policy).flatMap(([section, rules]) =>
        typeof rules === "object"
          ? Object.entries(rules).map(([name, value]): [string, unknown] => [
              `${section}.${name}`,
              value,
            ])
          : [[section, rules] as [string, unknown]],
      ),
    );
  const [was, is] = [settings(before), settings(after)];
  const changed = [...is].filter(([name, value]) => !isDeepStrictEqual(value, was.get(name)));
  return [
    ...changed.map(([name, value]) => (typeof value === "object" ? name : `${name}=${value}`)),
    ...[...was.keys()].filter((name) => !is.has(name)).map((name) => `-${name}`),
  ];
}

function cacheKey(key: PolicyKey): string {
  return key.projectId ? `project:${key.projectId}` : `ws:${key.workspaceId}`;
}

/** A document that will not parse is no policy at all: a broken file never opens the gates. */
function parse(yaml: string): Policy {
  if (!yaml.trim()) return EMPTY_POLICY;
  try {
    return parsePolicy(yaml);
  } catch {
    return EMPTY_POLICY;
  }
}
