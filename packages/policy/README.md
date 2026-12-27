# @perch/policy

`authorize(ctx, action, resource)` (spec §9.1) and, from task 2.11, the `policy.yaml` parser and
evaluator (spec §5.7). Pure functions: no database, no HTTP.

```ts
import { authorize } from "@perch/policy";

const decision = authorize(
  { userId, role: "admin", scopes: ["read"] }, // role: the caller's membership; scopes: only for api tokens
  "workspace.update",
  { type: "workspace", id: workspaceId },
);
// { allowed: false, reason: "scope", message: "this token lacks the admin scope" }
```

The role matrix and per-action token scopes are in `ROLE_MATRIX` and `SCOPE_FOR_ACTION` (ADR-0051).
Denials carry a `reason`: `not_member` (the api answers not_found), `role`, `scope`, `self`.

`reservedEnv(name)` says whether a project's environment may carry a name: the ones that decide where
a provider's credential goes, how an agent CLI is set up, whom the network is reached through, or
what a program loads as it starts are nobody's to set for everybody (ADR-0196).
`withoutReservedEnv(env)` drops them. A provider added to `packages/gateway`, or an agent added to the
runner, belongs on that list too; `apps/api/test/project-env-reserved.test.ts` holds them in step.

A policy document is asked with `evaluateLayers(workspace, project, request)`: the workspace's first, then
the project's, which can only refuse more. `mergePolicies` is for showing the two as one. `policyProblems`
names what in a document nobody could be held to, before it is saved, and `bindChannels` puts the channels
in place of their names, so that a rule outlives a rename (ADR-0227). `scanDiff` looks for secrets in what
a unified diff adds.

`redact`, `redactDeep` and `redactStream` take listed secrets out of what is about to be written down;
the last is for text that arrives in pieces, and holds back only an end that could still be one.
