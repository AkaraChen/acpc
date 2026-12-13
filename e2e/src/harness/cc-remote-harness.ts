import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "vitest";
import { RESULTS_DIR } from "./evidence.js";
import {
  ACP_TAP_SCRIPT,
  CLAUDE_ACP_BIN,
  CLAUDE_CLI_BIN,
  CODEX_ACP_BIN,
  createSandbox,
  type AgentEntryOptions,
  type FsCapabilityOption,
  type McpServerEntryOptions,
  type Sandbox,
} from "./sandbox.js";

const DEFAULT_CC_REMOTE_BUILD_DIR = join(tmpdir(), "cc-remote-build-966");
const LOCAL_CC_REMOTE_REPO = "/home/akrc/Developer/cc-remote";
const CC_REMOTE_GIT_URL = "https://github.com/AkaraChen/cc-remote.git";
const REQUIRED_CC_REMOTE_ANCESTOR = "95f5d79";

function checkCcRemoteBinary(binPath: string): string | null {
  if (!existsSync(binPath)) return null;
  try {
    const out = execFileSync(binPath, ["--version"], { encoding: "utf8", timeout: 5_000 }).trim();
    return out.includes("claude-agent-acp 0.117.1") ? out : null;
  } catch {
    return null;
  }
}

export function ensureCcRemoteBinary(): { binPath: string; version: string } {
  const envBin = process.env.CC_REMOTE_BIN;
  if (envBin) {
    const ver = checkCcRemoteBinary(envBin);
    if (!ver) {
      throw new Error(`CC_REMOTE_BIN=${envBin} missing or invalid --version (expected claude-agent-acp 0.117.1)`);
    }
    return { binPath: envBin, version: ver };
  }
  const defaultBin = join(DEFAULT_CC_REMOTE_BUILD_DIR, "dist", "cc-remote");
  const existingVer = checkCcRemoteBinary(defaultBin);
  if (existingVer) {
    return { binPath: defaultBin, version: existingVer };
  }
  rmSync(DEFAULT_CC_REMOTE_BUILD_DIR, { recursive: true, force: true });
  mkdirSync(DEFAULT_CC_REMOTE_BUILD_DIR, { recursive: true });
  execFileSync(
    "git",
    ["clone", "--reference-if-able", LOCAL_CC_REMOTE_REPO, "--branch", "main", CC_REMOTE_GIT_URL, DEFAULT_CC_REMOTE_BUILD_DIR],
    { stdio: "inherit" },
  );
  execFileSync("git", ["-C", DEFAULT_CC_REMOTE_BUILD_DIR, "merge-base", "--is-ancestor", REQUIRED_CC_REMOTE_ANCESTOR, "HEAD"], {
    stdio: "inherit",
  });
  execFileSync("bun", ["install", "--frozen-lockfile"], { cwd: DEFAULT_CC_REMOTE_BUILD_DIR, stdio: "inherit" });
  execFileSync("bun", ["run", "compile"], { cwd: DEFAULT_CC_REMOTE_BUILD_DIR, stdio: "inherit" });
  const builtVer = checkCcRemoteBinary(defaultBin);
  if (!builtVer) {
    throw new Error(`Built ${defaultBin} but --version did not match claude-agent-acp 0.117.1`);
  }
  return { binPath: defaultBin, version: builtVer };
}

export type TrackKind = "native" | "cc-remote";
export type CapabilityMode = "OFF" | "ON";

export const LOCAL_CC_TOOLS = new Set([
  "Read",
  "Write",
  "Edit",
  "Bash",
  "PowerShell",
  "Glob",
  "Grep",
  "NotebookEdit",
]);

const RG_BIN_DIR =
  "/home/akrc/.local/share/fnm/node-versions/v24.20.0/installation/lib/node_modules/command-code/node_modules/@vscode/ripgrep-linux-x64/bin";

