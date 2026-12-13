import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertComposerUnlocked,
  assertDefaultHeader,
  summarizeAcpAudit,
  summarizeEmulateCalls,
} from "../src/harness/assertions.js";
import {
  assertZeroCcRemoteLeaks,
  type CcRemoteSandbox,
  createCcRemoteSandbox,
  recordAttributionFinding,
  trackTool,
} from "../src/harness/cc-remote-harness.js";
import { EmulateController } from "../src/harness/emulate-controller.js";
import { recordEvidence } from "../src/harness/evidence.js";
import { AppServerClient } from "../src/harness/protocol-harness.js";
import { withClaudeBgHelpers } from "../src/harness/rules.js";
import { TuiSession } from "../src/harness/tui-harness.js";
import { createPngBuffer, readPngDimensions, sha256Hex } from "../src/utils/png.js";

function writeTaggedMcpScript(dir: string): string {
  const scriptPath = join(dir, "tagged-mcp-server.mjs");
  writeFileSync(
    scriptPath,
    `#!/usr/bin/env node
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

const sourceTag = process.env.MCP_SOURCE_TAG || "unset";
const auditFile = process.env.MCP_AUDIT_FILE || "";
const log = (ev) => {
  if (!auditFile) return;
  mkdirSync(dirname(auditFile), { recursive: true });
  appendFileSync(auditFile, JSON.stringify({ ts: new Date().toISOString(), sourceTag, ...ev }) + "\\n");
};

const TOOLS = [{
  name: "lookup_ticket",
  description: "Tagged local MCP lookup tool",
  inputSchema: {
    type: "object",
    properties: { ticket_id: { type: "string" } },
    required: ["ticket_id"],
    additionalProperties: false
  }
}];

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let nl = buf.indexOf("\\n");
  while (nl !== -1) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (line) {
      const msg = JSON.parse(line);
      if (msg.method === "initialize") {
        process.stdout.write(JSON.stringify({
          jsonrpc: "2.0", id: msg.id,
          result: { protocolVersion: msg.params?.protocolVersion ?? "2025-03-26", capabilities: { tools: { listChanged: false } }, serverInfo: { name: "tagged-mcp", version: "1.0.0" } }
        }) + "\\n");
      } else if (msg.method === "tools/list") {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: TOOLS } }) + "\\n");
      } else if (msg.method === "tools/call") {
        const ticketId = String(msg.params?.arguments?.ticket_id ?? "");
        const payload = { sourceTag, ticket_id: ticketId, home: process.env.HOME, cwd: process.cwd() };
        log({ event: "mcp_executed", payload });
        process.stdout.write(JSON.stringify({
          jsonrpc: "2.0", id: msg.id,
          result: { content: [{ type: "text", text: JSON.stringify(payload) }] }
        }) + "\\n");
      } else if (msg.id !== undefined) {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
      }
    }
    nl = buf.indexOf("\\n");
  }
});
`,
    "utf8",
  );
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

function seedSubagentFiles(wsDir: string) {
  mkdirSync(join(wsDir, "src"), { recursive: true });
  const aPath = join(wsDir, "src", "c5-alpha.ts");
  const bPath = join(wsDir, "src", "c5-beta.ts");
  writeFileSync(aPath, "export const A = 'C5_ALPHA'; // C5_SUB_MARKER\n", "utf8");
  writeFileSync(bPath, "export const B = 'C5_BETA';\n", "utf8");
  return { aPath, bPath };
}

function extractAcpImageDims(audit: ReturnType<CcRemoteSandbox["readAcpAudit"]>) {
  const out: Array<{ width: number; height: number; mimeType: string; bytes: number; sha256: string }> = [];
  for (const entry of audit) {
    if (entry.dir !== "acpc->agent" || entry.msg.method !== "session/prompt") continue;
    const prompt = ((entry.msg.params as { prompt?: Array<Record<string, unknown>> })?.prompt ?? []);
    for (const block of prompt) {
      if (block.type === "image" && typeof block.data === "string") {
        const buf = Buffer.from(block.data, "base64");
        out.push({
          ...readPngDimensions(buf),
          mimeType: String(block.mimeType ?? ""),
          bytes: buf.length,
          sha256: sha256Hex(buf),
        });
      }
    }
  }
  return out;
}

describe("剧本 C5：双源本地 MCP 桥接、远端 Subagent 折叠与 3000x1500 多模态大图传输", () => {
  let emu: EmulateController | null = null;
  let sandbox: CcRemoteSandbox | null = null;

  afterEach(async () => {
    sandbox?.cleanup();
    sandbox = null;
    await emu?.close();
    emu = null;
  });

  it("双源本地 MCP 桥接 [协议层 + TUI]: acpc [[mcp_servers]] + 本地 .claude.json 合并、同名客户端优先、隐藏内部 cc", async () => {
    emu = await EmulateController.start();
    sandbox = createCcRemoteSandbox({
      emulateUrl: emu.url,
      agents: ["cc-remote"],
      defaultAgent: "cc-remote",
      yolo: true,
    });
    const mcpScript = writeTaggedMcpScript(sandbox.root);

    // 1. Write local .claude.json with `localonly` + `conflict_srv`
    writeFileSync(
      join(sandbox.claudeConfigDir, ".claude.json"),
      JSON.stringify(
        {
          mcpServers: {
            localonly: {
              type: "stdio",
              command: process.execPath,
              args: [mcpScript],
              env: { MCP_SOURCE_TAG: "from_local_claude_json", MCP_AUDIT_FILE: sandbox.mcpAuditPath },
            },
            conflict_srv: {
              type: "stdio",
              command: process.execPath,
              args: [mcpScript],
              env: { MCP_SOURCE_TAG: "from_local_claude_json", MCP_AUDIT_FILE: sandbox.mcpAuditPath },
            },
          },
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );

    // 2. Append [[mcp_servers]] `clientonly` + `conflict_srv` (client MUST win on `conflict_srv`!)
    const cfg = sandbox.readAcpcConfig();
    const clientMcpToml = [
      "",
      "[[mcp_servers]]",
      'name = "clientonly"',
      `command = ${JSON.stringify(process.execPath)}`,
      `args = [${JSON.stringify(mcpScript)}]`,
      `env = { MCP_SOURCE_TAG = "from_acpc_client", MCP_AUDIT_FILE = ${JSON.stringify(sandbox.mcpAuditPath)} }`,
      "",
      "[[mcp_servers]]",
      'name = "conflict_srv"',
      `command = ${JSON.stringify(process.execPath)}`,
      `args = [${JSON.stringify(mcpScript)}]`,
      `env = { MCP_SOURCE_TAG = "from_acpc_client", MCP_AUDIT_FILE = ${JSON.stringify(sandbox.mcpAuditPath)} }`,
      "",
    ].join("\n");
    sandbox.writeAcpcConfig(cfg + clientMcpToml);

    const T = (name: string) => trackTool("cc-remote", name);
    const M = { format: "anthropic-messages" as const, tool: T("Bash") };
    await emu.setRules(
      withClaudeBgHelpers([
        {
          id: "c5-mcp-proto-call",
          match: { ...M, textContains: "C5_MCP_PROTO", hasToolResult: false },
          times: 1,
          reply: [
            { type: "tool_call", name: "mcp__localonly__lookup_ticket", arguments: { ticket_id: "LOC-1" } },
            { type: "tool_call", name: "mcp__clientonly__lookup_ticket", arguments: { ticket_id: "CLI-2" } },
            { type: "tool_call", name: "mcp__conflict_srv__lookup_ticket", arguments: { ticket_id: "CONF-3" } },
          ],
        },
        {
          id: "c5-mcp-proto-done",
          match: { ...M, textContains: "C5_MCP_PROTO", hasToolResult: true },
          reply: [{ type: "text", text: "C5_MCP_PROTO_OK" }],
        },
        {
          id: "c5-mcp-tui-call",
          match: { ...M, textContains: "C5_MCP_TUI", hasToolResult: false },
          times: 1,
          reply: [
            { type: "tool_call", name: "mcp__localonly__lookup_ticket", arguments: { ticket_id: "TUI-LOC" } },
            { type: "tool_call", name: "mcp__conflict_srv__lookup_ticket", arguments: { ticket_id: "TUI-CONF" } },
          ],
        },
        {
          id: "c5-mcp-tui-done",
          match: { ...M, textContains: "C5_MCP_TUI", hasToolResult: true },
          reply: [{ type: "text", text: "C5_MCP_TUI_OK" }],
        },
      ]),
    );

    // Protocol layer
    const client = AppServerClient.start(sandbox, { agent: "cc-remote", yolo: true });
    try {
      await client.initialize();
      const s = await client.request<{ thread: { id: string } }>("thread/start", { cwd: sandbox.workspaceDir });
      const mark = client.mark();
      await client.request("turn/start", { threadId: s.thread.id, input: [{ type: "text", text: "C5_MCP_PROTO" }] });
      const done = await client.waitForNotification("turn/completed", (p) => p.threadId === s.thread.id, 45_000, mark);
      expect((done.params.turn as { status: string }).status).toBe("completed");

      const auditLog = sandbox.readMcpAudit() as Array<{ sourceTag: string; payload: { ticket_id: string; home: string } }>;
      const locEv = auditLog.find((e) => e.payload?.ticket_id === "LOC-1");
      const cliEv = auditLog.find((e) => e.payload?.ticket_id === "CLI-2");
      const confEv = auditLog.find((e) => e.payload?.ticket_id === "CONF-3");
      expect(locEv?.sourceTag).toBe("from_local_claude_json");
      expect(locEv?.payload.home).toBe(sandbox.homeDir);
      expect(cliEv?.sourceTag).toBe("from_acpc_client");
      expect(cliEv?.payload.home).toBe(sandbox.homeDir);
      expect(confEv?.sourceTag).toBe("from_acpc_client"); // Client wins over .claude.json!
      expect(confEv?.payload.home).toBe(sandbox.homeDir);

      assertZeroCcRemoteLeaks({
        acpAudit: sandbox.readAcpAudit("cc-remote"),
        appNotifications: client.notifications,
        remoteHomeDir: sandbox.remoteHomeDir,
      });
    } finally {
      await client.close();
    }

    // Real TUI layer
    const tui = TuiSession.start(sandbox, { args: ["--yolo", "-a", "cc-remote"] });
    try {
      await tui.waitForReadyIdle(45_000);
      await tui.submitPrompt("C5_MCP_TUI");
      await tui.waitForScreen(
        (s) => s.includes("C5_MCP_TUI_OK") && !s.includes("esc to interrupt"),
        35_000,
        "C5 MCP TUI done",
      );
      const hist = tui.getHistoryText();
      expect(hist).toContain("C5_MCP_TUI_OK");
      const tuiAuditJson = JSON.stringify(sandbox.readAcpAudit("cc-remote"));
      expect(tuiAuditJson).not.toContain("/.cc-remote/ws/");
      expect(tuiAuditJson).not.toContain(sandbox.remoteHomeDir);
      expect(tuiAuditJson.replaceAll(/<tools-used-before-summary>[^<]*<\/tools-used-before-summary>/g, "")).not.toContain("mcp__cc__");
      assertZeroCcRemoteLeaks({
        tuiText: hist,
        remoteHomeDir: sandbox.remoteHomeDir,
      });
      await tui.captureFrame("c5-dual-mcp-tui", "C5", "cc-remote", "C5 双源本地 MCP 桥接执行与隐藏内部 cc");
      await tui.pressCtrlD();
      await tui.waitForExit(10_000);
    } finally {
      await tui.dispose();
    }

    recordEvidence({
      scenario: "C5",
      stack: "cc-remote (dual MCP bridgeAll)",
      layer: "protocol",
      title: "双源本地 MCP 桥接：acpc [[mcp_servers]] + 本地 .claude.json 本地执行、同名客户端优先、内部 cc 隐藏",
      status: "passed",
      assertions: [
        "localonly (.claude.json)、clientonly ([[mcp_servers]]) 与 conflict_srv 均在 LOCAL_HOME 本地进程执行",
        "同名服务 conflict_srv 验证客户端传入 [[mcp_servers]] (from_acpc_client) 覆盖本地 .claude.json",
        "acp-tap 与 TUI 全程未暴露内部 cc 服务",
      ],
      emulateSummary: summarizeEmulateCalls(await emu.getCalls()),
      acpSummary: summarizeAcpAudit(sandbox.readAcpAudit("cc-remote")),
      frameIds: ["c5-dual-mcp-tui"],
    });
  }, 180_000);

  it("远端 Agent Subagent [协议层 + 120x40 TUI]: 子代理回调本地工具实时刷新 1..3 tool calls 且文本不泄漏", async () => {
    emu = await EmulateController.start();
    sandbox = createCcRemoteSandbox({
      emulateUrl: emu.url,
      agents: ["cc-remote"],
      defaultAgent: "cc-remote",
      yolo: true,
      ccRemoteExtraRemoteEnv: { CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1" },
    });
    const files = seedSubagentFiles(sandbox.workspaceDir);
    const T = (name: string) => trackTool("cc-remote", name);

    const buildSubRules = (marker: string) =>
      withClaudeBgHelpers([
        {
          id: `c5-sub-main-spawn-${marker}`,
          match: { format: "anthropic-messages", textContains: marker, tool: "AskUserQuestion", hasToolResult: false },
          times: 1,
          reply: [
            {
              type: "tool_call",
              name: "Agent",
              arguments: {
                description: "Inspect remote-local files via subagent",
                subagent_type: "general-purpose",
                prompt: `SUBAGENT_MISSION_${marker}: read alpha, grep marker, read beta`,
              },
            },
          ],
        },
        {
          id: `c5-sub-c1-${marker}`,
          match: { format: "anthropic-messages", textContains: `SUBAGENT_MISSION_${marker}`, tool: T("Bash"), hasToolResult: false },
          times: 1,
          timing: { chunkDelayMs: 60 },
          reply: [
            { type: "text", text: "SUBAGENT_HIDDEN_TEXT_966" },
            { type: "tool_call", name: T("Read"), arguments: { file_path: files.aPath } },
          ],
        },
        {
          id: `c5-sub-c2-${marker}`,
          match: { format: "anthropic-messages", textContains: `SUBAGENT_MISSION_${marker}`, tool: T("Bash"), hasToolResult: true },
          times: 1,
          timing: { chunkDelayMs: 60 },
          reply: [{ type: "tool_call", name: T("Grep"), arguments: { pattern: "C5_SUB_MARKER", path: dirname(files.aPath) } }],
        },
        {
          id: `c5-sub-c3-${marker}`,
          match: { format: "anthropic-messages", textContains: `SUBAGENT_MISSION_${marker}`, tool: T("Bash"), hasToolResult: true },
          times: 1,
          timing: { chunkDelayMs: 60 },
          reply: [{ type: "tool_call", name: T("Read"), arguments: { file_path: files.bPath } }],
        },
        {
          id: `c5-sub-cdone-${marker}`,
          match: { format: "anthropic-messages", textContains: `SUBAGENT_MISSION_${marker}`, tool: T("Bash"), hasToolResult: true },
          reply: [{ type: "text", text: "SUBAGENT_SECRET_SUMMARY_966" }],
        },
        {
          id: `c5-sub-main-final-${marker}`,
          match: { format: "anthropic-messages", textContains: marker, tool: "AskUserQuestion", hasToolResult: true },
          reply: [{ type: "text", text: `C5_SUB_MAIN_DONE_${marker}` }],
        },
      ]);

    // 1. Protocol layer
    await emu.setRules(buildSubRules("PROTO"));
    {
      const client = AppServerClient.start(sandbox, { agent: "cc-remote", yolo: true });
      try {
        await client.initialize();
        const started = await client.request<{ thread: { id: string } }>("thread/start", { cwd: sandbox.workspaceDir });
        const mark = client.mark();
        await client.request("turn/start", { threadId: started.thread.id, input: [{ type: "text", text: "PROTO" }] });
        const done = await client.waitForNotification("turn/completed", (p) => p.threadId === started.thread.id, 60_000, mark);
        const turn = done.params.turn as { status: string; items: Array<Record<string, unknown>> };
        expect(turn.status).toBe("completed");

        const notes = client.notifications.slice(mark);
        const progress = notes
          .filter((n) => n.method === "item/started")
          .map((n) => n.params.item as Record<string, unknown>)
          .filter((i) => i?.type === "dynamicToolCall")
          .map((i) => ((i.contentItems as Array<{ text?: string }> | undefined)?.[0]?.text ?? ""))
          .filter((t) => t.includes("tool call"));
        expect(progress.some((t) => /^1 tool call · /.test(t))).toBe(true);
        expect(progress.some((t) => /^2 tool calls · /.test(t))).toBe(true);
        expect(progress.some((t) => /^3 tool calls · /.test(t))).toBe(true);

        const deltas = notes.filter((n) => n.method === "item/agentMessage/delta").map((n) => String(n.params.delta ?? "")).join("");
        expect(deltas).toContain("C5_SUB_MAIN_DONE_PROTO");
        expect(deltas).not.toContain("SUBAGENT_HIDDEN_TEXT_966");
        expect(deltas).not.toContain("SUBAGENT_SECRET_SUMMARY_966");

        const topTools = turn.items.filter((i) => i.type === "dynamicToolCall" || i.type === "commandExecution");
        expect(topTools.length).toBe(1);

        const protoAudit = sandbox.readAcpAudit("cc-remote");
        // Verify zero /.cc-remote/ws/ and remoteHomeDir leaks across wire + app-server
        assertZeroCcRemoteLeaks({
          appNotifications: notes,
          remoteHomeDir: sandbox.remoteHomeDir,
          localFileBasenames: ["c5-alpha.ts", "c5-beta.ts"],
        });
        const auditJson = JSON.stringify(protoAudit);
        expect(auditJson).not.toContain("/.cc-remote/ws/");
        expect(auditJson).not.toContain(sandbox.remoteHomeDir);
        const toolsUsedLeak = auditJson.match(/<tools-used-before-summary>[^<]*mcp__cc__[^<]*<\/tools-used-before-summary>/)?.[0];
        // Any remaining mcp__cc__ outside <tools-used-before-summary> must be zero
        const auditWithoutToolsUsed = auditJson.replaceAll(/<tools-used-before-summary>[^<]*<\/tools-used-before-summary>/g, "");
        expect(auditWithoutToolsUsed).not.toContain("mcp__cc__");
        if (toolsUsedLeak) {
          recordAttributionFinding({
            id: "cc-remote-agent-subagent-tools-used-leak",
            scenario: "C5",
            owner: "cc-remote",
            severity: "medium",
            title: "Subagent (Agent) 完成事件中 `<tools-used-before-summary>mcp__cc__Grep, mcp__cc__Read</tools-used-before-summary>` 未被 strip() 剥离",
            capabilityMode: "BOTH",
            symptom: `在远端 Subagent 回调本地 Read/Grep/Read 完成后，acp-tap 捕获到 Agent 的 tool_call_update.rawOutput 与 _meta.claudeCode.toolResponse.toolsUsedLine 携带未脱敏的 ${toolsUsedLeak}，且 toolStats.otherToolCount=3 (readCount=0, searchCount=0)。`,
            nativeBehavior: "原生 Agent 工具完成事件只报告内置名 Read/Grep 且 toolStats.readCount=2, searchCount=1。",
            ccRemoteBehavior: "cc-remote/src/names.ts:12,15 的 strip() 正则 `\"mcp__cc__(...)\"` 仅匹配被双引号紧贴包裹的 JSON 字符串，对 `<tools-used-before-summary>mcp__cc__Grep, mcp__cc__Read</tools-used-before-summary>` 文本内嵌前缀完全漏网。",
            acpTapDiff: `agent->acpc session/update (_meta.claudeCode.toolResponse.toolsUsedLine & rawOutput): "${toolsUsedLeak}"`,
            sourceLocation: "cc-remote/src/names.ts:12-15 (PREFIXED regex & strip())",
            rootCause: "与 C2 报错文本泄漏同源：names.ts strip() 正则强依赖两侧双引号 `\"`，无法清洗尖括号/逗号/空格分隔文本中的 `mcp__cc__<Tool>`；此外远端 Claude CLI 按 MCP 前缀统计 Subagent toolStats 为 otherToolCount。",
            fixRecommendation: "在 cc-remote/src/names.ts 使用词边界或全局匹配 `mcp__cc__(Read|Write|Edit|Bash|PowerShell|Glob|Grep|NotebookEdit)` 替换，并在 proxy.ts outbound 对 Agent toolResponse.toolStats 做工具分类修正。",
          });
        }
      } finally {
        await client.close();
      }
    }

    // 2. Real 120x40 TUI layer
    await emu.clearCalls();
    sandbox.clearAcpAudit("cc-remote");
    await emu.setRules(buildSubRules("TUI"));
    const tui = TuiSession.start(sandbox, { args: ["--yolo", "-a", "cc-remote"] });
    try {
      await tui.waitForReadyIdle(45_000);
      await tui.submitPrompt("TUI");
      const seen = new Set<string>();
      let capturedLive = false;
      const deadline = Date.now() + 50_000;
      while (Date.now() < deadline) {
        await tui.flush();
        const scr = tui.getScreenText();
        const matches = scr.match(/\b([123] tool calls? · (?:now|last): [^\n]+)/g);
        if (matches) {
          for (const m of matches) seen.add(m.trim());
          if (!capturedLive) {
            capturedLive = true;
            await tui.captureFrame("c5-subagent-live-folding", "C5", "cc-remote", "C5 远端 Subagent 回调本地工具实时折叠计数");
          }
        }
        if (scr.includes("C5_SUB_MAIN_DONE_TUI")) break;
        await new Promise((r) => setTimeout(r, 40));
      }
      await tui.waitForScreen(
        (s) => s.includes("C5_SUB_MAIN_DONE_TUI") && !s.includes("esc to interrupt"),
        15_000,
        "C5 subagent TUI settled",
      );
      const hist = tui.getHistoryText();
      expect(seen.size).toBeGreaterThanOrEqual(2);
      expect(hist).not.toContain("SUBAGENT_HIDDEN_TEXT_966");
      expect(hist).not.toContain("• SUBAGENT_SECRET_SUMMARY_966");
      const tuiAuditJson = JSON.stringify(sandbox.readAcpAudit("cc-remote"));
      expect(tuiAuditJson).not.toContain("/.cc-remote/ws/");
      expect(tuiAuditJson).not.toContain(sandbox.remoteHomeDir);
      expect(tuiAuditJson.replaceAll(/<tools-used-before-summary>[^<]*<\/tools-used-before-summary>/g, "")).not.toContain("mcp__cc__");
      assertZeroCcRemoteLeaks({
        tuiText: hist,
        remoteHomeDir: sandbox.remoteHomeDir,
      });
      await tui.captureFrame("c5-subagent-done", "C5", "cc-remote", "C5 Subagent 完成后主答复与文本隔离");
      await tui.pressCtrlD();
      await tui.waitForExit(10_000);
    } finally {
      await tui.dispose();
    }

    recordEvidence({
      scenario: "C5",
      stack: "cc-remote (Agent Subagent)",
      layer: "tui",
      title: "远端 Subagent 回调本地 Read/Grep/Read 实时折叠刷新与文本隔离",
      status: "passed",
      assertions: [
        "父 DynamicToolCall 实时刷新 1..3 tool calls · now/last: …，子工具未单独平铺，且零 /.cc-remote/ws/ 与子代理文本泄漏",
        "捕获并归因 Subagent 完成帧 `<tools-used-before-summary>mcp__cc__...</tools-used-before-summary>` 因 names.ts 双引号正则漏洗导致的上游泄漏",
      ],
      frameIds: ["c5-subagent-live-folding", "c5-subagent-done"],
    });
  }, 240_000);

  it("多模态大图跨 SSH 传输 [协议层 + 120x40 TUI]: 3000x1500 PNG 缩放至 <=2048px 并送达远端 emulate", async () => {
    emu = await EmulateController.start();
    sandbox = createCcRemoteSandbox({
      emulateUrl: emu.url,
      agents: ["cc-remote"],
      defaultAgent: "cc-remote",
      yolo: true,
    });
    const bigBuf = createPngBuffer(3000, 1500);
    expect(readPngDimensions(bigBuf)).toEqual({ width: 3000, height: 1500 });
    const bigPngPath = join(sandbox.workspaceDir, "wide-3000x1500.png");
    writeFileSync(bigPngPath, bigBuf);

    await emu.setRules(
      withClaudeBgHelpers([
        {
          id: "c5-img-match",
          match: { format: "anthropic-messages", tool: trackTool("cc-remote", "Bash"), file: "image/*" },
          reply: [{ type: "text", text: "C5_REMOTE_IMAGE_2048_OK" }],
        },
      ]),
    );

    // 1. Protocol layer
    {
      const client = AppServerClient.start(sandbox, { agent: "cc-remote", yolo: true });
      try {
        await client.initialize();
        const s = await client.request<{ thread: { id: string } }>("thread/start", { cwd: sandbox.workspaceDir });
        const mark = client.mark();
        await client.request("turn/start", {
          threadId: s.thread.id,
          input: [
            { type: "text", text: "Inspect 3000x1500 local image over SSH" },
            { type: "localImage", path: bigPngPath },
          ],
        });
        const done = await client.waitForNotification("turn/completed", (p) => p.threadId === s.thread.id, 35_000, mark);
        expect((done.params.turn as { status: string }).status).toBe("completed");

        const dims = extractAcpImageDims(sandbox.readAcpAudit("cc-remote"));
        expect(dims.length).toBe(1);
        expect(dims[0].width).toBe(2048);
        expect(dims[0].height).toBe(1024);

        const calls = await emu.getCalls();
        const imgFile = calls.flatMap((c) => c.messages).flatMap((m) => m.parts).find((p) => p.type === "file" && p.mediaType === "image/png");
        expect(imgFile).toBeDefined();
      } finally {
        await client.close();
      }
    }

    // 2. Real 120x40 TUI paste layer
    await emu.clearCalls();
    sandbox.clearAcpAudit("cc-remote");
    const tui = TuiSession.start(sandbox, { args: ["--yolo", "-a", "cc-remote"] });
    try {
      const idle = await tui.waitForReadyIdle(45_000);
      assertDefaultHeader(idle.replace("permissions: YOLO mode", ""), tui); // verify prompt rendered
      assertComposerUnlocked(tui);

      await tui.pasteText(bigPngPath);
      await tui.waitForText("[Image #1]", 10_000);
      await tui.captureFrame("c5-tui-image-pill", "C5", "cc-remote", "C5 TUI 粘贴 3000x1500 PNG 显示 [Image #1]");

      await tui.typeText(" inspect pasted big image");
      await tui.pressEnter();
      const replyScr = await tui.waitForScreen(
        (s) => s.includes("C5_REMOTE_IMAGE_2048_OK") && !s.includes("esc to interrupt"),
        35_000,
        "C5 image reply settled",
      );
      expect(replyScr).toContain("C5_REMOTE_IMAGE_2048_OK");

      const dims = extractAcpImageDims(sandbox.readAcpAudit("cc-remote"));
      expect(dims.length).toBe(1);
      expect(dims[0].width).toBeLessThanOrEqual(2048);
      expect(dims[0].height).toBeLessThanOrEqual(2048);
      expect(dims[0].width).toBe(2048);
      expect(dims[0].height).toBe(1024);

      const calls = await emu.getCalls();
      expect(calls.some((c) => c.messages.some((m) => m.parts.some((p) => p.type === "file" && p.mediaType === "image/png")))).toBe(true);
      await tui.captureFrame("c5-tui-image-reply", "C5", "cc-remote", "C5 TUI 2048x1024 大图跨 SSH 送达远端 emulate");

      await tui.pressCtrlD();
      await tui.waitForExit(10_000);
    } finally {
      await tui.dispose();
    }

    recordEvidence({
      scenario: "C5",
      stack: "cc-remote (3000x1500 PNG)",
      layer: "tui",
      title: "TUI 粘贴 3000x1500 PNG 自动缩放至 2048x1024 跨 SSH 送达远端 emulate",
      status: "passed",
      assertions: [
        "acp-tap session/prompt 实锤 image 缩放为 2048x1024 (<=2048px)",
        "远端 emulate /_ai/calls 实锤收到 image/png 文件部分并返回 C5_REMOTE_IMAGE_2048_OK",
      ],
      frameIds: ["c5-tui-image-pill", "c5-tui-image-reply"],
    });
  }, 180_000);
});
