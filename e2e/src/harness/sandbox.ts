import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

export const REPO_ROOT = resolve(import.meta.dirname, "../../..");
export const E2E_ROOT = resolve(import.meta.dirname, "../..");
export const ACPC_BIN = join(REPO_ROOT, "target/debug/acpc");
export const CLAUDE_ACP_BIN = join(E2E_ROOT, "node_modules/.bin/claude-agent-acp");
export const CODEX_ACP_BIN = join(E2E_ROOT, "node_modules/.bin/codex-acp");
export const CODEX_ACP_NATIVE_BIN = join(
  E2E_ROOT,
  "node_modules/@zed-industries/codex-acp-linux-x64/bin/codex-acp",
);
export const ACP_TAP_SCRIPT = join(E2E_ROOT, "src/harness/acp-tap.mjs");
export const TEST_MCP_SERVER_SCRIPT = join(E2E_ROOT, "src/fixtures/test-mcp-server.mjs");
export const CLAUDE_CLI_BIN = process.env.CLAUDE_CODE_EXECUTABLE || "/home/akrc/.local/bin/claude";

let cachedCodexCatalogJson: string | null = null;

export function getPatchedCodexCatalogJson(): string {
  if (cachedCodexCatalogJson !== null) return cachedCodexCatalogJson;
  const binBuf = readFileSync(CODEX_ACP_NATIVE_BIN);
  const marker = binBuf.indexOf(Buffer.from("\"prefer_websockets\""));
  if (marker === -1) {
    throw new Error(`Could not locate embedded models.json in ${CODEX_ACP_NATIVE_BIN}`);
  }
  const jsonStart = binBuf.lastIndexOf(Buffer.from("{\n  \"models\":"), marker);
  if (jsonStart === -1) {
    throw new Error(`Could not locate models.json start in ${CODEX_ACP_NATIVE_BIN}`);
  }
  let depth = 0;
  let inStr = false;
  let esc = false;
  let jsonEnd = -1;
  for (let i = jsonStart; i < binBuf.length; i++) {
    const b = binBuf[i];
    if (inStr) {
      if (esc) esc = false;
      else if (b === 92) esc = true;
      else if (b === 34) inStr = false;
      continue;
    }
    if (b === 34) inStr = true;
    else if (b === 123) depth++;
    else if (b === 125) {
      depth--;
      if (depth === 0) {
        jsonEnd = i + 1;
        break;
      }
    }
  }
  if (jsonEnd === -1) {
    throw new Error(`Unterminated models.json in ${CODEX_ACP_NATIVE_BIN}`);
  }
  const catalog = JSON.parse(binBuf.subarray(jsonStart, jsonEnd).toString("utf8")) as {
    models: Array<Record<string, unknown>>;
  };
  for (const m of catalog.models) {
    m.apply_patch_tool_type = null;
    m.prefer_websockets = false;
    m.supports_search_tool = false;
  }
  cachedCodexCatalogJson = JSON.stringify(catalog, null, 2);
  return cachedCodexCatalogJson;
}

const TOOLCHAIN_PATH = [
  "/home/akrc/.local/share/fnm/node-versions/v24.20.0/installation/bin",
  "/home/akrc/.local/bin",
  "/home/akrc/.cargo/bin",
  "/usr/local/bin",
  "/usr/bin",
  "/bin",
].join(":");

export interface AcpAuditEntry {
  ts: string;
  dir: "acpc->agent" | "agent->acpc";
  agent: string;
  pid: number;
  msg: Record<string, unknown>;
}

export type FsCapabilityOption =
  | boolean
  | {
      read_text_file?: boolean;
      write_text_file?: boolean;
    };

export interface AgentEntryOptions {
  slug: string;
  name?: string;
  command: string;
  args?: string[];
  env?: Record<string, string>;
  default_model?: string;
  model_override?: { env?: string; arg?: string };
  fs?: FsCapabilityOption;
  terminal?: boolean;
}

export interface McpServerEntryOptions {
  name: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  transport?: "http" | "sse";
  headers?: Record<string, string>;
}