const TOOLCHAIN_PATH = [
  ...(existsSync(RG_BIN_DIR) ? [RG_BIN_DIR] : []),
  "/home/akrc/.bun/bin",
  "/home/akrc/.local/share/fnm/node-versions/v24.20.0/installation/bin",
  "/home/akrc/.local/bin",
  "/home/akrc/.cargo/bin",
  "/usr/local/bin",
  "/usr/bin",
  "/bin",
].join(":");

export function trackTool(track: TrackKind, name: string): string {
  if (track === "cc-remote" && LOCAL_CC_TOOLS.has(name)) {
    return `mcp__cc__${name}`;
  }
  return name;
}

export function resolveCcRemoteBin(): { binPath: string; version: string } {
  return ensureCcRemoteBinary();
}

export interface CcRemoteSandboxOptions {
  emulateUrl?: string;
  agents?: Array<"cc-remote" | "claude" | "codex">;
  defaultAgent?: "cc-remote" | "claude" | "codex";
  useDaemon?: boolean;
  yolo?: boolean;
  fs?: FsCapabilityOption;
  terminal?: boolean;
  ccRemoteFs?: FsCapabilityOption;
  ccRemoteTerminal?: boolean;
  claudeFs?: FsCapabilityOption;
  claudeTerminal?: boolean;
  codexFs?: FsCapabilityOption;
  codexTerminal?: boolean;
  skipClaudeSettings?: boolean;
  skipRemoteClaudeSettings?: boolean;
  claudeExtraEnv?: Record<string, string>;
  ccRemoteExtraLocalEnv?: Record<string, string>;
  ccRemoteExtraRemoteEnv?: Record<string, string>;
  mcpServers?: McpServerEntryOptions[];
  extraBinDirs?: string[];
  noTap?: boolean;
  gitInit?: boolean;
  workspaceName?: string;
}

export interface CcRemoteSandbox extends Sandbox {
  ccRemoteBin: string;
  ccRemoteVersion: string;
  runToken: string;
  remoteHomeDir: string;
  remoteClaudeConfigDir: string;
  ccRemoteCacheDir: string;
  sshWrapperPath: string;
  sshAllPidsPath: string;
  sshAttachPidsPath: string;
  useDaemon: boolean;
  readSshAllPids(): number[];
  readSshAttachPids(): number[];
  clearSshPids(): void;
  installRemoteDaemon(): string;
  stopRemoteDaemon(): string;
  remoteDaemonStatus(): string;
  runCcRemoteCli(args: string[], cwd?: string): { status: number; stdout: string; stderr: string };
  wipeRemoteProjects(): void;
}

