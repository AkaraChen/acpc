import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertComposerUnlocked,
  assertYoloHeader,
  summarizeAcpAudit,
  summarizeEmulateCalls,
} from "../src/harness/assertions.js";
import { EmulateController } from "../src/harness/emulate-controller.js";
import { recordEvidence } from "../src/harness/evidence.js";
import { AppServerClient } from "../src/harness/protocol-harness.js";
import { withClaudeBgHelpers } from "../src/harness/rules.js";
import { createSandbox, TEST_MCP_SERVER_SCRIPT, type Sandbox } from "../src/harness/sandbox.js";
import { TuiSession } from "../src/harness/tui-harness.js";

describe("剧本 2：需求澄清表单 Elicitation / AskUserQuestion 与 YOLO 边界", () => {
  let emu: EmulateController | null = null;
  let sandbox: Sandbox | null = null;

  afterEach(async () => {
    if (sandbox) {
      sandbox.cleanup();
      sandbox = null;
    }
    if (emu) {
      await emu.close();
      emu = null;
    }
  });

  function claudeElicitationYoloRules(promptMarker: string, yoloFilePath: string) {
    return withClaudeBgHelpers([
      {
        id: "s2-claude-1-yolo-write-single-select",
        match: { format: "anthropic-messages", textContains: promptMarker, tool: "Bash", hasToolResult: false },
        times: 1,
        reply: [
          {
            type: "tool_call",
            name: "Write",
            arguments: { file_path: yoloFilePath, content: "yolo-approved-silently\n" },
          },
          {
            type: "tool_call",
            name: "AskUserQuestion",
            arguments: {
              questions: [
                {
                  question: "Choose release tier",
                  header: "Release Tier",
                  multiSelect: false,
                  options: [
                    { label: "Staging", description: "Deploy to staging cluster" },
                    { label: "Production", description: "Deploy to prod cluster" },
                  ],
                },
              ],
            },
          },
        ],
      },
      {
        id: "s2-claude-2-single-other",
        match: { format: "anthropic-messages", textContains: promptMarker, tool: "Bash", hasToolResult: true },
        times: 1,
        reply: [
          {
            type: "tool_call",
            name: "AskUserQuestion",
            arguments: {
              questions: [
                {
                  question: "Select target region",
                  header: "Region",
                  multiSelect: false,
                  options: [
                    { label: "US-East", description: "Virginia region" },
                    { label: "EU-Central", description: "Frankfurt region" },
                  ],
                },
              ],
            },
          },
        ],
      },
      {
        id: "s2-claude-3-multi-other",
        match: { format: "anthropic-messages", textContains: promptMarker, tool: "Bash", hasToolResult: true },
        times: 1,
        reply: [
          {
            type: "tool_call",
            name: "AskUserQuestion",
            arguments: {
              questions: [
                {
                  question: "Pick services to restart",
                  header: "Services",
                  multiSelect: true,
                  options: [
                    { label: "Web", description: "Frontend gateway" },
                    { label: "API", description: "Core REST service" },
                  ],
                },
              ],
            },
          },
        ],
      },
      {
        id: "s2-claude-4-mcp-number",
        match: { format: "anthropic-messages", textContains: promptMarker, tool: "Bash", hasToolResult: true },
        times: 1,
        reply: [
          {
            type: "tool_call",
            name: "mcp__e2emcp__elicit_release_config",
            arguments: { mode: "number" },
          },
        ],
      },
      {
        id: "s2-claude-5-mcp-boolean",
        match: { format: "anthropic-messages", textContains: promptMarker, tool: "Bash", hasToolResult: true },
        times: 1,
        reply: [
          {
            type: "tool_call",
            name: "mcp__e2emcp__elicit_release_config",
            arguments: { mode: "boolean" },
          },
        ],
      },
      {
        id: "s2-claude-6-mcp-cancel",
        match: { format: "anthropic-messages", textContains: promptMarker, tool: "Bash", hasToolResult: true },
        times: 1,
        reply: [
          {
            type: "tool_call",
            name: "mcp__e2emcp__elicit_release_config",
            arguments: { mode: "cancel" },
          },
        ],
      },
      {
        id: "s2-claude-7-summary",
        match: { format: "anthropic-messages", textContains: promptMarker, tool: "Bash", hasToolResult: true },
        reply: [
          {
            type: "text",
            text: "FORM_DONE: tier=Staging region=canary-eu services=Web,Worker replicas=4 dry_run=true cancel=verified",
          },
        ],
      },
    ]);
  }

  it("Claude 栈 [协议层]: YOLO静默放行工具 + AskUserQuestion(单选/Other/多选) + MCP(number/boolean/cancel)", async () => {
    emu = await EmulateController.start();
    const dummy = createSandbox({ emulateUrl: emu.url, defaultAgent: "claude", agents: ["claude"] });
    const mcpAuditPath = dummy.mcpAuditPath;
    dummy.cleanup();

    sandbox = createSandbox({
      emulateUrl: emu.url,
      defaultAgent: "claude",
      agents: ["claude"],
      yolo: true,
      mcpServers: [
        {
          name: "e2emcp",
          command: process.execPath,
          args: [TEST_MCP_SERVER_SCRIPT, "--stdio"],
          env: { MCP_AUDIT_FILE: mcpAuditPath },
        },
      ],
    });
    // Ensure sandbox points MCP_AUDIT_FILE to this sandbox's audit file
    const fixedCfg = sandbox
      .readAcpcConfig()
      .replace(mcpAuditPath, sandbox.mcpAuditPath);
    sandbox.writeAcpcConfig(fixedCfg);

    const yoloFile = join(sandbox.workspaceDir, "yolo-proto.txt");
    await emu.setRules(claudeElicitationYoloRules("S2_CLAUDE_PROTO", yoloFile));

    const client = AppServerClient.start(sandbox, { agent: "claude", yolo: true });
    let approvalCalls = 0;
    client.onServerRequest("item/commandExecution/requestApproval", () => {
      approvalCalls++;
      return { decision: "accept" };
    });
    client.onServerRequest("item/fileChange/requestApproval", () => {
      approvalCalls++;
      return { decision: "accept" };
    });

    const elicitLog: Array<{ message: string; keys: string[]; hasOther: boolean }> = [];
    client.onServerRequest("mcpServer/elicitation/request", (req) => {
      const schema = (req.params.requestedSchema ?? {}) as {
        properties?: Record<string, Record<string, unknown>>;
      };
      const props = schema.properties ?? {};
      const keys = Object.keys(props);
      const firstProp = keys.length > 0 ? props[keys[0]] : undefined;
      const serialized = JSON.stringify(firstProp ?? {});
      const hasOther = serialized.includes("acpc/other");
      elicitLog.push({
        message: String(req.params.message ?? ""),
        keys,
        hasOther,
      });

      // Step 1: Single select -> pick Staging directly (no follow-up text modal expected)
      if (keys.includes("question_0") && String(req.params.message).includes("release tier")) {
        return { action: "accept", content: { question_0: "Staging" } };
      }
      // Step 2: Single select Other… -> triggers follow-up question_0_custom
      if (keys.includes("question_0") && String(req.params.message).includes("target region")) {
        return { action: "accept", content: { question_0: "acpc/other" } };
      }
      // Step 3: Multi select + Other… -> triggers follow-up question_0_custom
      if (keys.includes("question_0") && String(req.params.message).includes("services to restart")) {
        return { action: "accept", content: { question_0: ["Web", "acpc/other"] } };
      }
      // Follow-up custom box for AskUserQuestion steps
      if (keys.length === 1 && keys[0] === "question_0_custom") {
        const answer = String(req.params.message).includes("target region") ? "canary-eu" : "Worker";
        return { action: "accept", content: { question_0_custom: answer } };
      }
      // Step 4: Integer field
      if (keys.includes("replicas") && !keys.includes("dry_run")) {
        return { action: "accept", content: { replicas: 4 } };
      }
      // Step 5: Boolean field
      if (keys.includes("dry_run") && !keys.includes("replicas")) {
        return { action: "accept", content: { dry_run: true } };
      }
      // Step 6: Cancel mixed form
      return { action: "cancel" };
    });

    await client.initialize();
    const started = await client.request<{ thread: { id: string }; approvalPolicy: string }>("thread/start", {
      cwd: sandbox.workspaceDir,
    });
    expect(started.approvalPolicy).toBe("never");

    const mark = client.mark();
    await client.request("turn/start", {
      threadId: started.thread.id,
      input: [{ type: "text", text: "S2_CLAUDE_PROTO" }],
    });
    const completed = await client.waitForNotification(
      "turn/completed",
      (p) => p.threadId === started.thread.id,
      60_000,
      mark,
    );
    const turn = completed.params.turn as { status: string };
    expect(turn.status).toBe("completed");

    // In YOLO mode: Write had zero permission prompts and succeeded silently
    expect(approvalCalls).toBe(0);
    expect(existsSync(yoloFile)).toBe(true);
    expect(readFileSync(yoloFile, "utf8")).toBe("yolo-approved-silently\n");

    // Elicitation log must have 8 requests:
    // 1 single-select (no follow-up!) + 1 single Other + 1 single follow-up + 1 multi Other + 1 multi follow-up + 3 MCP forms
    expect(elicitLog.length).toBe(8);
    expect(elicitLog[0].hasOther).toBe(true); // bridge folded *_custom into acpc/other option
    expect(elicitLog[0].keys).toEqual(["question_0"]); // custom box not shown directly
    expect(elicitLog[2].keys).toEqual(["question_0_custom"]);
    expect(elicitLog[4].keys).toEqual(["question_0_custom"]);

    const mcpAudit = sandbox.readMcpAudit();
    const completedElicits = mcpAudit.filter((e) => e.event === "elicitation_completed");
    expect(completedElicits.length).toBe(3);

    const calls = await emu.getCalls();
    const allToolResults = calls
      .flatMap((c) => c.messages)
      .flatMap((m) => m.parts)
      .filter((p) => p.type === "tool_result")
      .map((p) => String(p.output ?? ""));
    expect(allToolResults.some((t) => t.includes("Staging"))).toBe(true);
    expect(allToolResults.some((t) => t.includes("canary-eu"))).toBe(true);
    expect(allToolResults.some((t) => t.includes("Web") && t.includes("Worker"))).toBe(true);

    const acpAudit = sandbox.readAcpAudit("claude");
    const permResponses = acpAudit.filter(
      (e) => e.dir === "acpc->agent" && Boolean((e.msg.result as { outcome?: unknown } | undefined)?.outcome),
    );
    expect(permResponses.length).toBeGreaterThanOrEqual(1);

    recordEvidence({
      scenario: "S2",
      stack: "claude (anthropic-messages)",
      layer: "protocol",
      title: "AskUserQuestion 折叠 Other、多选/整数/布尔/Esc 表单与 YOLO 静默权限边界",
      status: "passed",
      assertions: [
        "yolo=true 下 Write 工具零弹窗静默放行落盘，同时 AskUserQuestion 与 MCP 表单正常拦截提问",
        "单选普通项一次提交无多余文本框；单选/多选选 acpc/other 时准确触发二次 question_0_custom 文本框并合并回传",
        "MCP elicit_release_config 完整验证 integer(4)、boolean(true)、cancel 三种响应",
      ],
      emulateSummary: summarizeEmulateCalls(calls),
      acpSummary: summarizeAcpAudit(acpAudit),
    });

    await client.close();
  });

  it("Claude 栈 [真实 TUI 层]: --yolo紫色头部/表单(单选/Other/多选/数字校验/布尔/Esc)", async () => {
    emu = await EmulateController.start();
    const dummy = createSandbox({ emulateUrl: emu.url, defaultAgent: "claude", agents: ["claude"] });
    const mcpAuditPath = dummy.mcpAuditPath;
    dummy.cleanup();

    sandbox = createSandbox({
      emulateUrl: emu.url,
      defaultAgent: "claude",
      agents: ["claude"],
      yolo: false, // Enable via CLI --yolo flag!
      mcpServers: [
        {
          name: "e2emcp",
          command: process.execPath,
          args: [TEST_MCP_SERVER_SCRIPT, "--stdio"],
          env: { MCP_AUDIT_FILE: mcpAuditPath },
        },
      ],
    });
    sandbox.writeAcpcConfig(sandbox.readAcpcConfig().replace(mcpAuditPath, sandbox.mcpAuditPath));

    const yoloFile = join(sandbox.workspaceDir, "yolo-tui.txt");
    await emu.setRules(claudeElicitationYoloRules("S2_CLAUDE_TUI", yoloFile));

    const tui = TuiSession.start(sandbox, { args: ["-a", "claude", "--yolo"] });
    try {
      const idle = await tui.waitForText("permissions: YOLO mode", 30_000);
      assertYoloHeader(idle, tui);
      assertComposerUnlocked(tui);
      await tui.captureFrame("s2-claude-yolo-header", "S2", "claude", "S2 --yolo 头部紫色加粗提示与就绪状态");

      await tui.submitPrompt("S2_CLAUDE_TUI");

      // Step 1: Single select -> choose '1' (Staging), must NOT open follow-up text modal
      await tui.waitForText(/Release Tier[\s\S]*enter to submit/, 30_000);
      await tui.captureFrame("s2-claude-single-select", "S2", "claude", "S2 单选表单 (Staging / Production / Other…)");
      tui.writeRaw("1");

      // Step 2: Single select Other… -> choose '3' (Other…) -> opens custom text box
      await tui.waitForText(/Region[\s\S]*3\. Other…[\s\S]*enter to submit/, 25_000);
      tui.writeRaw("3");
      await tui.waitForText(/Field 1\/1[\s\S]*Your answer/, 15_000);
      await tui.captureFrame("s2-claude-other-textbox", "S2", "claude", "S2 选择 Other… 后二次自定义文本框");
      await tui.typeText("canary-custom");
      await tui.pressEnter();

      // Step 3: Multi select + Other… -> toggle '1' (Web) & '3' (Other…) + Enter -> opens custom text box
      await tui.waitForText(/Services[\s\S]*\[ \][\s\S]*enter to submit/, 25_000);
      tui.writeRaw("1");
      await tui.waitForText("[x] Web", 5_000);
      tui.writeRaw("3");
      await tui.waitForText("[x] Other…", 5_000);
      await tui.captureFrame("s2-claude-multiselect", "S2", "claude", "S2 多选清单含 Other… 勾选态");
      await tui.pressEnter();
      await tui.waitForText(/Field 1\/1[\s\S]*Your answer/, 15_000);
      await tui.typeText("Worker");
      await tui.pressEnter();

      // Step 4: Number/Integer field + validation error check
      await tui.waitForText(/Choose replica count[\s\S]*enter to submit/, 25_000);
      await tui.typeText("abc");
      await tui.pressEnter();
      await tui.waitForText("Enter a whole number.", 10_000);
      await tui.captureFrame("s2-claude-number-validation", "S2", "claude", "S2 整数字段非法输入校验错误反馈");
      await tui.pressBackspace(3);
      await tui.typeText("99");
      await tui.pressEnter();
      await tui.waitForText("Enter a number from 1 to 10.", 10_000);
      await tui.pressBackspace(2);
      await tui.typeText("4");
      await tui.pressEnter();

      // Step 5: Boolean field -> True/False -> press '1' (True)
      await tui.waitForText(/Dry Run[\s\S]*1\. True[\s\S]*enter to submit/, 25_000);
      tui.writeRaw("1");

      // Step 6: Cancel mixed form with Esc
      await tui.waitForText(/Configure release replicas and dry run[\s\S]*enter to submit/, 25_000);
      await tui.pressEsc();

      await tui.waitForText("FORM_DONE", 25_000);
      await tui.waitForStableScreen(250, 5_000);
      // Confirm no Write permission modal ever popped
      expect(tui.getHistoryText()).not.toContain("Would you like to make the following edits");
      expect(existsSync(yoloFile)).toBe(true);

      const mcpAudit = sandbox.readMcpAudit();
      const elicits = mcpAudit.filter((e) => e.event === "elicitation_completed");
      expect(elicits.length).toBe(3);
      expect((elicits[0].result as { content?: { replicas?: number } }).content?.replicas).toBe(4);
      expect((elicits[1].result as { content?: { dry_run?: boolean } }).content?.dry_run).toBe(true);
      expect((elicits[2].result as { action?: string }).action).toBe("cancel");

      recordEvidence({
        scenario: "S2",
        stack: "claude (anthropic-messages)",
        layer: "tui",
        title: "真实 TUI --yolo 紫色加粗头 + 全类型 Elicitation 表单交互闭环",
        status: "passed",
        assertions: [
          "--yolo 头部呈现 permissions: YOLO mode (YOLO mode 紫色+粗体)，Write 零弹窗静默放行",
          "单选按 1 直交、选 3(Other…) 弹二次文本框输入 canary-custom 并回传",
          "多选勾选 [x] 1+3 后弹窗补充 Worker；整数域实锤校验 abc ('Enter a whole number.') 与 99 ('Enter a number from 1 to 10.') 后交 4",
          "布尔域显示 True/False 并选 1；Esc 取消表单向 MCP Server 返回 action=cancel",
        ],
        frameIds: [
          "s2-claude-yolo-header",
          "s2-claude-single-select",
          "s2-claude-other-textbox",
          "s2-claude-multiselect",
          "s2-claude-number-validation",
        ],
      });

      await tui.pressCtrlD();
      await tui.waitForExit(10_000);
    } finally {
      await tui.dispose();
    }
  });

  it("Codex 栈 [协议层 & 真实 TUI 层]: yolo=true 配置边界、allow_always 自动放行与 MCP 审批", async () => {
    emu = await EmulateController.start();
    const dummy = createSandbox({ emulateUrl: emu.url, defaultAgent: "codex", agents: ["codex"] });
    const mcpAuditPath = dummy.mcpAuditPath;
    dummy.cleanup();

    sandbox = createSandbox({
      emulateUrl: emu.url,
      defaultAgent: "codex",
      agents: ["codex"],
      yolo: true, // via config.toml yolo = true!
      mcpServers: [
        {
          name: "e2emcp",
          command: process.execPath,
          args: [TEST_MCP_SERVER_SCRIPT, "--stdio"],
          env: { MCP_AUDIT_FILE: mcpAuditPath },
        },
      ],
    });
    sandbox.writeAcpcConfig(sandbox.readAcpcConfig().replace(mcpAuditPath, sandbox.mcpAuditPath));

    await emu.setRules([
      {
        id: "s2-codex-proto-tools",
        match: { format: "openai-responses", textContains: "S2_CODEX_PROTO", hasToolResult: false },
        times: 1,
        reply: [
          { type: "tool_call", name: "mcp__e2emcp__lookup_ticket", arguments: { ticket_id: "ACPC-957" } },
          { type: "tool_call", name: "exec_command", arguments: { cmd: "echo CODEX_YOLO_CMD" } },
        ],
      },
      {
        id: "s2-codex-proto-done",
        match: { format: "openai-responses", textContains: "S2_CODEX_PROTO", hasToolResult: true },
        reply: [{ type: "text", text: "CODEX_YOLO_PROTO_OK" }],
      },
      {
        id: "s2-codex-tui-tools",
        match: { format: "openai-responses", textContains: "S2_CODEX_TUI", hasToolResult: false },
        times: 1,
        reply: [
          { type: "tool_call", name: "mcp__e2emcp__lookup_ticket", arguments: { ticket_id: "ACPC-958" } },
          { type: "tool_call", name: "exec_command", arguments: { cmd: "echo CODEX_YOLO_TUI_OK" } },
        ],
      },
      {
        id: "s2-codex-tui-done",
        match: { format: "openai-responses", textContains: "S2_CODEX_TUI", hasToolResult: true },
        reply: [{ type: "text", text: "CODEX_YOLO_TUI_DONE" }],
      },
    ]);

    // 1. Protocol layer with yolo = true
    {
      const client = AppServerClient.start(sandbox, { agent: "codex" });
      let permPrompts = 0;
      client.onServerRequest("item/commandExecution/requestApproval", () => {
        permPrompts++;
        return { decision: "accept" };
      });
      client.onServerRequest("item/fileChange/requestApproval", () => {
        permPrompts++;
        return { decision: "accept" };
      });
      await client.initialize();
      const started = await client.request<{ thread: { id: string }; approvalPolicy: string }>("thread/start", {
        cwd: sandbox.workspaceDir,
      });
      expect(started.approvalPolicy).toBe("never");

      const mark = client.mark();
      await client.request("turn/start", {
        threadId: started.thread.id,
        input: [{ type: "text", text: "S2_CODEX_PROTO" }],
      });
      const completed = await client.waitForNotification(
        "turn/completed",
        (p) => p.threadId === started.thread.id,
        30_000,
        mark,
      );
      expect((completed.params.turn as { status: string }).status).toBe("completed");
      expect(permPrompts).toBe(0);

      const acpAudit = sandbox.readAcpAudit("codex");
      const autoApprovedIds = acpAudit
        .filter((e) => e.dir === "acpc->agent")
        .map((e) => (e.msg.result as { outcome?: { optionId?: string } } | undefined)?.outcome?.optionId)
        .filter(Boolean);
      expect(autoApprovedIds).toContain("approved-for-session");

      const calls = await emu.getCalls();
      recordEvidence({
        scenario: "S2",
        stack: "codex (openai-responses)",
        layer: "protocol",
        title: "Codex config.toml yolo=true 自动以 allow_always 放行 exec 与 MCP 调用",
        status: "passed",
        assertions: [
          "config.toml yolo=true 使 approvalPolicy=never 且零 requestApproval 弹窗",
          "ACP audit 验证 acpc 按 allow_always -> approved-for-session 自动批准 MCP 工具与命令执行",
        ],
        notes:
          "实测确认 @zed-industries/codex-acp@0.16.0 基于 ACP v1 schema，暂未实现向客户端转发通用 form elicitation（仅通过 session/request_permission 路由 mcp_tool_call 审批）；全部表单类型已于 Claude 栈 + 本地 MCP Server 实测闭环。",
        emulateSummary: summarizeEmulateCalls(calls),
        acpSummary: summarizeAcpAudit(acpAudit),
      });
      await client.close();
    }

    // 2. Real TUI layer with yolo = true (no --yolo flag)
    {
      const tui = TuiSession.start(sandbox, { args: ["-a", "codex"] });
      try {
        const idle = await tui.waitForText("permissions: YOLO mode", 30_000);
        assertYoloHeader(idle, tui);
        assertComposerUnlocked(tui);

        await tui.submitPrompt("S2_CODEX_TUI");
        const doneScreen = await tui.waitForText("CODEX_YOLO_TUI_DONE", 30_000);
        await tui.waitForStableScreen(250, 5_000);
        expect(doneScreen).toContain("permissions: YOLO mode");
        expect(tui.getHistoryText()).toContain("CODEX_YOLO_TUI_OK");
        expect(tui.getHistoryText()).not.toContain("Press enter to confirm");

        await tui.captureFrame("s2-codex-yolo-complete", "S2", "codex", "S2 Codex config yolo=true 零弹窗完成工具执行");

        recordEvidence({
          scenario: "S2",
          stack: "codex (openai-responses)",
          layer: "tui",
          title: "Codex TUI yolo=true 紫色加粗头部与无弹窗静默放行",
          status: "passed",
          assertions: [
            "TUI 读取 config.toml yolo=true 显示紫色加粗 permissions: YOLO mode",
            "exec_command 与 MCP lookup_ticket 全程无权限弹窗阻塞，平滑执行完结",
          ],
          frameIds: ["s2-codex-yolo-complete"],
        });

        await tui.pressCtrlD();
        await tui.waitForExit(10_000);
      } finally {
        await tui.dispose();
      }
    }
  });
});