export interface SandboxOptions {
  emulateUrl?: string;
  defaultAgent?: "claude" | "codex";
  agents?: Array<"claude" | "codex">;
  yolo?: boolean;
  fs?: FsCapabilityOption;
  terminal?: boolean;
  claudeFs?: FsCapabilityOption;
  claudeTerminal?: boolean;
  codexFs?: FsCapabilityOption;
  codexTerminal?: boolean;
  claudeAuth?: boolean;
  codexAuth?: boolean;
  codexModel?: string;
  claudeDefaultModel?: string;
  claudeModelOverride?: { env?: string; arg?: string };
  codexDefaultModel?: string;
  codexModelOverride?: { env?: string; arg?: string };
  claudeExtraEnv?: Record<string, string>;
  codexExtraEnv?: Record<string, string>;
  extraCodexConfigToml?: string;
  extraAcpcCodexConfigToml?: string;
  mcpServers?: McpServerEntryOptions[];
  extraAgents?: AgentEntryOptions[];
  extraBinDirs?: string[];
  noTap?: boolean;
  gitInit?: boolean;
  skipClaudeSettings?: boolean;
  skipConfigWrite?: boolean;
}

export interface Sandbox {
  root: string;
  homeDir: string;
  acpcHome: string;
  acpcConfigPath: string;
  claudeConfigDir: string;
  codexHome: string;
  workspaceDir: string;
  extraWorkspaceDir: string;
  auditDir: string;
  mcpAuditPath: string;
  env: Record<string, string>;
  writeAcpcConfig(toml: string): void;
  readAcpcConfig(): string;
  writeCodexHomeConfig(toml: string): void;
  writeAcpcCodexConfig(toml: string): void;
  readAcpcCodexConfig(): string;
  readAcpAudit(agentSlug: string): AcpAuditEntry[];
  clearAcpAudit(agentSlug?: string): void;
  readMcpAudit(): Array<Record<string, unknown>>;
  cleanup(): void;
}

function tomlStr(value: string): string {
  return JSON.stringify(value);
}

function tomlInlineTable(obj: Record<string, string>): string {
  const entries = Object.entries(obj).map(([k, v]) => `${/^[A-Za-z0-9_-]+$/.test(k) ? k : tomlStr(k)} = ${tomlStr(v)}`);
  return `{ ${entries.join(", ")} }`;
}

function tomlStrArray(arr: string[]): string {
  return `[${arr.map(tomlStr).join(", ")}]`;
}

function tomlFs(fs: FsCapabilityOption): string {
  if (typeof fs === "boolean") {
    return fs ? "true" : "false";
  }
  const parts: string[] = [];
  if (fs.read_text_file !== undefined) {
    parts.push(`read_text_file = ${fs.read_text_file ? "true" : "false"}`);
  }
  if (fs.write_text_file !== undefined) {
    parts.push(`write_text_file = ${fs.write_text_file ? "true" : "false"}`);
  }
  return `{ ${parts.join(", ")} }`;
}

function renderAgentToml(agent: AgentEntryOptions): string {
  const lines: string[] = [
    "[[agents]]",
    `slug = ${tomlStr(agent.slug)}`,
  ];
  if (agent.name !== undefined) {
    lines.push(`name = ${tomlStr(agent.name)}`);
  }
  lines.push(`command = ${tomlStr(agent.command)}`);
  if (agent.args && agent.args.length > 0) {
    lines.push(`args = ${tomlStrArray(agent.args)}`);
  }
  if (agent.env && Object.keys(agent.env).length > 0) {
    lines.push(`env = ${tomlInlineTable(agent.env)}`);
  }
  if (agent.default_model !== undefined) {
    lines.push(`default_model = ${tomlStr(agent.default_model)}`);
  }
  if (agent.model_override) {
    const parts: string[] = [];
    if (agent.model_override.env !== undefined) parts.push(`env = ${tomlStr(agent.model_override.env)}`);
    if (agent.model_override.arg !== undefined) parts.push(`arg = ${tomlStr(agent.model_override.arg)}`);
    lines.push(`model_override = { ${parts.join(", ")} }`);
  }
  if (agent.fs !== undefined) {
    lines.push(`fs = ${tomlFs(agent.fs)}`);
  }
  if (agent.terminal !== undefined) {
    lines.push(`terminal = ${agent.terminal ? "true" : "false"}`);
  }
  return lines.join("\n");
}

function renderMcpToml(server: McpServerEntryOptions): string {
  const lines: string[] = [
    "[[mcp_servers]]",
    `name = ${tomlStr(server.name)}`,
  ];
  if (server.command !== undefined) {
    lines.push(`command = ${tomlStr(server.command)}`);
  }
  if (server.args && server.args.length > 0) {
    lines.push(`args = ${tomlStrArray(server.args)}`);
  }
  if (server.env && Object.keys(server.env).length > 0) {
    lines.push(`env = ${tomlInlineTable(server.env)}`);
  }
  if (server.url !== undefined) {
    lines.push(`url = ${tomlStr(server.url)}`);
  }
  if (server.transport !== undefined) {
    lines.push(`transport = ${tomlStr(server.transport)}`);
  }
  if (server.headers && Object.keys(server.headers).length > 0) {
    lines.push(`headers = ${tomlInlineTable(server.headers)}`);
  }
  return lines.join("\n");
}

