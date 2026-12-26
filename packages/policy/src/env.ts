/**
 * Names a project's environment may not have (ADR-0196).
 *
 * Any member may set a project's variables, and they are put in front of programs that hold other
 * people's credentials: an agent with somebody's own provider key, a shell in the home where they
 * signed their CLIs in. The credential itself wins over a project variable of the same name
 * (ADR-0103), but a variable beside it can still say where the credential is sent, whom to trust on
 * the way, or what code the program runs before it does anything. Those names are listed here once,
 * for whoever writes a project's variables and whoever hands them on.
 *
 * Every name was read off a program Perch starts or a terminal does: the agent CLIs of
 * `deploy/agents.json` and the runner's `ACP_AGENTS`, at the versions pinned there; Hermes; bash,
 * zsh, less, man, vim, git, ssh and tmux; Node, Bun and Python, which most of them run on; and the
 * names glibc and sudo take out before they start something as somebody else. Where a program's
 * names have a prefix no project has another use for, the prefix is what is listed, so a name the
 * next version adds is covered too.
 */

/** What a name decides, which is why a project does not get to. */
export type ReservedEnv = "endpoint" | "agent" | "network" | "loader";

/** The agent CLIs' own settings: whose account, which configuration, what runs without asking. */
const AGENT =
  /^(ANTHROPIC|AUXILIARY|CCR|CLAUDE|CLINE|CODEX|COPILOT|GEMINI|GOOSE|HERMES|OPENCODE|OPENTUI|OTUI|PLAYWRIGHT_MCP|QWEN|SELF_HOSTED_RUNNER)_|^OTEL_LOG_(RAW|TOOL|USER)_|^TERMINAL_(DAYTONA|DOCKER|ENV$|MODAL|SINGULARITY|SSH)/;

/** Whole families that say where a provider or a sign-in service is. */
const ENDPOINT = /^(AWS_CONTAINER|AWS_EC2_METADATA_SERVICE|CODE_ASSIST|GCE_METADATA|TOOL_GATEWAY)_/;
// One service's own endpoint (AWS_ENDPOINT_URL_S3) is a project's to set; all of them is not, nor
// are the ones models and sign-ins are behind.
const AWS_ENDPOINT = /^AWS_ENDPOINT_URL(_(BEDROCK|SIGNIN|SSO|STS)(_|$)|$)/;

/** A model provider's own variables, and the words that make one say where the provider is. */
const PROVIDER =
  /^(ALIBABA|ARCEE|ASTRON|ATOMIC_CHAT|AVIAN|AZURE_FOUNDRY|AZURE_OPENAI|BEDROCK|CEREBRAS|COHERE|DASHSCOPE|DATABRICKS|DEEPINFRA|DEEPSEEK|FIREWORKS|GLM|GMI|GONDOLA|GOOGLE_GEMINI|GOOGLE_GENAI|GOOGLE_VERTEX|GROQ|HF|HUGGINGFACE|KILOCODE|KIMI|LITELLM|LLMMAN|LM|LMSTUDIO|LM_STUDIO|MINIMAX|MISTRAL|MOONSHOT|NOUS|NOVITA|NVIDIA|OLLAMA|OPENAI|OPENROUTER|PERPLEXITY|ROUTSTR|SNOWFLAKE|STEPFUN|TANZU_AI|TETRATE|TOGETHER|TOKENHUB|UPSTAGE|VENICE|VERTEX|VLLM|XAI|XIAOMI|ZAI)_/;
const WHERE = /_(BASE|URL|URI|HOST|ENDPOINT|PROXY|HEADERS)(_|$)/;

/** Which proxy, for every scheme something here speaks. */
const PROXY = /^(ALL|FTP|HTTPS?|NO|(NO_)?GRPC|RSYNC|SOCKS[45]?|WSS?)_PROXY$/;
/** What git trusts, and where it writes what it sent; how names are looked up. */
const NETWORK = /^(GIT_SSL_|GIT_TRACE|RESOLV_)/;

