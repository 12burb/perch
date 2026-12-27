/**
 * What a session's brain is to the engines that have to be told (ADR-0204): the model it names, and
 * the endpoint it is on for an agent that takes neither from its environment.
 */
import type { RunnerRequestParams } from "@perch/events";

type SessionParams = Pick<RunnerRequestParams<"session.create">, "model" | "env">;

/** A model as a session names it: the provider's own id, and whose it is. */
export type SessionModel = { provider: string; modelId: string };

/**
 * The model a session names, or nothing: `engine` and `default` leave it to the agent. One whose
 * provider is the agent itself was written when that was how the agent was picked (ADR-0081): the
 * model is one of the agent's own, and `default` was no choice at all.
 */
export function modelOf(params: SessionParams, agent?: string): SessionModel | undefined {
  const { provider, modelId } = params.model;
  if (provider === agent) {
    return modelId === "default" ? undefined : { provider: "custom", modelId };
  }
  return provider === "engine" || provider === "default" ? undefined : { provider, modelId };
}

/**
 * Whether a brain has no credential behind it: a model name for whatever the engine is signed in
 * to. The settings screen does not ask whose model it is, and stores it as `custom`.
 */
export function onOwnLogin(model: SessionModel, endpoint: Endpoint | undefined): boolean {
  return model.provider === "custom" && endpoint === undefined;
}

/** What to do about a brain an agent will not run on. */
export const INSTEAD =
  "Open the session on a brain with a model it has, or on the engine's own choice.";

/**
 * Whether an agent runs on brains of this provider. One that names its maker's here has no way to
 * another's: it would leave that brain's key where it is and answer on its own sign-in, and a name
 * like `anthropic/claude-opus-5` is close enough to its own for it to say yes. One that names none
 * is asked for the model, and says no itself.
 */
export function refusal(
  agent: { name: string; providers?: readonly string[] },
  model: SessionModel | undefined,
  endpoint: Endpoint | undefined,
): string | null {
  if (!model || !agent.providers || agent.providers.includes(model.provider)) {
    return null;
  }
  if (onOwnLogin(model, endpoint)) return null;
  return `${agent.name} does not run on ${model.provider} brains, so this session cannot be put on ${model.modelId}. ${INSTEAD}`;
}

/**
 * The session's model as OpenCode names one. On its own login the name has the provider in it,
 * `anthropic/claude-sonnet-5`, which is how OpenCode writes one itself.
 */
export function openCodeModel(
  params: SessionParams,
): { providerID: string; modelID: string } | undefined {
  const model = modelOf(params);
  if (!model) return undefined;
  const at = onOwnLogin(model, endpointOf(params)) ? model.modelId.indexOf("/") : -1;
  return at > 0
    ? { providerID: model.modelId.slice(0, at), modelID: model.modelId.slice(at + 1) }
    : { providerID: model.provider, modelID: model.modelId };
}

/** Where a brain's calls go, in OpenAI's dialect, and the key they are made with when there is one. */
export type Endpoint = { baseUrl: string; key?: string };

/**
 * The endpoint of a brain on OpenAI or on one of the workspace's own. The base URL is what says
 * that the brain has a credential: the api sends it with one and refuses it from a project's own
 * environment, whose `OPENAI_API_KEY` is the project's and not this brain's to spend (ADR-0196).
 */
export function endpointOf(params: SessionParams): Endpoint | undefined {
  const { provider } = params.model;
  const baseUrl = params.env?.OPENAI_BASE_URL;
  if (!baseUrl || (provider !== "openai" && provider !== "custom")) return undefined;
  const key = params.env?.OPENAI_API_KEY;
  return { baseUrl, ...(key ? { key } : {}) };
}