export function buildIsolatedBaseEnv(paths: {
  homeDir: string;
  xdgConfig: string;
  xdgData: string;
  xdgState: string;
  xdgCache: string;
  acpcHome: string;
  acpcConfigPath: string;
  extraBinDirs?: string[];
}): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (
      k === "ANTHROPIC_API_KEY" ||
      k === "ANTHROPIC_AUTH_TOKEN" ||
      k === "ANTHROPIC_BASE_URL" ||
      k === "ANTHROPIC_MODEL" ||
      k === "CLAUDE_CODE_OAUTH_TOKEN" ||
      k === "CLAUDE_CONFIG_DIR" ||
      k === "OPENAI_API_KEY" ||
      k === "OPENAI_BASE_URL" ||
      k === "CODEX_API_KEY" ||
      k === "CODEX_HOME" ||
      k === "ACPC_HOME" ||
      k === "ACPC_CONFIG" ||
      k === "HOME" ||
      k.startsWith("XDG_") ||
      k === "NO_PROXY" ||
      k === "HTTP_PROXY" ||
      k === "HTTPS_PROXY" ||
      k === "http_proxy" ||
      k === "https_proxy"
    ) {
      continue;
    }
    clean[k] = v;
  }
  const extraPath = paths.extraBinDirs && paths.extraBinDirs.length > 0 ? `${paths.extraBinDirs.join(":")}:` : "";
  clean.PATH = `${extraPath}${TOOLCHAIN_PATH}`;
  clean.HOME = paths.homeDir;
  clean.XDG_CONFIG_HOME = paths.xdgConfig;
  clean.XDG_DATA_HOME = paths.xdgData;
  clean.XDG_STATE_HOME = paths.xdgState;
  clean.XDG_CACHE_HOME = paths.xdgCache;
  clean.ACPC_HOME = paths.acpcHome;
  clean.ACPC_CONFIG = paths.acpcConfigPath;
  clean.TERM = "xterm-256color";
  clean.COLORTERM = "truecolor";
  clean.DISABLE_TELEMETRY = "1";
  clean.DISABLE_ERROR_REPORTING = "1";
  clean.DISABLE_AUTOUPDATER = "1";
  clean.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";
  clean.ACPC_LOG = clean.ACPC_LOG || "warn,acp_bridge=debug,acp_client=info,acpc=info";
  return clean;
}

