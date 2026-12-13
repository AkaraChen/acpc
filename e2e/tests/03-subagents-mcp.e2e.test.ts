import { spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertComposerUnlocked,
  assertDefaultHeader,
  summarizeAcpAudit,
  summarizeEmulateCalls,
} from "../src/harness/assertions.js";
import { EmulateController } from "../src/harness/emulate-controller.js";
import { recordEvidence } from "../src/harness/evidence.js";
import { AppServerClient } from "../src/harness/protocol-harness.js";
import { withClaudeBgHelpers } from "../src/harness/rules.js";
import {
  ACPC_BIN,
  createSandbox,
  TEST_MCP_SERVER_SCRIPT,
  type Sandbox,
} from "../src/harness/sandbox.js";
import { TuiSession } from "../src/harness/tui-harness.js";

async function startHttpMcpServer(
  mode: "--http" | "--sse",
  auditPath: string,
): Promise<{ port: number; url: string; stop: () => Promise<void> }> {
  const proc = spawn(process.execPath, [TEST_MCP_SERVER_SCRIPT, mode, "0"], {
    env: { ...process.env, MCP_AUDIT_FILE: auditPath },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const port = await new Promise<number>((resolve, reject) => {
    let errBuf = "";
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for MCP server ${mode}: ${errBuf}`)), 10_000);
    proc.stderr.setEncoding("utf8");
    proc.stderr.on("data", (chunk: string) => {
      errBuf += chunk;
      for (const line of errBuf.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed) as { ready?: boolean; port?: number };
          if (parsed.ready && typeof parsed.port === "number") {
            clearTimeout(timer);
            resolve(parsed.port);
            return;
          }
        } catch {
          // ignore non-JSON stderr line
        }
      }
    });
    proc.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`MCP server exited early (${code}): ${errBuf}`));
    });
  });

  const url = mode === "--http" ? `http://127.0.0.1:${port}/mcp` : `http://127.0.0.1:${port}/sse`;
  return {
    port,
    url,
    stop: async () => {
      proc.kill("SIGTERM");
      await new Promise<void>((resolve) => proc.once("exit", () => resolve()));
    },
  };
}

function seedSubagentWorkspace(wsDir: string) {
  mkdirSync(join(wsDir, "src"), { recursive: true });
  const aPath = join(wsDir, "src", "alpha.ts");
  const bPath = join(wsDir, "src", "beta.ts");
  writeFileSync(aPath, "export const ALPHA = 'OK_ALPHA'; // SUBAGENT_MARKER\n", "utf8");
  writeFileSync(bPath, "export const BETA = 'OK_BETA';\n", "utf8");
  return { aPath, bPath };
}

describe("剧本 3：多子代理折叠与外部 MCP 协同", () => {
  let emu: EmulateController | null = null;
  let sandbox: Sandbox | null = null;
  const stops: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (stops.length > 0) {
      const fn = stops.pop()!;
      await fn().catch(() => {});
    }
    if (sandbox) {
      sandbox.cleanup();
      sandbox = null;
    }
    if (emu) {
      await emu.close();
      emu = null;
    }
  });

  function claudeSubagentRules(files: { aPath: string; bPath: string }, promptMarker: string) {
    return withClaudeBgHelpers([
      // Main agent spawns synchronous subagent (has AskUserQuestion; subagent does not)
      {
        id: "s3-claude-main-spawn",
        match: { format: "anthropic-messages", textContains: promptMarker, tool: "AskUserQuestion", hasToolResult: false },
        times: 1,
        reply: [
          {
            type: "tool_call",
            name: "Agent",
            arguments: {
              description: "Explore auth module via subagent",
              subagent_type: "general-purpose",
              prompt: `SUBAGENT_MISSION_${promptMarker}: inspect alpha.ts, grep marker, read beta.ts`,
            },
          },
        ],
      },
      // Subagent calls (sequential tool calls with delay so card updates 1..3 tool calls live!)
      // Include intermediate streaming text before child tool calls to verify subagent text never leaks.
      {
        id: "s3-claude-sub-call1",
        match: {
          format: "anthropic-messages",
          textContains: `SUBAGENT_MISSION_${promptMarker}`,
          tool: "Bash",
          hasToolResult: false,
        },
        times: 1,
        timing: { chunkDelayMs: 60 },
        reply: [
          { type: "text", text: "SUBAGENT_INTERMEDIATE_STREAM_TEXT" },
          { type: "tool_call", name: "Read", arguments: { file_path: files.aPath } },
        ],
      },
      {
        id: "s3-claude-sub-call2",
        match: {
          format: "anthropic-messages",
          textContains: `SUBAGENT_MISSION_${promptMarker}`,
          tool: "Bash",
          hasToolResult: true,
        },
        times: 1,
        timing: { chunkDelayMs: 60 },
        reply: [{ type: "tool_call", name: "Grep", arguments: { pattern: "SUBAGENT_MARKER", path: dirname(files.aPath) } }],
      },
      {
        id: "s3-claude-sub-call3",
        match: {
          format: "anthropic-messages",
          textContains: `SUBAGENT_MISSION_${promptMarker}`,
          tool: "Bash",
          hasToolResult: true,
        },
        times: 1,
        timing: { chunkDelayMs: 60 },
        reply: [{ type: "tool_call", name: "Read", arguments: { file_path: files.bPath } }],
      },
      {
        id: "s3-claude-sub-final",
        match: {
          format: "anthropic-messages",
          textContains: `SUBAGENT_MISSION_${promptMarker}`,
          tool: "Bash",
          hasToolResult: true,
        },
        reply: [
          {
            type: "text",
            text: "SUBAGENT_SECRET_TEXT_957: summary returned to parent Agent only.",
          },
        ],
      },
      // Main agent final answer after Agent completes
      {
        id: "s3-claude-main-final",
        match: { format: "anthropic-messages", textContains: promptMarker, tool: "AskUserQuestion", hasToolResult: true },
        reply: [
          {
            type: "text",
            text: "MAIN_AGENT_FINAL_REPORT: 外部与子代理排查均已完成。",
          },
        ],
      },
    ]);
  }

  it("Claude 栈 [协议层 + 真实 TUI 层]: Agent 多子代理折叠实时刷新(1..3 tool calls)且子代理文本不泄漏", async () => {
    emu = await EmulateController.start();
    sandbox = createSandbox({
      emulateUrl: emu.url,
      defaultAgent: "claude",
      agents: ["claude"],
      yolo: true,
      claudeExtraEnv: { CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1" },
    });
    const files = seedSubagentWorkspace(sandbox.workspaceDir);
    await emu.setRules(claudeSubagentRules(files, "S3_SUB_PROTO"));

    // 1. Protocol layer
    {
      const client = AppServerClient.start(sandbox, { agent: "claude", yolo: true });
      await client.initialize();
      const started = await client.request<{ thread: { id: string } }>("thread/start", { cwd: sandbox.workspaceDir });
      const mark = client.mark();
      await client.request("turn/start", {
        threadId: started.thread.id,
        input: [{ type: "text", text: "S3_SUB_PROTO" }],
      });
      const done = await client.waitForNotification(
        "turn/completed",
        (p) => p.threadId === started.thread.id,
        60_000,
        mark,
      );
      const turn = done.params.turn as { status: string; items: Array<Record<string, unknown>> };
      expect(turn.status).toBe("completed");

      const notes = client.notifications.slice(mark);
      const progressTexts = notes
        .filter((n) => n.method === "item/started")
        .map((n) => n.params.item as Record<string, unknown>)
        .filter((item) => item?.type === "dynamicToolCall")
        .map((item) => {
          const ci = item.contentItems as Array<{ text?: string }> | undefined;
          return ci?.[0]?.text ?? "";
        })
        .filter((t) => t.includes("tool call"));

      expect(progressTexts.some((t) => /^1 tool call · /.test(t))).toBe(true);
      expect(progressTexts.some((t) => /^2 tool calls · /.test(t))).toBe(true);
      expect(progressTexts.some((t) => /^3 tool calls · /.test(t))).toBe(true);

      // Subagent intermediate text NEVER leaks into main agentMessage deltas or final text
      const streamedAgentText = notes
        .filter((n) => n.method === "item/agentMessage/delta")
        .map((n) => String(n.params.delta ?? ""))
        .join("");
      expect(streamedAgentText).toContain("MAIN_AGENT_FINAL_REPORT");
      expect(streamedAgentText).not.toContain("SUBAGENT_INTERMEDIATE_STREAM_TEXT");
      expect(streamedAgentText).not.toContain("SUBAGENT_SECRET_TEXT_957");

      // Parent DynamicToolCall is the sole top-level tool card (child Read/Grep folded inside)
      const topLevelTools = turn.items.filter(
        (i) => i.type === "dynamicToolCall" || i.type === "commandExecution",
      );
      expect(topLevelTools.length).toBe(1);
      expect(topLevelTools[0].type).toBe("dynamicToolCall");

      const calls = await emu.getCalls();
      const acpAudit = sandbox.readAcpAudit("claude");
      recordEvidence({
        scenario: "S3",
        stack: "claude (anthropic-messages)",
        layer: "protocol",
        title: "Claude Agent 子代理多步工具折叠进展与文本隔离（协议层）",
        status: "passed",
        assertions: [
          "parentToolUseId 准确将 Read/Grep/Read 子工具调用折叠至父 DynamicToolCall",
          `父卡片实时进展序列涵盖: ${progressTexts.join(" -> ")}`,
          "SUBAGENT_SECRET_TEXT_957 未泄漏至任何 item/agentMessage/delta 或最终 AgentMessage",
        ],
        emulateSummary: summarizeEmulateCalls(calls),
        acpSummary: summarizeAcpAudit(acpAudit),
      });
      await client.close();
    }

    // 2. Real TUI layer (120x40)
    await emu.clearCalls();
    await emu.setRules(claudeSubagentRules(files, "S3_SUB_TUI"));
    const tui = TuiSession.start(sandbox, { args: ["-a", "claude", "--yolo"] });
    try {
      await tui.waitForText("permissions: YOLO mode", 30_000);
      assertComposerUnlocked(tui);
      await tui.submitPrompt("S3_SUB_TUI");

      const seenProgress = new Set<string>();
      let capturedRunningCard = false;
      const deadline = Date.now() + 50_000;
      while (Date.now() < deadline) {
        await tui.flush();
        const scr = tui.getScreenText();
        const match = scr.match(/\b([123] tool calls? · (?:now|last): [^\n]+)/g);
        if (match) {
          for (const m of match) seenProgress.add(m.trim());
          if (!capturedRunningCard && scr.includes("tool call")) {
            capturedRunningCard = true;
            await tui.captureFrame("s3-claude-subagent-folding", "S3", "claude", "S3 子代理父卡片实时折叠计数渲染");
          }
        }
        if (scr.includes("MAIN_AGENT_FINAL_REPORT")) {
          break;
        }
        await new Promise((r) => setTimeout(r, 40));
      }

      const finalScreen = await tui.waitForText("MAIN_AGENT_FINAL_REPORT", 10_000);
      const history = tui.getHistoryText();
      expect(seenProgress.size).toBeGreaterThanOrEqual(2);
      // Intermediate subagent streaming text never leaks anywhere into TUI; final Agent summary
      // stays nested inside the Called tool card (└ ...) rather than becoming a top-level • reply.
      expect(history).not.toContain("SUBAGENT_INTERMEDIATE_STREAM_TEXT");
      expect(history).not.toContain("• SUBAGENT_SECRET_TEXT_957");
      expect(finalScreen).toContain("• MAIN_AGENT_FINAL_REPORT");
      await tui.captureFrame("s3-claude-subagent-done", "S3", "claude", "S3 子代理完成后主回答与隔离结果");

      recordEvidence({
        scenario: "S3",
        stack: "claude (anthropic-messages)",
        layer: "tui",
        title: "Claude 真实 TUI 子代理实时进度刷新与消息隔离",
        status: "passed",
        assertions: [
          `真实终端观测到多阶段折叠刷新: ${[...seenProgress].join(" | ")}`,
          "SUBAGENT_INTERMEDIATE_STREAM_TEXT 未泄漏到终端屏幕；子代理终局摘要仅归拢在 Called 卡片内，主回复无污染",
        ],
        frameIds: ["s3-claude-subagent-folding", "s3-claude-subagent-done"],
      });

      await tui.pressCtrlD();
      await tui.waitForExit(10_000);
    } finally {
      await tui.dispose();
    }
  });

  it("双栈 [配置校验 & 协议层 + TUI]: [[mcp_servers]] PATH/相对路径解析/http+sse过滤与本地 MCP 工具闭环", async () => {
    emu = await EmulateController.start();
    const baseSandbox = createSandbox({ emulateUrl: emu.url, defaultAgent: "claude", agents: ["claude", "codex"] });
    const binDir = join(baseSandbox.root, "custom-bin");
    mkdirSync(binDir, { recursive: true });
    // Bare command on PATH
    const shimPath = join(binDir, "e2e-mcp-shim");
    writeFileSync(
      shimPath,
      `#!/usr/bin/env bash\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(TEST_MCP_SERVER_SCRIPT)} "$@"\n`,
      "utf8",
    );
    chmodSync(shimPath, 0o755);

    // Relative ./rel-mcp.mjs next to config.toml
    const cfgDir = dirname(baseSandbox.acpcConfigPath);
    const relScriptPath = join(cfgDir, "rel-mcp.mjs");
    writeFileSync(
      relScriptPath,
      `#!/usr/bin/env node\nimport { pathToFileURL } from "node:url";\nawait import(pathToFileURL(${JSON.stringify(TEST_MCP_SERVER_SCRIPT)}).href);\n`,
      "utf8",
    );
    chmodSync(relScriptPath, 0o755);

    // Validation checks on invalid [[mcp_servers]] definitions
    const badConfigs: Array<{ toml: string; expected: RegExp }> = [
      {
        toml: `[[agents]]\nslug = "claude"\ncommand = "echo"\n\n[[mcp_servers]]\nname = "bad"\ncommand = "echo"\nurl = "http://127.0.0.1:1/mcp"\n`,
        expected: /exactly one of.*command.*url/i,
      },
      {
        toml: `[[agents]]\nslug = "claude"\ncommand = "echo"\n\n[[mcp_servers]]\nname = "bad"\nurl = "https://example.com"\ntransport = "ws"\n`,
        expected: /transport must be.*http.*sse/i,
      },
      {
        toml: `[[agents]]\nslug = "claude"\ncommand = "echo"\n\n[[mcp_servers]]\nname = "bad"\ncommand = "echo"\ntransport = "http"\n`,
        expected: /transport.*headers.*only apply/i,
      },
      {
        toml: `[[agents]]\nslug = "claude"\ncommand = "echo"\n\n[[mcp_servers]]\nname = "missing"\ncommand = "nonexistent-mcp-bin-957"\n`,
        expected: /not found on PATH/i,
      },
    ];
    for (const c of badConfigs) {
      const badCfgPath = join(baseSandbox.root, "bad-mcp.toml");
      writeFileSync(badCfgPath, c.toml, "utf8");
      const res = spawnSync(ACPC_BIN, ["app-server"], {
        env: { ...baseSandbox.env, ACPC_CONFIG: badCfgPath },
        input: "",
        encoding: "utf8",
      });
      expect(res.status).not.toBe(0);
      expect(res.stderr).toMatch(c.expected);
    }
    baseSandbox.cleanup();

    // Start real HTTP + SSE MCP servers
    const httpSrv = await startHttpMcpServer("--http", join(emu.url.replace(/[^a-z0-9]/gi, "_")));
    stops.push(httpSrv.stop);
    const sseSrv = await startHttpMcpServer("--sse", join(emu.url.replace(/[^a-z0-9]/gi, "_")));
    stops.push(sseSrv.stop);

    const dummy = createSandbox({ emulateUrl: emu.url });
    const shimDir = join(dummy.root, "custom-bin");
    mkdirSync(shimDir, { recursive: true });
    dummy.cleanup();

    sandbox = createSandbox({
      emulateUrl: emu.url,
      defaultAgent: "claude",
      agents: ["claude", "codex"],
      yolo: true,
      extraBinDirs: [shimDir],
      mcpServers: [
        {
          name: "pathmcp",
          command: "e2e-mcp-shim",
          args: ["--stdio"],
        },
        {
          name: "relmcp",
          command: "./rel-mcp.mjs",
          args: ["--stdio"],
        },
        {
          name: "httpmcp",
          url: httpSrv.url,
          transport: "http",
          headers: { "X-E2E-Token": "mcp-secret-957" },
        },
        {
          name: "ssemcp",
          url: sseSrv.url,
          transport: "sse",
        },
      ],
    });
    // Populate shimDir and ./rel-mcp.mjs in this sandbox AND ensure stdio + http audit files point to sandbox.mcpAuditPath
    mkdirSync(shimDir, { recursive: true });
    const actualShim = join(shimDir, "e2e-mcp-shim");
    writeFileSync(
      actualShim,
      `#!/usr/bin/env bash\nexport MCP_AUDIT_FILE=${JSON.stringify(sandbox.mcpAuditPath)}\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(TEST_MCP_SERVER_SCRIPT)} "$@"\n`,
      "utf8",
    );
    chmodSync(actualShim, 0o755);
    const actualRel = join(dirname(sandbox.acpcConfigPath), "rel-mcp.mjs");
    writeFileSync(
      actualRel,
      `#!/usr/bin/env node\nprocess.env.MCP_AUDIT_FILE = ${JSON.stringify(sandbox.mcpAuditPath)};\nconst { pathToFileURL } = await import("node:url");\nawait import(pathToFileURL(${JSON.stringify(TEST_MCP_SERVER_SCRIPT)}).href);\n`,
      "utf8",
    );
    chmodSync(actualRel, 0o755);

    // Fix env on pathmcp & relmcp so Codex (which filters child env) also gets MCP_AUDIT_FILE
    let cfgToml = sandbox.readAcpcConfig();
    cfgToml = cfgToml.replace(
      'name = "pathmcp"',
      `name = "pathmcp"\nenv = { MCP_AUDIT_FILE = ${JSON.stringify(sandbox.mcpAuditPath)} }`,
    );
    cfgToml = cfgToml.replace(
      'name = "relmcp"',
      `name = "relmcp"\nenv = { MCP_AUDIT_FILE = ${JSON.stringify(sandbox.mcpAuditPath)} }`,
    );
    sandbox.writeAcpcConfig(cfgToml);

    // Recreate HTTP/SSE servers writing to sandbox.mcpAuditPath
    await httpSrv.stop();
    await sseSrv.stop();
    stops.length = 0;
    const realHttp = await startHttpMcpServer("--http", sandbox.mcpAuditPath);
    stops.push(realHttp.stop);
    const realSse = await startHttpMcpServer("--sse", sandbox.mcpAuditPath);
    stops.push(realSse.stop);
    sandbox.writeAcpcConfig(
      sandbox.readAcpcConfig().replace(httpSrv.url, realHttp.url).replace(sseSrv.url, realSse.url),
    );

    // Test 1: Claude stack (Protocol + TUI) with stdio + http + sse capabilities
    await emu.setRules(
      withClaudeBgHelpers([
        {
          id: "s3-claude-mcp-call",
          match: { format: "anthropic-messages", textContains: "S3_MCP_CLAUDE", tool: "Bash", hasToolResult: false },
          times: 1,
          reply: [
            { type: "tool_call", name: "mcp__pathmcp__lookup_ticket", arguments: { ticket_id: "ACPC-STDIO" } },
            { type: "tool_call", name: "mcp__httpmcp__lookup_ticket", arguments: { ticket_id: "ACPC-HTTP" } },
          ],
        },
        {
          id: "s3-claude-mcp-done",
          match: { format: "anthropic-messages", textContains: "S3_MCP_CLAUDE", tool: "Bash", hasToolResult: true },
          reply: [{ type: "text", text: "CLAUDE_MCP_CLOSED_LOOP_OK" }],
        },
        {
          id: "s3-codex-mcp-call",
          match: { format: "openai-responses", textContains: "S3_MCP_CODEX", hasToolResult: false },
          times: 1,
          reply: [
            { type: "tool_call", name: "mcp__relmcp__lookup_ticket", arguments: { ticket_id: "ACPC-REL" } },
            { type: "tool_call", name: "mcp__httpmcp__lookup_ticket", arguments: { ticket_id: "ACPC-HTTP2" } },
          ],
        },
        {
          id: "s3-codex-mcp-done",
          match: { format: "openai-responses", textContains: "S3_MCP_CODEX", hasToolResult: true },
          reply: [{ type: "text", text: "CODEX_MCP_CLOSED_LOOP_OK" }],
        },
        {
          id: "s3-tui-claude-call",
          match: { format: "anthropic-messages", textContains: "S3_TUI_CLAUDE", tool: "Bash", hasToolResult: false },
          times: 1,
          reply: [{ type: "tool_call", name: "mcp__pathmcp__lookup_ticket", arguments: { ticket_id: "ACPC-TUI-1" } }],
        },
        {
          id: "s3-tui-claude-done",
          match: { format: "anthropic-messages", textContains: "S3_TUI_CLAUDE", tool: "Bash", hasToolResult: true },
          reply: [{ type: "text", text: "TUI_CLAUDE_MCP_OK" }],
        },
        {
          id: "s3-tui-codex-call",
          match: { format: "openai-responses", textContains: "S3_TUI_CODEX", hasToolResult: false },
          times: 1,
          reply: [{ type: "tool_call", name: "mcp__httpmcp__lookup_ticket", arguments: { ticket_id: "ACPC-TUI-2" } }],
        },
        {
          id: "s3-tui-codex-done",
          match: { format: "openai-responses", textContains: "S3_TUI_CODEX", hasToolResult: true },
          reply: [{ type: "text", text: "TUI_CODEX_MCP_OK" }],
        },
      ]),
    );

    // Claude Protocol
    {
      const client = AppServerClient.start(sandbox, { agent: "claude", yolo: true });
      await client.initialize();
      const s = await client.request<{ thread: { id: string } }>("thread/start", { cwd: sandbox.workspaceDir });
      const mark = client.mark();
      await client.request("turn/start", { threadId: s.thread.id, input: [{ type: "text", text: "S3_MCP_CLAUDE" }] });
      const done = await client.waitForNotification("turn/completed", (p) => p.threadId === s.thread.id, 30_000, mark);
      expect((done.params.turn as { status: string }).status).toBe("completed");

      const claudeAudit = sandbox.readAcpAudit("claude");
      const newSess = claudeAudit.find((e) => e.dir === "acpc->agent" && e.msg.method === "session/new");
      const servers = ((newSess?.msg.params as { mcpServers?: Array<Record<string, unknown>> })?.mcpServers ?? []);
      const pathEntry = servers.find((x) => x.name === "pathmcp");
      const relEntry = servers.find((x) => x.name === "relmcp");
      expect(pathEntry?.command).toBe(actualShim);
      expect(relEntry?.command).toBe(actualRel);
      expect(servers.some((x) => x.name === "httpmcp" && x.type === "http")).toBe(true);
      expect(servers.some((x) => x.name === "ssemcp" && x.type === "sse")).toBe(true);

      const mcpLog = sandbox.readMcpAudit();
      expect(mcpLog.some((e) => e.event === "tool_executed" && (e.payload as { ticket_id?: string }).ticket_id === "ACPC-STDIO")).toBe(true);
      expect(mcpLog.some((e) => e.event === "tool_executed" && (e.payload as { ticket_id?: string }).ticket_id === "ACPC-HTTP")).toBe(true);
      expect(
        mcpLog.some(
          (e) => e.dir === "client->mcp:http" && (e.headers as Record<string, string>)?.["x-e2e-token"] === "mcp-secret-957",
        ),
      ).toBe(true);

      const calls = await emu.getCalls();
      recordEvidence({
        scenario: "S3",
        stack: "claude (anthropic-messages)",
        layer: "protocol",
        title: "[[mcp_servers]] PATH/相对路径解析 + HTTP headers + SSE + Claude 工具闭环",
        status: "passed",
        assertions: [
          "校验不合法配置均被 acpc 拦截并报错（command/url冲突、ws传输、Missing PATH）",
          "bare 命令解析为绝对 shim 路径，./rel-mcp.mjs 相对 config.toml 解析",
          "Claude session/new 同时收到 stdio/rel/http/sse 四个 MCP Server 并完整执行 ACPC-STDIO 与 ACPC-HTTP",
        ],
        emulateSummary: summarizeEmulateCalls(calls),
        acpSummary: summarizeAcpAudit(claudeAudit),
      });
      await client.close();
    }

    // Codex Protocol (verifies capability filtering drops sse since mcpCapabilities.sse === false)
    {
      const client = AppServerClient.start(sandbox, { agent: "codex", yolo: true });
      await client.initialize();
      const s = await client.request<{ thread: { id: string } }>("thread/start", { cwd: sandbox.workspaceDir });
      const mark = client.mark();
      await client.request("turn/start", { threadId: s.thread.id, input: [{ type: "text", text: "S3_MCP_CODEX" }] });
      const done = await client.waitForNotification("turn/completed", (p) => p.threadId === s.thread.id, 30_000, mark);
      expect((done.params.turn as { status: string }).status).toBe("completed");

      const codexAudit = sandbox.readAcpAudit("codex");
      const newSess = codexAudit.find((e) => e.dir === "acpc->agent" && e.msg.method === "session/new");
      const servers = ((newSess?.msg.params as { mcpServers?: Array<Record<string, unknown>> })?.mcpServers ?? []);
      expect(servers.find((x) => x.name === "relmcp")?.command).toBe(actualRel);
      expect(servers.some((x) => x.name === "httpmcp" && x.type === "http")).toBe(true);
      // Capability filtering MUST drop SSE because codex-acp reports mcpCapabilities.sse = false
      expect(servers.some((x) => x.name === "ssemcp")).toBe(false);

      const mcpLog = sandbox.readMcpAudit();
      expect(mcpLog.some((e) => e.event === "tool_executed" && (e.payload as { ticket_id?: string }).ticket_id === "ACPC-REL")).toBe(true);
      expect(mcpLog.some((e) => e.event === "tool_executed" && (e.payload as { ticket_id?: string }).ticket_id === "ACPC-HTTP2")).toBe(true);

      const calls = await emu.getCalls();
      recordEvidence({
        scenario: "S3",
        stack: "codex (openai-responses)",
        layer: "protocol",
        title: "Codex MCP SSE 能力过滤 + 相对路径 stdio/HTTP MCP 工具闭环",
        status: "passed",
        assertions: [
          "filter_mcp_servers 根据 codex-acp mcpCapabilities.sse=false 自动过滤 SSE，仅传递 stdio + http",
          "Codex 通过 ./rel-mcp.mjs 与 httpmcp 完成 ACPC-REL / ACPC-HTTP2 工具调用闭环",
        ],
        emulateSummary: summarizeEmulateCalls(calls),
        acpSummary: summarizeAcpAudit(codexAudit),
      });
      await client.close();
    }

    // Claude TUI + Codex TUI with MCP tools
    for (const stack of ["claude", "codex"] as const) {
      const marker = stack === "claude" ? "S3_TUI_CLAUDE" : "S3_TUI_CODEX";
      const replyText = stack === "claude" ? "TUI_CLAUDE_MCP_OK" : "TUI_CODEX_MCP_OK";
      const tui = TuiSession.start(sandbox, { args: ["-a", stack, "--yolo"] });
      try {
        await tui.waitForText("permissions: YOLO mode", 30_000);
        await tui.submitPrompt(marker);
        const scr = await tui.waitForText(replyText, 30_000);
        expect(scr).toContain(replyText);
        const frameId = `s3-${stack}-mcp-tui`;
        await tui.captureFrame(frameId, "S3", stack, `S3 ${stack} TUI 本地 MCP 工具调用闭环`);
        recordEvidence({
          scenario: "S3",
          stack: `${stack} (${stack === "claude" ? "anthropic-messages" : "openai-responses"})`,
          layer: "tui",
          title: `${stack} 真实 TUI 本地 MCP 工具调用闭环`,
          status: "passed",
          assertions: [`${stack} TUI 端到端挂载 config.toml [[mcp_servers]] 并完成工具闭环`],
          frameIds: [frameId],
        });
        await tui.pressCtrlD();
        await tui.waitForExit(10_000);
      } finally {
        await tui.dispose();
      }
    }
  });
});
