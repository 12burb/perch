import { describe, expect, test } from "bun:test";
import {
  bindChannels,
  channelNames,
  evaluate,
  evaluateLayers,
  globToRegExp,
  mergePolicies,
  type PolicyRequest,
  parsePolicy,
  policyProblems,
  renameChannels,
} from "../src/document.ts";

/** Task 2.11 (spec §5.7): the policy document, what it means, and what two of them mean together. */

const DOC = `
version: 1
git:
  protectedBranches: [main, "release/*"]
commands:
  deny: ["git push --force", "/npm\\\\s+publish/"]
paths:
  deny: [".env", "secrets/**"]
models:
  channels:
    general:
      allow: ["ollama/*"]
budgets:
  dailyUsd: 20
bots:
  maxHops: 4
`;

describe("the policy document", () => {
  test("a file is read, and an empty one is an empty policy", () => {
    const policy = parsePolicy(DOC);
    expect(policy.git?.protectedBranches).toEqual(["main", "release/*"]);
    expect(policy.budgets?.dailyUsd).toBe(20);
    expect(parsePolicy("")).toEqual({});
    expect(() => parsePolicy("nonsense: true")).toThrow();
  });

  test("globs match a path, a branch and a model, and stop at a slash unless doubled", () => {
    expect(globToRegExp("release/*").test("release/1.2")).toBe(true);
    expect(globToRegExp("release/*").test("release/1.2/hotfix")).toBe(false);
    expect(globToRegExp("secrets/**").test("secrets/deep/key.pem")).toBe(true);
    expect(globToRegExp("ollama/*").test("ollama/llama3.2")).toBe(true);
    expect(globToRegExp("ollama/*").test("openai/gpt-5")).toBe(false);
  });

  test("`**/` is whole folders or none, and never the end of a name", () => {
    const table: [string, string[], string[]][] = [
      ["**/test.ts", ["test.ts", "a/test.ts", "a/b/test.ts"], ["latest.ts", "a/latest.ts"]],
      ["**/.env", [".env", "apps/api/.env"], ["prod.env"]],
      ["**/docs/**", ["docs/a.md", "x/docs/y/a.md"], ["internal-docs/a.md"]],
      ["src/**/a.ts", ["src/a.ts", "src/b/c/a.ts"], ["src/aa.ts", "srca.ts"]],
      ["src/**", ["src/a.ts", "src/b/c.ts"], ["src2/a.ts"]],
    ];
    for (const [glob, yes, no] of table) {
      for (const path of yes) expect(globToRegExp(glob).test(path), `${glob} ${path}`).toBe(true);
      for (const path of no) expect(globToRegExp(glob).test(path), `${glob} ${path}`).toBe(false);
    }
  });

  test("git: protected branches and force pushes", () => {
    const policy = parsePolicy(DOC);
    expect(evaluate(policy, { kind: "git.push", branch: "topic" })).toEqual({ allow: true });
    expect(evaluate(policy, { kind: "git.push", branch: "main" })).toMatchObject({
      allow: false,
      rule: "git.protectedBranches",
    });
    expect(evaluate(policy, { kind: "git.push", branch: "release/1.2" }).allow).toBe(false);
    // A force push is refused unless the document says otherwise — the acceptance for this task.
    expect(evaluate(policy, { kind: "git.push", branch: "topic", force: true })).toMatchObject({
      allow: false,
      rule: "git.allowForcePush",
    });
    expect(
      evaluate(
        { git: { allowForcePush: true } },
        { kind: "git.push", branch: "topic", force: true },
      ),
    ).toEqual({ allow: true });
  });

  test("commands: a substring, or a regular expression in slashes", () => {
    const policy = parsePolicy(DOC);
    expect(
      evaluate(policy, { kind: "exec", command: "git push --force origin main" }),
    ).toMatchObject({ allow: false, rule: "commands.deny" });
    expect(evaluate(policy, { kind: "exec", command: "npm   publish" }).allow).toBe(false);
    expect(evaluate(policy, { kind: "exec", command: "bun test" })).toEqual({ allow: true });
  });

  test("paths: a deny list, and an allow list that narrows to itself", () => {
    const policy = parsePolicy(DOC);
    expect(evaluate(policy, { kind: "fs.write", path: "src/index.ts" })).toEqual({ allow: true });
    expect(evaluate(policy, { kind: "fs.write", path: ".env" }).allow).toBe(false);
    expect(evaluate(policy, { kind: "fs.write", path: "secrets/prod/key.pem" }).allow).toBe(false);
    const only = { paths: { allow: ["src/**"] } };
    expect(evaluate(only, { kind: "fs.write", path: "src/a/b.ts" })).toEqual({ allow: true });
    expect(evaluate(only, { kind: "fs.write", path: "docs/a.md" })).toMatchObject({
      allow: false,
      rule: "paths.allow",
    });
  });

  test("models: a channel pinned to local models refuses a cloud one", () => {
    const policy = parsePolicy(DOC);
    expect(evaluate(policy, { kind: "model", ref: "ollama/llama3.2", channel: "general" })).toEqual(
      { allow: true },
    );
    const refused = evaluate(policy, {
      kind: "model",
      ref: "openai/gpt-5",
      profile: "Everyday",
      channel: "general",
    });
    expect(refused).toMatchObject({ allow: false, rule: "models.channels.general.allow" });
    // Elsewhere the same model is fine: the rule belongs to the channel, not the workspace.
    expect(evaluate(policy, { kind: "model", ref: "openai/gpt-5", channel: "random" })).toEqual({
      allow: true,
    });
    // A profile's name counts as a name the list can allow.
    expect(
      evaluate(
        { models: { allow: ["The big one"] } },
        { kind: "model", ref: "openai/gpt-5", profile: "The big one" },
      ),
    ).toEqual({ allow: true });
  });

  test("models: a channel's rules and a project's hold together", () => {
    const policy = parsePolicy(`
models:
  deny: ["*/preview-*"]
  channels:
    build: { allow: ["ollama/*", "openai/*"] }
  projects:
    payroll: { allow: ["ollama/*"] }
    api: { deny: ["openai/*"] }
`);
    const ask = (ref: string, where: { channel?: string; project?: string }) => {
      const decision = evaluate(policy, { kind: "model", ref, ...where });
      return decision.allow ? "yes" : decision.rule;
    };
    // The channel alone would have let it through; the project it is about does not.
    expect(ask("openai/gpt-5", { channel: "build" })).toBe("yes");
    expect(ask("openai/gpt-5", { channel: "build", project: "payroll" })).toBe(
      "models.projects.payroll.allow",
    );
    expect(ask("openai/gpt-5", { channel: "build", project: "api" })).toBe(
      "models.projects.api.deny",
    );
    // And the other way round: a project with nothing against it in a channel that has.
    expect(ask("mistral/large", { channel: "build", project: "api" })).toBe(
      "models.channels.build.allow",
    );
    expect(ask("ollama/llama3.2", { channel: "build", project: "payroll" })).toBe("yes");
    // The workspace's own refusals hold everywhere, and are named as the workspace's.
    expect(ask("ollama/preview-1", { channel: "build", project: "payroll" })).toBe("models.deny");
    // A project's key reads in any case, as it does everywhere else in Perch.
    expect(ask("openai/gpt-5", { project: "API" })).toBe("models.projects.API.deny");
  });

  test("budgets and bot rails", () => {
    const policy = parsePolicy(DOC);
    expect(evaluate(policy, { kind: "budget", of: "dailyUsd", usd: 10 })).toEqual({ allow: true });
    expect(evaluate(policy, { kind: "budget", of: "dailyUsd", usd: 50 })).toMatchObject({
      allow: false,
      rule: "budgets.dailyUsd",
    });
    expect(evaluate(policy, { kind: "bot.mention", hop: 5 })).toMatchObject({
      allow: false,
      rule: "bots.maxHops",
    });
    expect(evaluate(policy, { kind: "bot.mention", hop: 3 })).toEqual({ allow: true });
    expect(evaluate({ bots: { toBots: false } }, { kind: "bot.mention" })).toMatchObject({
      allow: false,
      rule: "bots.toBots",
    });
    expect(
      evaluate({ bots: { channels: ["newsroom"] } }, { kind: "bot.mention", channel: "general" }),
    ).toMatchObject({ allow: false, rule: "bots.channels" });
  });

  test("a project narrows its workspace and never widens it", () => {
    const workspace = parsePolicy(DOC);
    const project = parsePolicy(`
git:
  protectedBranches: [develop]
  allowForcePush: true
budgets:
  dailyUsd: 5
bots:
  maxHops: 2
`);
    const merged = mergePolicies(workspace, project);
    // Lists join: both layers' protected branches are protected.
    expect(merged.git?.protectedBranches).toEqual(["main", "release/*", "develop"]);
    // A ceiling takes the lower number, and a switch the workspace never turned on stays off.
    expect(merged.budgets?.dailyUsd).toBe(5);
    expect(merged.bots?.maxHops).toBe(2);
    expect(evaluate(merged, { kind: "git.push", branch: "topic", force: true }).allow).toBe(false);
    // And what only the workspace said still holds.
    expect(evaluate(merged, { kind: "fs.write", path: ".env" }).allow).toBe(false);
    expect(mergePolicies()).toEqual({});
  });

  test("nothing a project writes lets in what its workspace keeps out", () => {
    const asked = (workspace: string, project: string, request: PolicyRequest) => {
      const layers = [parsePolicy(workspace), parsePolicy(project)] as const;
      const decision = evaluateLayers(...layers, request);
      // What is shown as in force says the same.
      expect(evaluate(mergePolicies(...layers), request).allow).toBe(decision.allow);
      return decision.allow;
    };
    const gpt: PolicyRequest = { kind: "model", ref: "openai/gpt-5", channel: "general" };
    const llama: PolicyRequest = { kind: "model", ref: "ollama/llama3.2", channel: "general" };
    const local = 'models: { allow: ["ollama/*"] }';
    expect(asked(local, 'models: { allow: ["**"] }', gpt)).toBe(false);
    expect(asked(local, 'models: { allow: ["**"] }', llama)).toBe(true);
    expect(asked(local, 'models: { allow: ["ollama/llama*"] }', llama)).toBe(true);
    // Two lists with nothing in common allow nothing, the second no more than the first.
    expect(asked(local, 'models: { allow: ["openai/*"] }', gpt)).toBe(false);
    expect(asked(local, 'models: { allow: ["openai/*"] }', llama)).toBe(false);
    // Naming a channel again is not taking its rule off.
    const pinned = 'models: { channels: { general: { allow: ["ollama/*"] } } }';
    expect(asked(pinned, "models: { channels: { general: {} } }", gpt)).toBe(false);
    expect(asked(pinned, 'models: { channels: { general: { allow: ["**"] } } }', gpt)).toBe(false);

    const write = (path: string): PolicyRequest => ({ kind: "fs.write", path });
    expect(asked('paths: { allow: ["src/**"] }', 'paths: { allow: ["**"] }', write("x"))).toBe(
      false,
    );
    expect(
      asked('paths: { allow: ["src/**"] }', 'paths: { allow: ["src/api/**"] }', write("src/a")),
    ).toBe(false);

    const force: PolicyRequest = { kind: "git.push", branch: "topic", force: true };
    const forced = "git: { allowForcePush: true }";
    expect(asked("", forced, force)).toBe(false);
    // What a project does not speak of is the workspace's to say.
    expect(asked(forced, "budgets: { dailyUsd: 1 }", force)).toBe(true);
    expect(asked(forced, "git: { allowForcePush: false }", force)).toBe(false);
  });

  test("deploys: an admin's, until the workspace says members may, and a project takes it back", () => {
    const deploy = (target: "preview" | "production", admin: boolean): PolicyRequest => ({
      kind: "deploy",
      target,
      admin,
    });
    const open = parsePolicy("deploys: { production: members, preview: members }");
    for (const target of ["preview", "production"] as const) {
      expect(evaluate({}, deploy(target, true)).allow).toBe(true);
      expect(evaluate({}, deploy(target, false))).toMatchObject({
        allow: false,
        rule: `deploys.${target}`,
      });
      expect(evaluate(open, deploy(target, false)).allow).toBe(true);
    }
    const may = (workspace: string, project: string) =>
      evaluateLayers(parsePolicy(workspace), parsePolicy(project), deploy("production", false))
        .allow;
    expect(may("", "deploys: { production: members }")).toBe(false);
    expect(may("deploys: { production: members }", "")).toBe(true);
    expect(may("deploys: { production: members }", "deploys: { production: admins }")).toBe(false);
    expect(mergePolicies({}, open).deploys).toEqual({ production: "admins", preview: "admins" });
    expect(() => parsePolicy("deploys: { production: everybody }")).toThrow();
  });

  test("a rule nobody could be held to is named, and one stored before that is still text", () => {
    const broken = parsePolicy('commands: { deny: ["/(npm|yarn publish/", "npm publish"] }');
    const [problem, ...more] = policyProblems(broken);
    expect(problem).toContain("/(npm|yarn publish/");
    expect(more).toEqual([]);
    expect(evaluate(broken, { kind: "exec", command: "x (npm|yarn publish" }).allow).toBe(false);
    expect(policyProblems(parsePolicy(DOC))).toEqual([]);
  });

  test("a project cannot leave everything out of the secret scan, nor a rule its workspace keeps", () => {
    const workspace = parsePolicy("secrets: { allowRules: [generic.assignment] }");
    for (const glob of ["**", "**/*", "**/*.*", "*"]) {
      const project = parsePolicy(`secrets: { ignorePaths: ["${glob}", "docs/**"] }`);
      expect(policyProblems(project, workspace), glob).toHaveLength(1);
      expect(mergePolicies(workspace, project).secrets?.ignorePaths, glob).toEqual(["docs/**"]);
    }
    const project = parsePolicy("secrets: { allowRules: [generic.assignment, aws.access_key] }");
    expect(policyProblems(project, workspace)).toHaveLength(1);
    expect(mergePolicies(workspace, project).secrets?.allowRules).toEqual(["generic.assignment"]);
    expect(mergePolicies({}, project).secrets?.allowRules).toBeUndefined();
    // For the workspace itself, all of it is its own to say.
    expect(policyProblems(parsePolicy('secrets: { ignorePaths: ["**"] }'))).toEqual([]);
  });

  test("a rule stays with its channel, whatever that is called by now", () => {
    const written = `
# who may use what
models:
  channels:
    legal: { allow: ["ollama/*"] }   # local only
    "2024": { allow: ["ollama/*"] }
bots:
  channels: [legal, "news*"]
`;
    const policy = parsePolicy(written);
    expect(channelNames(policy).sort()).toEqual(["2024", "legal"]);
    const bound = bindChannels(policy, { legal: "id-1" });
    const ask = (channel: string, channelId: string) =>
      evaluate(bound, { kind: "model", ref: "openai/gpt-5", channel, channelId });
    expect(ask("legal-team", "id-1")).toMatchObject({
      allow: false,
      rule: "models.channels.legal-team.allow",
    });
    // Another channel that has taken the name has not taken the rule, nor what the rule allows.
    expect(ask("legal", "id-2").allow).toBe(true);
    expect(ask("2024", "id-3").allow).toBe(false);
    const tag = (channel: string, channelId: string) =>
      evaluate(bound, { kind: "bot.mention", channel, channelId }).allow;
    expect(tag("legal-team", "id-1")).toBe(true);
    expect(tag("legal", "id-2")).toBe(false);
    expect(tag("newsroom", "id-4")).toBe(true);

    expect(renameChannels(written, { legal: "legal-team", "2024": "2025" })).toBe(
      written
        .replace("legal: {", "legal-team: {")
        .replace("[legal,", "[legal-team,")
        .replace('"2024"', '"2025"'),
    );
    expect(renameChannels("models: [", { legal: "x" })).toBe("models: [");
  });
});