export function createSandbox(opts: SandboxOptions = {}): Sandbox {
  const root = mkdtempSync(join(tmpdir(), "acpc-e2e-"));
  const homeDir = join(root, "home");
  const xdgConfig = join(root, "xdg-config");
  const xdgData = join(root, "xdg-data");
  const xdgState = join(root, "xdg-state");
  const xdgCache = join(root, "xdg-cache");
  const acpcHome = join(root, "acpc-home");
  const acpcConfigDir = join(root, "acpc-config");
  const acpcConfigPath = join(acpcConfigDir, "config.toml");
  const claudeConfigDir = join(root, "claude-config");
  const codexHome = join(root, "codex-home");
  const workspaceDir = join(root, "workspace");
  const extraWorkspaceDir = join(root, "workspace-other");
  const auditDir = join(root, "audit");
  const mcpAuditPath = join(auditDir, "mcp-calls.jsonl");

  for (const dir of [
    homeDir,
    join(homeDir, ".claude"),
    xdgConfig,
    xdgData,
    xdgState,
    xdgCache,
    acpcHome,
    join(acpcHome, "codex"),
    acpcConfigDir,
    claudeConfigDir,
    codexHome,
    workspaceDir,
    extraWorkspaceDir,
    auditDir,
  ]) {
    mkdirSync(dir, { recursive: true });
  }

  if (opts.gitInit !== false) {
    for (const dir of [workspaceDir, extraWorkspaceDir]) {
      execFileSync("git", ["init", "-q"], { cwd: dir });
      execFileSync("git", ["config", "user.email", "e2e@acpc.local"], { cwd: dir });
      execFileSync("git", ["config", "user.name", "ACPC E2E"], { cwd: dir });
    }
  }

  const claudeAuth = opts.claudeAuth !== false;
  const codexAuth = opts.codexAuth !== false;

  if (!opts.skipClaudeSettings && claudeAuth) {
    const settingsJson = JSON.stringify(
      {
        permissions: {
          defaultMode: "default",
        },
      },
      null,
      2,
    );
    writeFileSync(join(claudeConfigDir, "settings.json"), settingsJson + "\n", "utf8");
    writeFileSync(join(homeDir, ".claude", "settings.json"), settingsJson + "\n", "utf8");
  }

  const codexModel = opts.codexModel ?? "gpt-5.4";
  const codexCatalogPath = join(codexHome, "models.json");
  writeFileSync(codexCatalogPath, getPatchedCodexCatalogJson() + "\n", "utf8");

  const codexConfigLines: string[] = [];
  if (codexAuth) {
    codexConfigLines.push(`model = ${tomlStr(codexModel)}`);
    codexConfigLines.push(`model_provider = "emulate"`);
    codexConfigLines.push(`model_catalog_json = ${tomlStr(codexCatalogPath)}`);
    codexConfigLines.push(`web_search = "disabled"`);
    codexConfigLines.push("");
    codexConfigLines.push("[features]");
    codexConfigLines.push("web_search_request = false");
    codexConfigLines.push("multi_agent = false");
    codexConfigLines.push("multi_agent_v2 = false");
    if (opts.emulateUrl) {
      codexConfigLines.push("");
      codexConfigLines.push("[model_providers.emulate]");
      codexConfigLines.push(`name = "Emulate"`);
      codexConfigLines.push(`base_url = ${tomlStr(`${opts.emulateUrl}/v1`)}`);
      codexConfigLines.push(`env_key = "OPENAI_API_KEY"`);
      codexConfigLines.push(`wire_api = "responses"`);
      codexConfigLines.push(`request_max_retries = 1`);
      codexConfigLines.push(`stream_max_retries = 1`);
    }
  } else {
    codexConfigLines.push(`model = ${tomlStr(codexModel)}`);
    codexConfigLines.push(`model_catalog_json = ${tomlStr(codexCatalogPath)}`);
    codexConfigLines.push(`web_search = "disabled"`);
    codexConfigLines.push("");
    codexConfigLines.push("[features]");
    codexConfigLines.push("web_search_request = false");
    codexConfigLines.push("multi_agent = false");
    codexConfigLines.push("multi_agent_v2 = false");
  }
  if (opts.extraCodexConfigToml) {
    codexConfigLines.push("");
    codexConfigLines.push(opts.extraCodexConfigToml);
  }
  writeFileSync(join(codexHome, "config.toml"), codexConfigLines.join("\n") + "\n", "utf8");

  if (opts.extraAcpcCodexConfigToml) {
    writeFileSync(join(acpcHome, "codex", "config.toml"), opts.extraAcpcCodexConfigToml + "\n", "utf8");
  }

  chmodSync(ACP_TAP_SCRIPT, 0o755);
  chmodSync(TEST_MCP_SERVER_SCRIPT, 0o755);

  const selectedAgents = opts.agents ?? ["claude", "codex"];
  const configuredAgents: AgentEntryOptions[] = [];

  for (const slug of selectedAgents) {
    const auditFile = join(auditDir, `acp-${slug}.jsonl`);
    if (slug === "claude") {
      const claudeEnv: Record<string, string> = {
        CLAUDE_CONFIG_DIR: claudeConfigDir,
        CLAUDE_CODE_EXECUTABLE: CLAUDE_CLI_BIN,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        DISABLE_TELEMETRY: "1",
        DISABLE_ERROR_REPORTING: "1",
        DISABLE_AUTOUPDATER: "1",
        ENABLE_TOOL_SEARCH: "false",
        ANTHROPIC_DEFAULT_OPUS_MODEL: "claude-opus-4-6",
        ANTHROPIC_DEFAULT_SONNET_MODEL: "claude-sonnet-4-6",
        ANTHROPIC_DEFAULT_HAIKU_MODEL: "claude-haiku-4-5",
        ANTHROPIC_DEFAULT_FABLE_MODEL: "claude-opus-4-7",
        MCP_AUDIT_FILE: mcpAuditPath,
        ...(claudeAuth && opts.emulateUrl
          ? {
              ANTHROPIC_BASE_URL: opts.emulateUrl,
              ANTHROPIC_API_KEY: "emulate-test",
            }
          : {}),
        ...(opts.claudeExtraEnv ?? {}),
      };
      configuredAgents.push({
        slug: "claude",
        name: "Claude",
        command: opts.noTap ? CLAUDE_ACP_BIN : "node",
        args: opts.noTap ? [] : [ACP_TAP_SCRIPT, "--agent", "claude", "--audit", auditFile, "--target", CLAUDE_ACP_BIN],
        env: claudeEnv,
        default_model: opts.claudeDefaultModel,
        model_override: opts.claudeModelOverride,
        fs: opts.claudeFs,
        terminal: opts.claudeTerminal,
      });
    } else if (slug === "codex") {
      const codexEnv: Record<string, string> = {
        CODEX_HOME: codexHome,
        MCP_AUDIT_FILE: mcpAuditPath,
        ...(codexAuth ? { OPENAI_API_KEY: "emulate-test" } : {}),
        ...(opts.codexExtraEnv ?? {}),
      };
      configuredAgents.push({
        slug: "codex",
        name: "Codex",
        command: opts.noTap ? CODEX_ACP_BIN : "node",
        args: opts.noTap ? [] : [ACP_TAP_SCRIPT, "--agent", "codex", "--audit", auditFile, "--target", CODEX_ACP_BIN],
        env: codexEnv,
        default_model: opts.codexDefaultModel,
        model_override: opts.codexModelOverride,
        fs: opts.codexFs,
        terminal: opts.codexTerminal,
      });
    }
  }

  if (opts.extraAgents) {
    configuredAgents.push(...opts.extraAgents);
  }

  if (!opts.skipConfigWrite) {
    const defaultAgent = opts.defaultAgent ?? selectedAgents[0] ?? "claude";
    const configLines: string[] = [];
    if (configuredAgents.length > 0) {
      configLines.push(`agent = ${tomlStr(defaultAgent)}`);
    }
    if (opts.yolo) {
      configLines.push("yolo = true");
    }
    if (opts.fs !== undefined) {
      configLines.push(`fs = ${tomlFs(opts.fs)}`);
    }
    if (opts.terminal !== undefined) {
      configLines.push(`terminal = ${opts.terminal ? "true" : "false"}`);
    }
    for (const agent of configuredAgents) {
      configLines.push("");
      configLines.push(renderAgentToml(agent));
    }
    for (const server of opts.mcpServers ?? []) {
      configLines.push("");
      configLines.push(renderMcpToml(server));
    }
    writeFileSync(acpcConfigPath, configLines.join("\n") + "\n", "utf8");
  }

  const env = buildIsolatedBaseEnv({
    homeDir,
    xdgConfig,
    xdgData,
    xdgState,
    xdgCache,
    acpcHome,
    acpcConfigPath,
    extraBinDirs: opts.extraBinDirs,
  });

  return {
    root,
    homeDir,
    acpcHome,
    acpcConfigPath,
    claudeConfigDir,
    codexHome,
    workspaceDir,
    extraWorkspaceDir,
    auditDir,
    mcpAuditPath,
    env,
    writeAcpcConfig(toml: string) {
      writeFileSync(acpcConfigPath, toml, "utf8");
    },
    readAcpcConfig(): string {
      return readFileSync(acpcConfigPath, "utf8");
    },
    writeCodexHomeConfig(toml: string) {
      writeFileSync(join(codexHome, "config.toml"), toml, "utf8");
    },
    writeAcpcCodexConfig(toml: string) {
      writeFileSync(join(acpcHome, "codex", "config.toml"), toml, "utf8");
    },
    readAcpcCodexConfig(): string {
      const p = join(acpcHome, "codex", "config.toml");
      return existsSync(p) ? readFileSync(p, "utf8") : "";
    },
    readAcpAudit(agentSlug: string): AcpAuditEntry[] {
      const p = join(auditDir, `acp-${agentSlug}.jsonl`);
      if (!existsSync(p)) return [];
      return readFileSync(p, "utf8")
        .split("\n")
        .filter((l) => l.trim().length > 0)
        .map((l) => JSON.parse(l) as AcpAuditEntry);
    },
    clearAcpAudit(agentSlug?: string) {
      const slugs = agentSlug ? [agentSlug] : ["claude", "codex"];
      for (const s of slugs) {
        const p = join(auditDir, `acp-${s}.jsonl`);
        if (existsSync(p)) {
          writeFileSync(p, "", "utf8");
        }
      }
    },
    readMcpAudit(): Array<Record<string, unknown>> {
      if (!existsSync(mcpAuditPath)) return [];
      return readFileSync(mcpAuditPath, "utf8")
        .split("\n")
        .filter((l) => l.trim().length > 0)
        .map((l) => JSON.parse(l) as Record<string, unknown>);
    },
    cleanup() {
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    },
  };
}