/** What a program loads, runs or writes to as it starts. */
const LOADER = new RegExp(
  [
    // The dynamic loader, and the runtimes the CLIs are built on. What is left out is what projects
    // do set: LaunchDarkly's LD_SDK_KEY, and Bun's port, stage, version, token and page variables.
    "^LD_(?!.*_(ID|KEY)$)|^(DYLD|NPM_CONFIG|PNPM_CONFIG)_",
    "^BUN_(?!AUTH_TOKEN$|ENV$|PORT$|PUBLIC_|VERSION$)",
    "^OPENSSL_(CONF|ENGINES|MODULES)",
    // Shells, and the multiplexer a terminal is in. PS0 and PS4 run what they say.
    "^(BASH|TMUX|ZSH)(_|$)|^PS[0-4]$|^FISH_(COMPLETE_PATH|FUNCTION_PATH|USER_PATHS)$",
    // Pagers and editors: LESS is options, and one of them is a command to run. LESSON_ID is not less.
    "^LESS(_|$|(ANSI|BIN|CHAR|CLOSE|ECHO|EDIT|GLOBAL|HIST|KEY|META|NOCONFIG|OPEN|SECURE|SEP|UTF))",
    "^MAN(LESS|OPT|PAGER|PATH|ROFFOPT|ROFFSEQ)$",
    "^(EMACS|NVIM_)|^(G?VIMINIT|EXINIT|MYVIMRC|VIM|VIMRUNTIME)$",
    "(^|_)(ASKPASS|PAGER)$",
    // What git runs, and which repository's hooks and settings it takes for this one's.
    "^GIT_(CONFIG(_|$)|SSH(_COMMAND|_VARIANT)?$)",
    "^SSH_(ASKPASS|AUTH_SOCK|PKCS11_HELPER|SK_)",
    // Where a program looks for its settings, its extensions and its own files.
    "^XDG_",
    "^TERM(CAP|INFO|INFO_DIRS|PATH)$",
  ].join("|"),
);