export function createCcRemoteSandbox(opts: CcRemoteSandboxOptions = {}): CcRemoteSandbox {
  const { binPath: ccRemoteBin, version: ccRemoteVersion } = resolveCcRemoteBin();
  const runToken = `acpc-ccr-${randomUUID()}`;
  const useDaemon = opts.useDaemon ?? false;
  const selected = opts.agents ?? ["cc-remote"];
  const defaultAgent = opts.defaultAgent ?? selected[0] ?? "cc-remote";

  // Pre-seed base sandbox first without writing config so we can compute exact paths and write config.toml cleanly.
  const base = createSandbox({
    emulateUrl: opts.emulateUrl,
    yolo: opts.yolo,
    fs: opts.fs,
    terminal: opts.terminal,
    mcpServers: opts.mcpServers,
    extraBinDirs: opts.extraBinDirs,
    noTap: opts.noTap,
    gitInit: opts.gitInit,
    skipClaudeSettings: opts.skipClaudeSettings,
    skipConfigWrite: true,
  });

  if (opts.workspaceName) {
    const customWs = join(base.root, opts.workspaceName);
    mkdirSync(customWs, { recursive: true });
    if (opts.gitInit !== false) {
      execFileSync("git", ["init", "-q"], { cwd: customWs });
      execFileSync("git", ["config", "user.email", "e2e@acpc.local"], { cwd: customWs });
      execFileSync("git", ["config", "user.name", "ACPC E2E"], { cwd: customWs });
    }
    base.workspaceDir = customWs;
  }

  const remoteHomeDir = join(base.root, "remote-home");
  const remoteClaudeConfigDir = join(remoteHomeDir, ".claude");
  const remoteBinDir = join(remoteHomeDir, ".local", "bin");
  const ccRemoteCacheDir = join(base.root, "cc-remote-cache");
  const sshWrapperPath = join(base.root, "cc-remote-ssh.sh");
  const sshAllPidsPath = join(base.auditDir, "ssh-all.pids");
  const sshAttachPidsPath = join(base.auditDir, "ssh-attach.pids");

  for (const dir of [
    remoteHomeDir,
    remoteClaudeConfigDir,
    remoteBinDir,
    join(remoteHomeDir, ".config"),
    join(remoteHomeDir, ".cache"),
    join(remoteHomeDir, ".local", "share"),
    join(remoteHomeDir, ".local", "state"),
    ccRemoteCacheDir,
  ]) {
    mkdirSync(dir, { recursive: true });
  }

  // Expose real claude CLI on remote host PATH only inside remoteHomeDir/.local/bin.
  symlinkSync(CLAUDE_CLI_BIN, join(remoteBinDir, "claude"));

  if (!opts.skipRemoteClaudeSettings && !opts.skipClaudeSettings) {
    const settingsJson = JSON.stringify({ permissions: { defaultMode: "default" } }, null, 2);
    writeFileSync(join(remoteClaudeConfigDir, "settings.json"), settingsJson + "\n", "utf8");
  }

  const extraPathPrefix = opts.extraBinDirs && opts.extraBinDirs.length > 0 ? `${opts.extraBinDirs.join(":")}:` : "";
  const remotePath = `${extraPathPrefix}${remoteBinDir}:${TOOLCHAIN_PATH}`;

  const extraRemoteEnvExports = Object.entries(opts.ccRemoteExtraRemoteEnv ?? {})
    .map(([k, v]) => `export ${k}=${JSON.stringify(v)}`)
    .join("\n");

  const sshScript = `#!/bin/sh
echo "$$" >> ${JSON.stringify(sshAllPidsPath)}
case "$*" in
  *attach*) echo "$$" >> ${JSON.stringify(sshAttachPidsPath)} ;;
esac
while [ $# -gt 1 ]; do
  case "$1" in
    -o|-p|-i|-l|-c|-b|-D|-E|-F|-I|-J|-L|-m|-O|-Q|-R|-S|-W|-w) shift 2 ;;
    -*) shift ;;
    *) shift; break ;;
  esac
done
export HOME=${JSON.stringify(remoteHomeDir)}
export CLAUDE_CONFIG_DIR=${JSON.stringify(remoteClaudeConfigDir)}
export XDG_CONFIG_HOME=${JSON.stringify(join(remoteHomeDir, ".config"))}
export XDG_CACHE_HOME=${JSON.stringify(join(remoteHomeDir, ".cache"))}
export XDG_DATA_HOME=${JSON.stringify(join(remoteHomeDir, ".local", "share"))}
export XDG_STATE_HOME=${JSON.stringify(join(remoteHomeDir, ".local", "state"))}
export CC_REMOTE_NO_SYSTEMD="1"
export PATH=${JSON.stringify(remotePath)}
${opts.emulateUrl ? `export ANTHROPIC_BASE_URL=${JSON.stringify(opts.emulateUrl)}\nexport ANTHROPIC_API_KEY="emulate-test"\nexport ANTHROPIC_DEFAULT_OPUS_MODEL="claude-opus-4-6"\nexport ANTHROPIC_DEFAULT_SONNET_MODEL="claude-sonnet-4-6"\nexport ANTHROPIC_DEFAULT_HAIKU_MODEL="claude-haiku-4-5"\nexport ANTHROPIC_DEFAULT_FABLE_MODEL="claude-opus-4-7"` : ""}
export ENABLE_TOOL_SEARCH="false"
export CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC="1"
export CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION="false"
export DISABLE_TELEMETRY="1"
export DISABLE_ERROR_REPORTING="1"
export DISABLE_AUTOUPDATER="1"
export ACPC_E2E_RUN_TOKEN=${JSON.stringify(runToken)}
${extraRemoteEnvExports}
cd ${JSON.stringify(remoteHomeDir)}
exec sh -c "$1"
`;
  writeFileSync(sshWrapperPath, sshScript, "utf8");
  chmodSync(sshWrapperPath, 0o755);

  base.env.PATH = remotePath;
  base.env.ACPC_E2E_RUN_TOKEN = runToken;
  base.env.CC_REMOTE_NO_SYSTEMD = "1";

  const agentEntries: AgentEntryOptions[] = [];
  for (const slug of selected) {
    const auditFile = join(base.auditDir, `acp-${slug}.jsonl`);
    if (slug === "cc-remote") {
      const localCcRemoteEnv: Record<string, string> = {
        PATH: remotePath,
        HOME: base.homeDir,
        CLAUDE_CONFIG_DIR: base.claudeConfigDir,
        CC_REMOTE_SSH: sshWrapperPath,
        CC_REMOTE_CACHE_DIR: ccRemoteCacheDir,
        CC_REMOTE_NO_SYSTEMD: "1",
        CC_REMOTE_DAEMON: useDaemon ? "1" : "off",
        MCP_AUDIT_FILE: base.mcpAuditPath,
        ACPC_E2E_RUN_TOKEN: runToken,
        ...(opts.ccRemoteExtraLocalEnv ?? {}),
      };
      agentEntries.push({
        slug: "cc-remote",
        name: "Claude Remote",
        command: opts.noTap ? ccRemoteBin : "node",
        args: opts.noTap
          ? ["--host", "e2e-remote"]
          : [ACP_TAP_SCRIPT, "--agent", "cc-remote", "--audit", auditFile, "--target", ccRemoteBin, "--", "--host", "e2e-remote"],
        env: localCcRemoteEnv,
        fs: opts.ccRemoteFs,
        terminal: opts.ccRemoteTerminal,
      });
    } else if (slug === "claude") {
      const claudeEnv: Record<string, string> = {
        PATH: remotePath,
        CLAUDE_CONFIG_DIR: base.claudeConfigDir,
        CLAUDE_CODE_EXECUTABLE: CLAUDE_CLI_BIN,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: "false",
        DISABLE_TELEMETRY: "1",
        DISABLE_ERROR_REPORTING: "1",
        DISABLE_AUTOUPDATER: "1",
        ENABLE_TOOL_SEARCH: "false",
        ANTHROPIC_DEFAULT_OPUS_MODEL: "claude-opus-4-6",
        ANTHROPIC_DEFAULT_SONNET_MODEL: "claude-sonnet-4-6",
        ANTHROPIC_DEFAULT_HAIKU_MODEL: "claude-haiku-4-5",
        ANTHROPIC_DEFAULT_FABLE_MODEL: "claude-opus-4-7",
        MCP_AUDIT_FILE: base.mcpAuditPath,
        ACPC_E2E_RUN_TOKEN: runToken,
        ...(opts.emulateUrl
          ? {
              ANTHROPIC_BASE_URL: opts.emulateUrl,
              ANTHROPIC_API_KEY: "emulate-test",
            }
          : {}),
        ...(opts.claudeExtraEnv ?? {}),
      };
      agentEntries.push({
        slug: "claude",
        name: "Claude",
        command: opts.noTap ? CLAUDE_ACP_BIN : "node",
        args: opts.noTap ? [] : [ACP_TAP_SCRIPT, "--agent", "claude", "--audit", auditFile, "--target", CLAUDE_ACP_BIN],
        env: claudeEnv,
        fs: opts.claudeFs,
        terminal: opts.claudeTerminal,
      });
    } else if (slug === "codex") {
      agentEntries.push({
        slug: "codex",
        name: "Codex",
        command: opts.noTap ? CODEX_ACP_BIN : "node",
        args: opts.noTap ? [] : [ACP_TAP_SCRIPT, "--agent", "codex", "--audit", auditFile, "--target", CODEX_ACP_BIN],
        env: {
          CODEX_HOME: base.codexHome,
          OPENAI_API_KEY: "emulate-test",
          MCP_AUDIT_FILE: base.mcpAuditPath,
          ACPC_E2E_RUN_TOKEN: runToken,
        },
        fs: opts.codexFs,
        terminal: opts.codexTerminal,
      });
    }
  }

  const tomlStr = (v: string) => JSON.stringify(v);
  const tomlInline = (obj: Record<string, string>) =>
    `{ ${Object.entries(obj).map(([k, v]) => `${/^[A-Za-z0-9_-]+$/.test(k) ? k : tomlStr(k)} = ${tomlStr(v)}`).join(", ")} }`;
  const tomlArr = (arr: string[]) => `[${arr.map(tomlStr).join(", ")}]`;
  const tomlFs = (fs: FsCapabilityOption) => {
    if (typeof fs === "boolean") return fs ? "true" : "false";
    const p: string[] = [];
    if (fs.read_text_file !== undefined) p.push(`read_text_file = ${fs.read_text_file}`);
    if (fs.write_text_file !== undefined) p.push(`write_text_file = ${fs.write_text_file}`);
    return `{ ${p.join(", ")} }`;
  };

  const lines: string[] = [];
  if (agentEntries.length > 0) lines.push(`agent = ${tomlStr(defaultAgent)}`);
  if (opts.yolo) lines.push("yolo = true");
  if (opts.fs !== undefined) lines.push(`fs = ${tomlFs(opts.fs)}`);
  if (opts.terminal !== undefined) lines.push(`terminal = ${opts.terminal}`);
  for (const a of agentEntries) {
    lines.push("", "[[agents]]", `slug = ${tomlStr(a.slug)}`);
    if (a.name) lines.push(`name = ${tomlStr(a.name)}`);
    lines.push(`command = ${tomlStr(a.command)}`);
    if (a.args?.length) lines.push(`args = ${tomlArr(a.args)}`);
    if (a.env && Object.keys(a.env).length > 0) lines.push(`env = ${tomlInline(a.env)}`);
    if (a.fs !== undefined) lines.push(`fs = ${tomlFs(a.fs)}`);
    if (a.terminal !== undefined) lines.push(`terminal = ${a.terminal}`);
  }
  for (const srv of opts.mcpServers ?? []) {
    lines.push("", "[[mcp_servers]]", `name = ${tomlStr(srv.name)}`);
    if (srv.command !== undefined) lines.push(`command = ${tomlStr(srv.command)}`);
    if (srv.args?.length) lines.push(`args = ${tomlArr(srv.args)}`);
    if (srv.env && Object.keys(srv.env).length > 0) lines.push(`env = ${tomlInline(srv.env)}`);
    if (srv.url !== undefined) lines.push(`url = ${tomlStr(srv.url)}`);
    if (srv.transport !== undefined) lines.push(`transport = ${tomlStr(srv.transport)}`);
    if (srv.headers && Object.keys(srv.headers).length > 0) lines.push(`headers = ${tomlInline(srv.headers)}`);
  }
  base.writeAcpcConfig(lines.join("\n") + "\n");

  const readPidFile = (p: string): number[] => {
    if (!existsSync(p)) return [];
    return readFileSync(p, "utf8")
      .split("\n")
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isInteger(n) && n > 0);
  };

  const runRemoteShell = (cmd: string): string => {
    const res = spawnSync(sshWrapperPath, ["e2e-remote", cmd], {
      encoding: "utf8",
      timeout: 15_000,
    });
    if (res.status !== 0) {
      throw new Error(`Remote ssh command failed (${res.status}): ${cmd}\nstdout=${res.stdout}\nstderr=${res.stderr}`);
    }
    return (res.stdout ?? "").trim();
  };

  const stopRemoteDaemon = (): string => {
    if (!existsSync(join(remoteHomeDir, ".cc-remote", "daemon.sock"))) {
      return "daemon: not running";
    }
    try {
      return runRemoteShell(`${JSON.stringify(ccRemoteBin)} daemon stop`);
    } catch {
      const pidFile = join(remoteHomeDir, ".cc-remote", "daemon.pid");
      if (existsSync(pidFile)) {
        const pid = Number(readFileSync(pidFile, "utf8").trim());
        if (pid > 0) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {}
        }
      }
      return "daemon: force killed";
    }
  };

  const origCleanup = base.cleanup.bind(base);

  return {
    ...base,
    ccRemoteBin,
    ccRemoteVersion,
    runToken,
    remoteHomeDir,
    remoteClaudeConfigDir,
    ccRemoteCacheDir,
    sshWrapperPath,
    sshAllPidsPath,
    sshAttachPidsPath,
    useDaemon,
    readSshAllPids: () => readPidFile(sshAllPidsPath),
    readSshAttachPids: () => readPidFile(sshAttachPidsPath),
    clearSshPids: () => {
      if (existsSync(sshAllPidsPath)) writeFileSync(sshAllPidsPath, "", "utf8");
      if (existsSync(sshAttachPidsPath)) writeFileSync(sshAttachPidsPath, "", "utf8");
    },
    installRemoteDaemon: () => {
      const out = runRemoteShell(`${JSON.stringify(ccRemoteBin)} daemon install`);
      return out;
    },
    stopRemoteDaemon,
    remoteDaemonStatus: () => runRemoteShell(`${JSON.stringify(ccRemoteBin)} daemon status`),
    runCcRemoteCli: (args: string[], cwd = base.workspaceDir) => {
      const res = spawnSync(ccRemoteBin, args, {
        cwd,
        env: {
          ...base.env,
          HOME: base.homeDir,
          CLAUDE_CONFIG_DIR: base.claudeConfigDir,
          CC_REMOTE_SSH: sshWrapperPath,
          CC_REMOTE_CACHE_DIR: ccRemoteCacheDir,
          CC_REMOTE_NO_SYSTEMD: "1",
          CC_REMOTE_DAEMON: useDaemon ? "1" : "off",
        },
        encoding: "utf8",
        timeout: 20_000,
      });
      return { status: res.status ?? -1, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
    },
    wipeRemoteProjects: () => {
      rmSync(join(remoteClaudeConfigDir, "projects"), { recursive: true, force: true });
    },
    cleanup: () => {
      stopRemoteDaemon();
      // Ensure any attach/ssh children spawned with this runToken are terminated before deleting temp dirs.
      for (const proc of scanProcByRunToken(runToken)) {
        try {
          process.kill(proc.pid, "SIGKILL");
        } catch {}
      }
      origCleanup();
    },
  };
}

