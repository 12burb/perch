import { describe, expect, test } from "bun:test";
import { reservedEnv, withoutReservedEnv } from "../src/env.ts";

/**
 * Names a project variable may not have (ADR-0196): every member may set one, and it is put in front
 * of programs that hold somebody else's key. So none of them may say where a provider is, whom to
 * trust on the way there, how the agent CLI is set up, or what code a program loads as it starts.
 */

describe("names a project may not set", () => {
  const refused: [string, string[]][] = [
    [
      "endpoint",
      [
        "OPENAI_BASE_URL",
        "OPENAI_API_BASE",
        "OPENAI_HOST",
        "AZURE_OPENAI_ENDPOINT",
        "OLLAMA_HOST",
        "OPENROUTER_BASE_URL",
        "GOOGLE_GEMINI_BASE_URL",
        "GOOGLE_VERTEX_BASE_URL",
        "MISTRAL_API_URL",
        "AWS_ENDPOINT_URL_BEDROCK_RUNTIME",
        // Gemini CLI builds every request to its sign-in's own service from the first of these.
        "CODE_ASSIST_ENDPOINT",
        "CODE_ASSIST_API_VERSION",
        "GOOGLE_CLOUD_UNIVERSE_DOMAIN",
        "GCE_METADATA_HOST",
        // The aws CLI's sign-in is refreshed here.
        "AWS_ENDPOINT_URL_SSO_OIDC",
        "AWS_CONTAINER_CREDENTIALS_FULL_URI",
        // OpenCode, Goose and Hermes, each with providers of its own.
        "AZURE_RESOURCE_NAME",
        "GITLAB_INSTANCE_URL",
        "DATABRICKS_HOST",
        "VENICE_HOST",
        "LITELLM_BASE_PATH",
        "KIMI_BASE_URL",
        "MINIMAX_CN_BASE_URL",
        "TOOL_GATEWAY_DOMAIN",
      ],
    ],
    [
      "agent",
      [
        "ANTHROPIC_BASE_URL",
        "ANTHROPIC_AUTH_TOKEN",
        "ANTHROPIC_CUSTOM_HEADERS",
        "CLAUDE_CONFIG_DIR",
        "CLAUDE_CODE_USE_BEDROCK",
        "CODEX_HOME",
        "GEMINI_CLI_HOME",
        "GOOSE_PROVIDER__HOST",
        "OPENCODE_CONFIG_CONTENT",
        "QWEN_HOME",
        "HERMES_HOME",
        "CLINE_PROVIDER_SETTINGS_PATH",
        "COPILOT_CLI_PATH",
        // What they called without saying whose it is.
        "DEFAULT_AUTH_REQUEST",
        "INITIAL_AGENT_MODE",
        "SANDBOX_FLAGS",
        "BETA_TRACING_ENDPOINT",
        "OTEL_LOG_RAW_API_BODIES",
        "TERMINAL_SSH_HOST",
        "PLAYWRIGHT_MCP_EXECUTABLE_PATH",
      ],
    ],
    [
      "network",
      [
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "NO_PROXY",
        "NODE_EXTRA_CA_CERTS",
        "NODE_TLS_REJECT_UNAUTHORIZED",
        "SSL_CERT_FILE",
        "SSLKEYLOGFILE",
        "GIT_SSL_NO_VERIFY",
        // Git writes what it sent, bearer included, to the file these name.
        "GIT_TRACE_CURL",
        "GIT_TRACE_REDACT",
        "GIT_TRACE2_EVENT",
        "GRPC_PROXY",
        "GRPC_DEFAULT_SSL_ROOTS_FILE_PATH",
        "RES_OPTIONS",
      ],
    ],
    [
      "loader",
      [
        "NODE_OPTIONS",
        "NODE_PATH",
        "BUN_OPTIONS",
        "LD_PRELOAD",
        "LD_LIBRARY_PATH",
        "DYLD_INSERT_LIBRARIES",
        "PYTHONPATH",
        "PYTHONSTARTUP",
        "PERL5OPT",
        "RUBYOPT",
        "JAVA_TOOL_OPTIONS",
        "BASH_ENV",
        "PROMPT_COMMAND",
        "PATH",
        "HOME",
        "SHELL",
        "XDG_CONFIG_HOME",
        "GIT_SSH_COMMAND",
        "GIT_CONFIG_GLOBAL",
        "NPM_CONFIG_REGISTRY",
        "AWS_CONFIG_FILE",
        "GOOGLE_EXTERNAL_ACCOUNT_ALLOW_EXECUTABLES",
        "BUN_CONFIG_REGISTRY",
        "BUN_PTY_LIB",
        "NODE_COMPILE_CACHE",
        "TMPDIR",
        "XDG_DATA_DIRS",
        // Shells: a prompt that runs what it says, and where a line typed is kept.
        "PS0",
        "PS1",
        "PS2",
        "PS4",
        "INPUTRC",
        "MAILPATH",
        "HISTFILE",
        "BASH_LOADABLES_PATH",
        "FPATH",
        "ZSH_CUSTOM",
        "TMUX_TMPDIR",
        // Pagers and editors, whoever opens them.
        "LESS",
        "LESSOPEN",
        "LESSKEYIN",
        "LESS_OSC8_HTTP",
        "MORE",
        "MANOPT",
        "GH_PAGER",
        "VIMINIT",
        "EXINIT",
        "NVIM_APPNAME",
        "SUDO_ASKPASS",
        "SSH_SK_PROVIDER",
        "GIT_COMMON_DIR",
      ],
    ],
  ];
  for (const [why, names] of refused) {
    test(`${why}: ${names.length} of them`, () => {
      expect(names.map((name) => [name, reservedEnv(name)])).toEqual(
        names.map((name) => [name, why]),
      );
    });
  }

  test("in whatever case, because curl reads http_proxy and Windows reads any", () => {
    expect(reservedEnv("http_proxy")).toBe("network");
    expect(reservedEnv("Anthropic_Base_Url")).toBe("agent");
    expect(reservedEnv("npm_config_registry")).toBe("loader");
  });

  test("what projects ordinarily set is theirs, keys and their own URLs included", () => {
    const ordinary = [
      "DATABASE_URL",
      "REDIS_HOST",
      "APP_BASE_URL",
      "NEXT_PUBLIC_API_BASE_URL",
      "BETTER_AUTH_URL",
      "PORT",
      "ENV",
      "NODE_ENV",
      "OPENAI_API_KEY",
      "OPENAI_ORG_ID",
      "ANTHROPIC_API_KEY",
      "GEMINI_API_KEY",
      "GOOGLE_CLIENT_ID",
      "GOOGLE_APPLICATION_CREDENTIALS",
      "AWS_REGION",
      "AWS_ACCESS_KEY_ID",
      "AWS_ENDPOINT_URL_S3",
      "GIT_COMMIT",
      "GITHUB_TOKEN",
      "PATHFINDER_KEY",
      "HOMEPAGE",
      // Beside a family and not in it.
      "AWS_EC2_METADATA_DISABLED",
      "BUN_ENV",
      "BUN_PUBLIC_API_URL",
      "GIT_SSH_KEY",
      "LD_SDK_KEY",
      "LESSON_ID",
      "OTEL_EXPORTER_OTLP_ENDPOINT",
      "OTEL_LOG_LEVEL",
      "PS5_TITLE_ID",
      "SANDBOX_URL",
      "SSH_PRIVATE_KEY",
      "TERMINAL_ID",
      "VIMEO_TOKEN",
      "MANIFEST_PATH",
    ];
    expect(ordinary.filter((name) => reservedEnv(name) !== null)).toEqual([]);
  });

  test("dropping them leaves everything else as it was", () => {
    const env = { DATABASE_URL: "postgres://x", https_proxy: "http://p", NODE_OPTIONS: "-r x" };
    expect(withoutReservedEnv(env)).toEqual({ DATABASE_URL: "postgres://x" });
  });
});
