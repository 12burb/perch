/**
 * Names a project's environment may not have (ADR-0196).
 *
 * Any member may set a project's variables, and they are put in front of programs that hold other
 * people's credentials: an agent with somebody's own provider key, a shell in the home where they
 * signed their CLIs in. The credential itself wins over a project variable of the same name
 * (ADR-0103), but a variable beside it can still say where the credential is sent, whom to trust on
 * the way, or what code the program runs before it does anything. Those names are listed here once,
 * for whoever writes a project's variables and whoever hands them on.
 */

/** What a name decides, which is why a project does not get to. */
export type ReservedEnv = "endpoint" | "agent" | "network" | "loader";

/** The agent CLIs' own settings: whose account, which endpoint, which configuration directory. */
const AGENT = /^(ANTHROPIC|CLAUDE|CLINE|CODEX|GEMINI|GOOSE|HERMES|OPENCODE|QWEN)_/;

/** A model provider's own variables, and the words that make one say where the provider is. */
const PROVIDER =
  /^(AZURE_OPENAI|CEREBRAS|COHERE|DASHSCOPE|DEEPSEEK|FIREWORKS|GOOGLE_GEMINI|GOOGLE_GENAI|GOOGLE_VERTEX|GROQ|HF|HUGGINGFACE|LITELLM|LMSTUDIO|LM_STUDIO|MISTRAL|MOONSHOT|NOUS|OLLAMA|OPENAI|OPENROUTER|PERPLEXITY|TOGETHER|VERTEX|VLLM|XAI|ZAI)_/;
const WHERE = /_(BASE|URL|URI|HOST|ENDPOINT|PROXY|HEADERS)(_|$)/;

const EXACT: Record<Exclude<ReservedEnv, "agent">, ReadonlySet<string>> = {
  // One service's own endpoint (AWS_ENDPOINT_URL_S3) is a project's to set; all of them is not.
  endpoint: new Set([
    "AWS_ENDPOINT_URL",
    "AWS_ENDPOINT_URL_BEDROCK",
    "AWS_ENDPOINT_URL_BEDROCK_RUNTIME",
  ]),
  network: new Set([
    "ALL_PROXY",
    "AWS_CA_BUNDLE",
    "CURL_CA_BUNDLE",
    "FTP_PROXY",
    "HOSTALIASES",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "NODE_EXTRA_CA_CERTS",
    "NODE_TLS_REJECT_UNAUTHORIZED",
    "NODE_USE_ENV_PROXY",
    "NO_PROXY",
    "REQUESTS_CA_BUNDLE",
    "SSLKEYLOGFILE",
    "SSL_CERT_DIR",
    "SSL_CERT_FILE",
  ]),
  // Code a program loads or a command it runs as it starts, and where it looks for either.
  // ENV is not here: shells read it only when interactive and only in POSIX mode, and it is what
  // half of all projects call their stage.
  loader: new Set([
    "AWS_CONFIG_FILE",
    "AWS_SHARED_CREDENTIALS_FILE",
    "BASHOPTS",
    "BASH_ENV",
    "BROWSER",
    "BUN_OPTIONS",
    "CURL_HOME",
    "EDITOR",
    "GCONV_PATH",
    "GIT_ASKPASS",
    "GIT_DIR",
    "GIT_EDITOR",
    "GIT_EXEC_PATH",
    "GIT_EXTERNAL_DIFF",
    "GIT_PAGER",
    "GIT_PROXY_COMMAND",
    "GIT_SEQUENCE_EDITOR",
    "GIT_SSH",
    "GIT_SSH_COMMAND",
    "GIT_TEMPLATE_DIR",
    "HOME",
    "JAVA_TOOL_OPTIONS",
    "JDK_JAVA_OPTIONS",
    "LESSCLOSE",
    "LESSOPEN",
    "MANPAGER",
    "NODE_OPTIONS",
    "NODE_PATH",
    "NODE_REPL_EXTERNAL_MODULE",
    "OPENSSL_CONF",
    "OPENSSL_MODULES",
    "PAGER",
    "PATH",
    "PERL5DB",
    "PERL5LIB",
    "PERL5OPT",
    "PERLLIB",
    "PROMPT_COMMAND",
    "PS4",
    "PYTHONBREAKPOINT",
    "PYTHONHOME",
    "PYTHONPATH",
    "PYTHONSTARTUP",
    "PYTHONUSERBASE",
    "RUBYLIB",
    "RUBYOPT",
    "SHELL",
    "SHELLOPTS",
    "SSH_ASKPASS",
    "SSH_AUTH_SOCK",
    "VISUAL",
    "XDG_CONFIG_DIRS",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "ZDOTDIR",
    "_JAVA_OPTIONS",
  ]),
};

const LOADER = /^(BASH_FUNC_|BUN_INSPECT|DYLD_|GIT_CONFIG|LD_|NPM_CONFIG_)/;

/**
 * What a name decides when it is one a project may not set, or null for every ordinary one. In any
 * case: curl reads `http_proxy`, npm reads `npm_config_*`, and Windows reads every name in any.
 */
export function reservedEnv(name: string): ReservedEnv | null {
  const upper = name.toUpperCase();
  // A provider's key is a project's to have: its own app may call the provider (ADR-0103).
  if (upper.endsWith("_API_KEY")) return null;
  if (AGENT.test(upper)) return "agent";
  if (EXACT.endpoint.has(upper) || (PROVIDER.test(upper) && WHERE.test(upper))) return "endpoint";
  if (EXACT.network.has(upper) || upper.startsWith("GIT_SSL_")) return "network";
  if (EXACT.loader.has(upper) || LOADER.test(upper)) return "loader";
  return null;
}

/** An environment without them, for whatever is about to run with a credential in reach. */
export function withoutReservedEnv(env: Readonly<Record<string, string>>): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter(([name]) => reservedEnv(name) === null));
}