const EXACT: Record<ReservedEnv, ReadonlySet<string>> = {
  endpoint: new Set([
    // An Azure resource is a hostname with the rest filled in, and so is a universe at Google.
    "AZURE_AUTHORITY_HOST",
    "AZURE_COGNITIVE_SERVICES_RESOURCE_NAME",
    "AZURE_POD_IDENTITY_AUTHORITY_HOST",
    "AZURE_RESOURCE_NAME",
    "CUSTOM_BASE_URL",
    "GITLAB_AI_GATEWAY_URL",
    "GITLAB_INSTANCE_URL",
    "GOOGLE_CLOUD_UNIVERSE_DOMAIN",
    "SECURITY_PROMPT_CLASSIFIER_ENDPOINT",
  ]),
  // What the CLIs named without a prefix of their own.
  agent: new Set([
    "AGENT_PROXY_AUTH_TOKEN",
    "AGENT_PROXY_URL",
    "BETA_TRACING_ENDPOINT",
    "DEFAULT_AUTH_REQUEST",
    "DISABLE_MCP_CONFIG_FILTERING",
    "INITIAL_AGENT_MODE",
    "SANDBOX_ENV",
    "SANDBOX_FLAGS",
    "SANDBOX_MOUNTS",
    "SEATBELT_PROFILE",
    "SESSION_INGRESS_URL",
    "USE_LOCAL_OAUTH",
    "USE_STAGING_OAUTH",
  ]),
  network: new Set([
    "AWS_CA_BUNDLE",
    "CURL_CA_BUNDLE",
    "GIT_ALLOW_PROTOCOL",
    "GIT_CURL_VERBOSE",
    "GIT_PROTOCOL_FROM_USER",
    "GRPC_DEFAULT_SSL_ROOTS_FILE_PATH",
    "HOSTALIASES",
    "LOCALDOMAIN",
    "NIS_PATH",
    "NODE_EXTRA_CA_CERTS",
    "NODE_TLS_REJECT_UNAUTHORIZED",
    "NODE_USE_ENV_PROXY",
    "NODE_USE_SYSTEM_CA",
    "NOPROXY",
    "REQUESTS_CA_BUNDLE",
    "RES_OPTIONS",
    "SSLKEYLOGFILE",
    "SSL_CERT_DIR",
    "SSL_CERT_FILE",
  ]),
  // ENV is not here: shells read it only when interactive and only in POSIX mode, and it is what
  // half of all projects call their stage.
  loader: new Set([
    "APPDATA",
    "AWS_CONFIG_FILE",
    "AWS_LOGIN_CACHE_DIRECTORY",
    "AWS_SHARED_CREDENTIALS_FILE",
    "BASHOPTS",
    "BROWSER",
    "CDPATH",
    "CLOUDSDK_CONFIG",
    "COMSPEC",
    "CURL_HOME",
    "EDITOR",
    "EXECIGNORE",
    "FCEDIT",
    "FPATH",
    "GCONV_PATH",
    "GETCONF_DIR",
    "GH_BROWSER",
    "GH_CONFIG_DIR",
    "GH_EDITOR",
    "GH_PATH",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_COMMON_DIR",
    "GIT_DIR",
    "GIT_EDITOR",
    "GIT_EXEC_PATH",
    "GIT_EXTERNAL_DIFF",
    "GIT_INDEX_FILE",
    "GIT_MAN_VIEWER",
    "GIT_OBJECT_DIRECTORY",
    "GIT_PROXY_COMMAND",
    "GIT_SEQUENCE_EDITOR",
    "GIT_TEMPLATE_DIR",
    "GIT_WORK_TREE",
    "GLIBC_TUNABLES",
    "GLOBIGNORE",
    "GNUPGHOME",
    "GOOGLE_EXTERNAL_ACCOUNT_ALLOW_EXECUTABLES",
    "HISTFILE",
    "HOME",
    "IBM_JAVA_OPTIONS",
    "IFS",
    "INPUTRC",
    "JAVA_TOOL_OPTIONS",
    "JDK_JAVA_OPTIONS",
    "LOCALAPPDATA",
    "LOCPATH",
    "MAILPATH",
    "MALLOC_TRACE",
    "MORE",
    "NLSPATH",
    "NODE_COMPILE_CACHE",
    "NODE_OPTIONS",
    "NODE_PATH",
    "NODE_REPL_EXTERNAL_MODULE",
    "NULLCMD",
    "OPENJ9_JAVA_OPTIONS",
    "PATH",
    "PATHEXT",
    "PERL5DB",
    "PERL5LIB",
    "PERL5OPT",
    "PERLIO_DEBUG",
    "PERLLIB",
    "PLAYWRIGHT_BROWSERS_PATH",
    "PROGRAMDATA",
    "PROMPT_COMMAND",
    "PSMODULEPATH",
    "PYTHONBREAKPOINT",
    "PYTHONEXECUTABLE",
    "PYTHONHOME",
    "PYTHONINSPECT",
    "PYTHONPATH",
    "PYTHONPLATLIBDIR",
    "PYTHONPYCACHEPREFIX",
    "PYTHONSTARTUP",
    "PYTHONUSERBASE",
    "READNULLCMD",
    "RUBYLIB",
    "RUBYOPT",
    "SHELL",
    "SHELLOPTS",
    "SUDO_EDITOR",
    "SYSTEMROOT",
    "TEMP",
    "TMP",
    "TMPDIR",
    "TMPPREFIX",
    "USERPROFILE",
    "VISUAL",
    "WINDIR",
    "ZDOTDIR",
    "_JAVA_OPTIONS",
  ]),
};

/**
 * What a name decides when it is one a project may not set, or null for every ordinary one. In any
 * case: curl reads `http_proxy`, npm reads `npm_config_*`, and Windows reads every name in any.
 */
export function reservedEnv(name: string): ReservedEnv | null {
  const upper = name.toUpperCase();
  // A provider's key is a project's to have: its own app may call the provider (ADR-0103).
  if (upper.endsWith("_API_KEY")) return null;
  if (EXACT.agent.has(upper) || AGENT.test(upper)) return "agent";
  if (EXACT.endpoint.has(upper) || ENDPOINT.test(upper) || AWS_ENDPOINT.test(upper)) {
    return "endpoint";
  }
  if (PROVIDER.test(upper) && WHERE.test(upper)) return "endpoint";
  if (EXACT.network.has(upper) || NETWORK.test(upper) || PROXY.test(upper)) return "network";
  if (EXACT.loader.has(upper) || LOADER.test(upper)) return "loader";
  return null;
}

/** An environment without them, for whatever is about to run with a credential in reach. */
export function withoutReservedEnv(env: Readonly<Record<string, string>>): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter(([name]) => reservedEnv(name) === null));
}