export interface ProcMatch {
  pid: number;
  comm: string;
  state: string;
  cmdline: string;
}

export function scanProcByRunToken(runToken: string): ProcMatch[] {
  const matches: ProcMatch[] = [];
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    if (pid === process.pid) continue;
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const rparen = stat.lastIndexOf(")");
      const state = rparen !== -1 ? stat.slice(rparen + 2, rparen + 3) : "";
      if (state === "Z" || state === "X") continue;
      const environ = readFileSync(`/proc/${pid}/environ`, "utf8");
      if (!environ.includes(`ACPC_E2E_RUN_TOKEN=${runToken}`)) continue;
      const comm = readFileSync(`/proc/${pid}/comm`, "utf8").trim();
      const cmdline = readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " ").trim();
      matches.push({ pid, comm, state, cmdline });
    } catch {
      // process exited or unreadable
    }
  }
  return matches;
}

export async function assertZeroOrphanProcesses(runToken: string, timeoutMs = 6_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let last: ProcMatch[] = [];
  while (Date.now() < deadline) {
    last = scanProcByRunToken(runToken);
    if (last.length === 0) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(
    `Found ${last.length} orphan process(es) with ACPC_E2E_RUN_TOKEN=${runToken}: ${JSON.stringify(last)}`,
  );
}

export function assertZeroCcRemoteLeaks(opts: {
  acpAudit?: unknown;
  appNotifications?: unknown;
  tuiText?: string;
  remoteHomeDir?: string;
  localFileBasenames?: string[];
}): void {
  const blobs = [
    opts.acpAudit ? JSON.stringify(opts.acpAudit) : "",
    opts.appNotifications ? JSON.stringify(opts.appNotifications) : "",
    opts.tuiText ?? "",
  ];
  for (const blob of blobs) {
    if (!blob) continue;
    expect(blob).not.toContain("mcp__cc__");
    expect(blob).not.toContain("/.cc-remote/ws/");
  }
  if (opts.acpAudit && Array.isArray(opts.acpAudit)) {
    for (const entry of opts.acpAudit as Array<{ msg?: Record<string, unknown> }>) {
      const json = JSON.stringify(entry.msg ?? {});
      expect(json).not.toMatch(/"name"\s*:\s*"cc"/);
      expect(json).not.toMatch(/"mcpServer"\s*:\s*\{[^}]*"name"\s*:\s*"cc"/);
    }
  }
  if (opts.remoteHomeDir && opts.localFileBasenames && opts.localFileBasenames.length > 0) {
    const wsRoot = join(opts.remoteHomeDir, ".cc-remote", "ws");
    if (existsSync(wsRoot)) {
      const walk = (dir: string, acc: string[]) => {
        for (const ent of readdirSync(dir, { withFileTypes: true })) {
          const full = join(dir, ent.name);
          if (ent.isDirectory()) walk(full, acc);
          else acc.push(ent.name);
        }
        return acc;
      };
      const remoteFiles = walk(wsRoot, []);
      for (const localName of opts.localFileBasenames) {
        expect(remoteFiles).not.toContain(localName);
      }
    }
  }
}

export interface DiffComparisonRecord {
  id: string;
  scenario: string;
  capabilityMode: CapabilityMode;
  title: string;
  verdict: "parity" | "cc-remote-bug" | "acpc-bug" | "both-bug" | "expected-diff";
  nativeSummary: unknown;
  ccRemoteSummary: unknown;
  notes: string;
}

export interface AttributionFinding {
  id: string;
  scenario: string;
  owner: "cc-remote" | "acpc" | "info";
  severity: "high" | "medium" | "low";
  title: string;
  capabilityMode: "OFF" | "ON" | "BOTH";
  symptom: string;
  nativeBehavior: string;
  ccRemoteBehavior: string;
  acpTapDiff: string;
  sourceLocation: string;
  rootCause: string;
  fixRecommendation: string;
}

const DIFFS_FILE = join(RESULTS_DIR, "cc-remote-diffs.json");
const FINDINGS_FILE = join(RESULTS_DIR, "cc-remote-findings.json");

export function recordDiffComparison(rec: DiffComparisonRecord): void {
  mkdirSync(RESULTS_DIR, { recursive: true });
  const existing: DiffComparisonRecord[] = existsSync(DIFFS_FILE)
    ? (JSON.parse(readFileSync(DIFFS_FILE, "utf8")) as DiffComparisonRecord[])
    : [];
  const filtered = existing.filter((x) => x.id !== rec.id);
  filtered.push(rec);
  writeFileSync(DIFFS_FILE, JSON.stringify(filtered, null, 2), "utf8");
}

export function recordAttributionFinding(finding: AttributionFinding): void {
  mkdirSync(RESULTS_DIR, { recursive: true });
  const existing: AttributionFinding[] = existsSync(FINDINGS_FILE)
    ? (JSON.parse(readFileSync(FINDINGS_FILE, "utf8")) as AttributionFinding[])
    : [];
  const filtered = existing.filter((x) => x.id !== finding.id);
  filtered.push(finding);
  writeFileSync(FINDINGS_FILE, JSON.stringify(filtered, null, 2), "utf8");
}

export function isPidAlive(pid: number): boolean {
  const procStat = `/proc/${pid}/stat`;
  if (!existsSync(procStat)) return false;
  try {
    const stat = readFileSync(procStat, "utf8");
    const rparen = stat.lastIndexOf(")");
    const state = rparen !== -1 ? stat.slice(rparen + 2, rparen + 3) : "";
    return state !== "Z" && state !== "X";
  } catch {
    return false;
  }
}

export async function waitForPidGone(pid: number, timeoutMs = 5_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 40));
  }
  return !isPidAlive(pid);
}
