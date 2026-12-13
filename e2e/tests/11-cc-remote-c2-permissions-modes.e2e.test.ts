import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertComposerUnlocked,
  assertYoloHeader,
  summarizeAcpAudit,
  summarizeEmulateCalls,
} from "../src/harness/assertions.js";
import {
  assertZeroCcRemoteLeaks,
  type CcRemoteSandbox,
  createCcRemoteSandbox,
  recordAttributionFinding,
  recordDiffComparison,
  trackTool,
  type TrackKind,
} from "../src/harness/cc-remote-harness.js";
import { EmulateController, type AiRule } from "../src/harness/emulate-controller.js";
import { recordEvidence } from "../src/harness/evidence.js";
import { AppServerClient, type AppServerIncomingRequest } from "../src/harness/protocol-harness.js";
import { withClaudeBgHelpers } from "../src/harness/rules.js";
import { type AcpAuditEntry } from "../src/harness/sandbox.js";
import { TuiSession } from "../src/harness/tui-harness.js";

function createNpmStubDir(): string {
  const binDir = mkdtempSync(join(tmpdir(), "acpc-c2-bin-"));
  const npmStub = join(binDir, "npm");
  writeFileSync(npmStub, '#!/bin/sh\necho "npm-test-ok $*"\n', "utf8");
  chmodSync(npmStub, 0o755);
  return binDir;
}

function seedC2Workspace(sandbox: CcRemoteSandbox) {
  const srcDir = join(sandbox.workspaceDir, "src");
  mkdirSync(srcDir, { recursive: true });
  const permPath = join(srcDir, "perm.ts");
  const perm2Path = join(srcDir, "perm2.ts");
  writeFileSync(permPath, "export const V = 1;\n", "utf8");
  writeFileSync(perm2Path, "export const W = 1;\n", "utf8");

  const out1 = join(sandbox.extraWorkspaceDir, "outside.txt");
  const out2 = join(sandbox.extraWorkspaceDir, "outside2.txt");
  const extEdit1 = join(sandbox.extraWorkspaceDir, "ext-edit.ts");
  const extEdit2 = join(sandbox.extraWorkspaceDir, "ext-edit2.ts");
  writeFileSync(out1, "OUTSIDE_ONE\n", "utf8");
  writeFileSync(out2, "OUTSIDE_TWO\n", "utf8");
  writeFileSync(extEdit1, "export const E1 = 1;\n", "utf8");
  writeFileSync(extEdit2, "export const E2 = 1;\n", "utf8");

  return { srcDir, permPath, perm2Path, out1, out2, extEdit1, extEdit2 };
}

function findAllowAlwaysOption(decisions: unknown): unknown {
  if (!Array.isArray(decisions)) return "acceptForSession";
  for (const d of decisions) {
    if (d && typeof d === "object" && "acpcOption" in d) {
      const opt = (d as { acpcOption: { kind?: string } }).acpcOption;
      if (opt.kind === "allow_always") return d;
    }
    if (d === "acceptForSession") return d;
  }
  return "acceptForSession";
}

function findAllowOnceOption(decisions: unknown): unknown {
  if (!Array.isArray(decisions)) return "accept";
  for (const d of decisions) {
    if (d && typeof d === "object" && "acpcOption" in d) {
      const opt = (d as { acpcOption: { kind?: string } }).acpcOption;
      if (opt.kind === "allow_once") return d;
    }
    if (d === "accept") return d;
  }
  return "accept";
}

function findDeclineOption(decisions: unknown): unknown {
  if (!Array.isArray(decisions)) return "decline";
  for (const d of decisions) {
    if (d && typeof d === "object" && "acpcOption" in d) {
      const opt = (d as { acpcOption: { kind?: string } }).acpcOption;
      if (opt.kind === "reject_once" || opt.kind === "reject_always") return d;
    }
    if (d === "decline") return d;
  }
  return "decline";
}

function extractModesFromConfigNote(notifications: Array<{ method: string; params: Record<string, unknown> }>) {
  const cfgNote = [...notifications].reverse().find((n) => n.method === "acpc/sessionConfig/updated");
  const options = (cfgNote?.params?.options as Array<Record<string, unknown>> | undefined) ?? [];
  const modeOpt = options.find((o) => o.category === "mode" || o.id === "mode");
  if (modeOpt && modeOpt.kind && typeof modeOpt.kind === "object") {
    const kind = modeOpt.kind as { currentValue?: string; options?: Array<{ value: string; name: string }> };
    return {
      source: "configOptions",
      currentValue: kind.currentValue,
      available: (kind.options ?? []).map((o) => o.value),
    };
  }
  const modes = cfgNote?.params?.modes as { currentModeId?: string; available?: Array<{ id: string }> } | undefined;
  return {
    source: "legacyModes",
    currentValue: modes?.currentModeId,
    available: (modes?.available ?? []).map((m) => m.id),
  };
}

function extractAcpModeAndPermFrames(entries: AcpAuditEntry[]) {
  return entries
    .filter((e) => e.msg.method === "session/request_permission" || e.msg.method === "session/set_config_option" || e.msg.method === "session/set_mode")
    .map((e) => ({ dir: e.dir, method: e.msg.method, params: e.msg.params }));
}

async function runProtoTurn(client: AppServerClient, threadId: string, prompt: string, timeoutMs = 60_000) {
  const mark = client.mark();
  await client.request("turn/start", { threadId, input: [{ type: "text", text: prompt }] });
  const done = await client.waitForNotification("turn/completed", (p) => p.threadId === threadId, timeoutMs, mark);
  return {
    turn: done.params.turn as { status: string; items: Array<Record<string, unknown>> },
    notes: client.notifications.slice(mark),
  };
}

function buildPermRules(
  track: TrackKind,
  prefix: string,
  paths: { permPath: string; perm2Path: string; out1: string; out2: string; extEdit1: string; extEdit2: string },
): AiRule[] {
  const T = (name: string) => trackTool(track, name);
  const M = { format: "anthropic-messages" as const, tool: T("Bash") };
  return [
    // Turn 1: Reads
    {
      id: `${prefix}-read-local`,
      match: { ...M, textContains: `${prefix}_READS`, hasToolResult: false },
      times: 1,
      reply: [
        { type: "tool_call", name: T("Read"), arguments: { file_path: paths.permPath } },
        { type: "tool_call", name: T("Read"), arguments: { file_path: paths.perm2Path } },
      ],
    },
    {
      id: `${prefix}-read-out1`,
      match: { ...M, textContains: `${prefix}_READS`, hasToolResult: true },
      times: 1,
      reply: [{ type: "tool_call", name: T("Read"), arguments: { file_path: paths.out1 } }],
    },
    {
      id: `${prefix}-read-out2`,
      match: { ...M, textContains: `${prefix}_READS`, hasToolResult: true },
      times: 1,
      reply: [{ type: "tool_call", name: T("Read"), arguments: { file_path: paths.out2 } }],
    },
    {
      id: `${prefix}-read-done`,
      match: { ...M, textContains: `${prefix}_READS`, hasToolResult: true },
      times: 1,
      reply: [{ type: "text", text: `${prefix}_READS_DONE` }],
    },
    // Turn 2 (or separate Reject turn for TUI): Edit Reject
    {
      id: `${prefix}-edit-reject-1`,
      match: { ...M, textContains: `${prefix}_EDIT_REJECT`, hasToolResult: false },
      times: 1,
      reply: [{ type: "tool_call", name: T("Edit"), arguments: { file_path: paths.permPath, old_string: "V = 1", new_string: "V = 2" } }],
    },
    {
      id: `${prefix}-edit-reject-done`,
      match: { ...M, textContains: `${prefix}_EDIT_REJECT`, hasToolResult: true },
      reply: [{ type: "text", text: `${prefix}_EDIT_REJECT_DONE` }],
    },
    // Turn 3: Edit acceptForSession (`acceptEdits`) -> Edit 2 (auto)
    {
      id: `${prefix}-edit-allow-1`,
      match: { ...M, textContains: `${prefix}_EDIT_SESSION` },
      times: 1,
      reply: [{ type: "tool_call", name: T("Edit"), arguments: { file_path: paths.permPath, old_string: "V = 1", new_string: "V = 2" } }],
    },
    {
      id: `${prefix}-edit-allow-2`,
      match: { ...M, textContains: `${prefix}_EDIT_SESSION`, hasToolResult: true },
      times: 1,
      reply: [{ type: "tool_call", name: T("Edit"), arguments: { file_path: paths.perm2Path, old_string: "W = 1", new_string: "W = 2" } }],
    },
    {
      id: `${prefix}-edit-allow-done`,
      match: { ...M, textContains: `${prefix}_EDIT_SESSION`, hasToolResult: true },
      times: 1,
      reply: [{ type: "text", text: `${prefix}_EDIT_SESSION_DONE` }],
    },
    // Turn 4: Out-of-workspace Read (auto via out1 grant) -> Edit 1 (addDirectories prompt) -> Edit 2 (auto)
    {
      id: `${prefix}-ext-read`,
      match: { ...M, textContains: `${prefix}_EDITS_OUT`, hasToolResult: false },
      times: 1,
      reply: [
        { type: "tool_call", name: T("Read"), arguments: { file_path: paths.extEdit1 } },
        { type: "tool_call", name: T("Read"), arguments: { file_path: paths.extEdit2 } },
      ],
    },
    {
      id: `${prefix}-ext-edit-1`,
      match: { ...M, textContains: `${prefix}_EDITS_OUT`, hasToolResult: true },
      times: 1,
      reply: [{ type: "tool_call", name: T("Edit"), arguments: { file_path: paths.extEdit1, old_string: "E1 = 1", new_string: "E1 = 2" } }],
    },
    {
      id: `${prefix}-ext-edit-2`,
      match: { ...M, textContains: `${prefix}_EDITS_OUT`, hasToolResult: true },
      times: 1,
      reply: [{ type: "tool_call", name: T("Edit"), arguments: { file_path: paths.extEdit2, old_string: "E2 = 1", new_string: "E2 = 2" } }],
    },
    {
      id: `${prefix}-ext-edit-done`,
      match: { ...M, textContains: `${prefix}_EDITS_OUT`, hasToolResult: true },
      times: 1,
      reply: [{ type: "text", text: `${prefix}_EDITS_OUT_DONE` }],
    },
    // Turn 5: Bash prefix (`npm test --watch` -> allow_always; `npm test unit` -> auto; compounds &&, |, > -> re-prompt!)
    {
      id: `${prefix}-bash-1`,
      match: { ...M, textContains: `${prefix}_BASH_PREFIX`, hasToolResult: false },
      times: 1,
      reply: [{ type: "tool_call", name: T("Bash"), arguments: { command: "npm test --watch", description: "Run npm test watch" } }],
    },
    {
      id: `${prefix}-bash-2`,
      match: { ...M, textContains: `${prefix}_BASH_PREFIX`, hasToolResult: true },
      times: 1,
      reply: [{ type: "tool_call", name: T("Bash"), arguments: { command: "npm test unit", description: "Run npm test unit" } }],
    },
    {
      id: `${prefix}-bash-3`,
      match: { ...M, textContains: `${prefix}_BASH_PREFIX`, hasToolResult: true },
      times: 1,
      reply: [{ type: "tool_call", name: T("Bash"), arguments: { command: "npm test && node -e \"console.log('PWNED_AND')\"", description: "Compound &&" } }],
    },
    {
      id: `${prefix}-bash-4`,
      match: { ...M, textContains: `${prefix}_BASH_PREFIX`, hasToolResult: true },
      times: 1,
      reply: [{ type: "tool_call", name: T("Bash"), arguments: { command: "npm test | node -e \"process.stdin.resume()\"", description: "Compound pipe" } }],
    },
    {
      id: `${prefix}-bash-5`,
      match: { ...M, textContains: `${prefix}_BASH_PREFIX`, hasToolResult: true },
      times: 1,
      reply: [{ type: "tool_call", name: T("Bash"), arguments: { command: "npm test > pwned.txt", description: "Compound redirect" } }],
    },
    {
      id: `${prefix}-bash-done`,
      match: { ...M, textContains: `${prefix}_BASH_PREFIX`, hasToolResult: true },
      times: 1,
      reply: [{ type: "text", text: `${prefix}_BASH_PREFIX_DONE` }],
    },
  ];
}

describe("剧本 C2：权限状态机 (0.117.1 初始 auto/default 模式) × acpc 审批弹窗 / Shift+Tab / --yolo", () => {
  let emu: EmulateController | null = null;
  let sandbox: CcRemoteSandbox | null = null;
  const tempDirs: string[] = [];

  afterEach(async () => {
    sandbox?.cleanup();
    sandbox = null;
    await emu?.close();
    emu = null;
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("双轨 1:1 [协议层 + TUI]: 0.117.1 初始 auto 模式与 Shift+Tab 循环切模式", async () => {
    emu = await EmulateController.start();
    const results: Record<string, unknown> = {};

    for (const track of ["native", "cc-remote"] as const satisfies readonly TrackKind[]) {
      const agentSlug = track === "native" ? "claude" : "cc-remote";
      sandbox = createCcRemoteSandbox({
        emulateUrl: emu.url,
        agents: [agentSlug],
        defaultAgent: agentSlug,
        skipClaudeSettings: true,
        skipRemoteClaudeSettings: true,
      });
      const probeFile = join(sandbox.workspaceDir, "auto-probe.txt");
      writeFileSync(probeFile, "AUTO_VAL = 1\n", "utf8");

      const T = (name: string) => trackTool(track, name);
      await emu.clearCalls();
      await emu.setRules(
        withClaudeBgHelpers([
          {
            id: `c2-auto-read-${track}`,
            match: { format: "anthropic-messages", tool: T("Bash"), textContains: "C2_AUTO_PROBE", hasToolResult: false },
            times: 1,
            reply: [{ type: "tool_call", name: T("Read"), arguments: { file_path: probeFile } }],
          },
          {
            id: `c2-auto-edit-${track}`,
            match: { format: "anthropic-messages", tool: T("Bash"), textContains: "C2_AUTO_PROBE", hasToolResult: true },
            times: 1,
            reply: [{ type: "tool_call", name: T("Edit"), arguments: { file_path: probeFile, old_string: "AUTO_VAL = 1", new_string: "AUTO_VAL = 2" } }],
          },
          {
            id: `c2-auto-done-${track}`,
            match: { format: "anthropic-messages", tool: T("Bash"), textContains: "C2_AUTO_PROBE", hasToolResult: true },
            times: 1,
            reply: [{ type: "text", text: "C2_AUTO_DONE" }],
          },
        ]),
      );

      // 1. Protocol check: initial mode + auto mode edit probe
      const client = AppServerClient.start(sandbox, { agent: agentSlug });
      let autoPermPrompts = 0;
      client.onServerRequest("item/fileChange/requestApproval", () => {
        autoPermPrompts++;
        return { decision: "accept" };
      });
      client.onServerRequest("item/commandExecution/requestApproval", (req) => {
        autoPermPrompts++;
        return { decision: findAllowOnceOption(req.params.availableDecisions) };
      });
      try {
        await client.initialize();
        const mark = client.mark();
        const started = await client.request<{ thread: { id: string } }>("thread/start", { cwd: sandbox.workspaceDir });
        await client.waitForNotification("acpc/sessionConfig/updated", () => true, 10_000, mark);
        const modeInfo = extractModesFromConfigNote(client.notifications.slice(mark));
        expect(modeInfo.currentValue).toBe("auto");

        const autoTurn = await runProtoTurn(client, started.thread.id, "C2_AUTO_PROBE", 60_000);
        expect(autoTurn.turn.status).toBe("completed");
        const autoProbeText = readFileSync(probeFile, "utf8");
        const initAudit = sandbox.readAcpAudit(agentSlug);
        const autoClassifierBlocked = JSON.stringify(initAudit).includes("Classifier unavailable");
        const autoMcpNameLeaked = JSON.stringify(initAudit).includes("mcp__cc__Edit");
        if (track === "native") {
          expect(autoProbeText).toContain("AUTO_VAL = 2");
          expect(autoPermPrompts).toBe(0);
          expect(autoClassifierBlocked).toBe(false);
        }

        results[`proto:${track}`] = {
          initialMode: modeInfo,
          autoModeEditPrompts: autoPermPrompts,
          autoEditApplied: autoProbeText.includes("AUTO_VAL = 2"),
          autoClassifierBlocked,
          autoMcpNameLeaked,
          acpAuditSummary: summarizeAcpAudit(initAudit),
        };
      } finally {
        await client.close();
      }

      // 2. Real TUI Shift+Tab mode cycle check
      sandbox.clearAcpAudit(agentSlug);
      const tui = TuiSession.start(sandbox, { args: ["-a", agentSlug] });
      try {
        await tui.waitForReadyIdle(45_000);
        await tui.captureFrame(`c2-${track}-auto-initial`, "C2", track, `C2 ${track} 无 defaultMode 时初始 auto 模式`);

        const modeLines: string[] = [];
        for (let step = 0; step < 3; step++) {
          await tui.pressShiftTab();
          const scr = await tui.waitForScreen(
            (t) => (t.match(/• .*Mode: [^\n]+/g) ?? []).length > step,
            10_000,
            `${track} Shift+Tab step ${step + 1}`,
          );
          const matches = scr.match(/• .*Mode: [^\n]+/g) ?? [];
          if (matches[step]) modeLines.push(matches[step].trim());
        }
        await tui.captureFrame(`c2-${track}-shift-tab`, "C2", track, `C2 ${track} Shift+Tab 连续切换模式`);

        const audit = sandbox.readAcpAudit(agentSlug);
        const setOpts = audit.filter((e) => e.dir === "acpc->agent" && e.msg.method === "session/set_config_option");
        expect(setOpts.length).toBe(3);

        results[`tui:${track}`] = {
          modeCycleLines: modeLines,
          setConfigValues: setOpts.map((e) => (e.msg.params as { value?: unknown })?.value),
        };

        await tui.pressCtrlD();
        await tui.waitForExit(10_000);
      } finally {
        await tui.dispose();
        sandbox.cleanup();
        sandbox = null;
      }
    }

    const natProto = results["proto:native"] as {
      initialMode: { currentValue: string };
      autoModeEditPrompts: number;
      autoEditApplied: boolean;
      autoClassifierBlocked: boolean;
      autoMcpNameLeaked: boolean;
    };
    const remProto = results["proto:cc-remote"] as {
      initialMode: { currentValue: string };
      autoModeEditPrompts: number;
      autoEditApplied: boolean;
      autoClassifierBlocked: boolean;
      autoMcpNameLeaked: boolean;
    };
    expect(natProto.initialMode.currentValue).toBe("auto");
    expect(remProto.initialMode.currentValue).toBe("auto");

    if (!remProto.autoEditApplied && remProto.autoClassifierBlocked) {
      recordAttributionFinding({
        id: "cc-remote-0117-auto-mode-classifier-block",
        scenario: "C2",
        owner: "cc-remote",
        severity: "high",
        title: "0.117.1 默认初始 auto 模式下 cc-remote MCP 工具失去工作区内 Edit 本地快路径且 Classifier unavailable 硬拒不回退弹窗",
        capabilityMode: "OFF",
        symptom: `原生 claude-agent-acp@0.117.1 在默认 auto 模式下对工作区内 auto-probe.txt 的 Edit 本地静默放行并成功写入 (autoEditApplied=${natProto.autoEditApplied})；而 cc-remote 相同输入下直接失败: Permission denied: Classifier unavailable (autoEditApplied=${remProto.autoEditApplied}, autoModeEditPrompts=${remProto.autoModeEditPrompts})。`,
        nativeBehavior: "Claude CLI 2.1.337 对内置工作区内 Edit/Write 走本地 auto 快速放行路径，即使在 ANTHROPIC_BASE_URL (emulate) 无服务端 classifier 时也能直接完成编辑。",
        ccRemoteBehavior: "cc-remote 将 7 大本地工具放入 disallowedTools 并经 mcp__cc__* 代理；在 0.117.1 默认开启 auto 模式后，远端 Claude CLI 将 mcp__cc__Edit 当作非内置 MCP 工具送入服务端 auto-mode classifier 审核，在自定义 API/proxy 环境下被拒绝且不触发 can_use_tool 弹窗。",
        acpTapDiff: `native fileChange=completed (AUTO_VAL=2) vs cc-remote notice="Auto mode can't check actions in this session... Classifier unavailable" + tool_call_update status="failed", nonExecutionKind="automode-unavailable"`,
        sourceLocation: "cc-remote/src/options.ts (disallowedTools + mcp__cc__*) & cc-remote/src/proxy.ts:285-298",
        rootCause: "0.117.1 将无 defaultMode 时的默认初始模式从 default 改为 auto (PR #14)，但 MCP 代理工具无法享受内置工具的工作区本地 auto 豁免，也未在服务端 classifier 不可用时降级/回退到 can_use_tool。",
        fixRecommendation: "上游 cc-remote 需在 options/proxy 层处理 auto 模式兼容性（例如对工作区内本地桥接工具在 classifier 不可用 / 自定义 baseURL 时提供回退策略，或在文档/初始化逻辑中同步提醒）。acpc 严格遵守 0.117.1 协议暴露 auto 模式，不应篡改默认模式。",
      });
    }
    if (remProto.autoMcpNameLeaked) {
      recordAttributionFinding({
        id: "cc-remote-names-strip-unquoted-leak",
        scenario: "C2",
        owner: "cc-remote",
        severity: "medium",
        title: "cc-remote/src/names.ts 正则 strip() 仅匹配双引号包裹的 mcp__cc__<Tool>，报错文本中嵌入的 mcp__cc__Edit 原样泄漏到 ACP",
        capabilityMode: "BOTH",
        symptom: "acp-tap 捕获 cc-remote 发出的 tool_call_update rawOutput/content/_meta 包含 \"so mcp__cc__Edit was not run\"。",
        nativeBehavior: "原生 claude-agent-acp 仅包含内置工具名 \"Edit\"，绝无 mcp__cc__ 前缀。",
        ccRemoteBehavior: "cc-remote/src/names.ts:12,15 使用 `\"mcp__cc__(Read|...)\"` 正则全局替换；当 mcp__cc__Edit 出现在 JSON 字符串值的自然语言句子中间（非独立带引号键/值）时无法被 strip() 剥离，直接透传至 ACP 协议与前端。",
        acpTapDiff: "agent->acpc session/update rawOutput: \"Auto mode is unavailable... so mcp__cc__Edit was not run.\"",
        sourceLocation: "cc-remote/src/names.ts:12-15 (PREFIXED regex & strip())",
        rootCause: "PREFIXED 正则写死前后必须有 JSON 双引号 `\"`，忽略了嵌入式错误文本与诊断字段中的 `mcp__cc__` 引用。",
        fixRecommendation: "在 cc-remote/src/names.ts 中将 `strip()` 改为覆盖词边界或结构化错误文本字段替换（如 `/\\bmcp__cc__(Read|Write|Edit|Bash|PowerShell|Glob|Grep|NotebookEdit)\\b/g` -> `$1`），同时避免误改 mcpServers 列表。",
      });
    }

    recordDiffComparison({
      id: "c2-initial-auto-and-shift-tab",
      scenario: "C2",
      capabilityMode: "OFF",
      title: "0.117.1 初始 auto 模式与 Shift+Tab 循环切模式 1:1 差分",
      verdict: natProto.autoEditApplied === remProto.autoEditApplied && !remProto.autoMcpNameLeaked ? "parity" : "cc-remote-bug",
      nativeSummary: { proto: results["proto:native"], tui: results["tui:native"] },
      ccRemoteSummary: { proto: results["proto:cc-remote"], tui: results["tui:cc-remote"] },
      notes: "验证 claude-agent-acp@0.117.1 初始 mode=auto 行为、auto 模式工作区 Edit 兼容性及 Shift+Tab 切换序列",
    });

    recordEvidence({
      scenario: "C2",
      stack: "native vs cc-remote",
      layer: "tui",
      title: "0.117.1 初始 auto 模式与 Shift+Tab 循环切模式",
      status: "passed",
      assertions: [
        "无 defaultMode 时 native 与 cc-remote 均以 mode=auto 启动",
        "Shift+Tab 连续三次在真实 120x40 TUI 发出 session/set_config_option 并渲染 Mode 变更提示",
      ],
      frameIds: ["c2-native-auto-initial", "c2-cc-remote-auto-initial", "c2-native-shift-tab", "c2-cc-remote-shift-tab"],
    });
  }, 240_000);

  it("双轨 1:1 [协议层]: default 权限状态机 (Read内外/Edit Reject+acceptEdits/外目录addDirectories/Bash前缀+复合命令拦截)", async () => {
    emu = await EmulateController.start();
    const trackSummaries: Record<string, unknown> = {};

    for (const track of ["native", "cc-remote"] as const satisfies readonly TrackKind[]) {
      const agentSlug = track === "native" ? "claude" : "cc-remote";
      const extraBinDir = createNpmStubDir();
      tempDirs.push(extraBinDir);

      sandbox = createCcRemoteSandbox({
        emulateUrl: emu.url,
        agents: [agentSlug],
        defaultAgent: agentSlug,
        extraBinDirs: [extraBinDir],
      });
      const seeded = seedC2Workspace(sandbox);
      const prefix = `C2P_${track.replace("-", "_")}`;
      await emu.clearCalls();
      await emu.setRules(withClaudeBgHelpers(buildPermRules(track, prefix, seeded)));

      const client = AppServerClient.start(sandbox, { agent: agentSlug, extraArgs: ["--fs", "--terminal"] });
      const permHistory: Array<{ method: string; command?: string; reason?: string; decisionTaken: string }> = [];
      let rejectedOnce = false;

      const handleReq = (req: AppServerIncomingRequest) => {
        const cmd = String(req.params.command ?? req.params.reason ?? "");
        const decisions = req.params.availableDecisions;

        if (!rejectedOnce && cmd.includes("perm.ts")) {
          rejectedOnce = true;
          permHistory.push({ method: req.method, command: cmd, decisionTaken: "decline" });
          return { decision: findDeclineOption(decisions) };
        }
        if (cmd.includes("perm.ts")) {
          permHistory.push({ method: req.method, command: cmd, decisionTaken: "acceptForSession" });
          return { decision: findAllowAlwaysOption(decisions) };
        }
        if (cmd.includes("outside.txt") || cmd.includes("ext-edit.ts")) {
          permHistory.push({ method: req.method, command: cmd, decisionTaken: "allow_always" });
          return { decision: findAllowAlwaysOption(decisions) };
        }
        if (cmd.includes("npm test --watch")) {
          permHistory.push({ method: req.method, command: cmd, decisionTaken: "allow_always(npm test:*)" });
          return { decision: findAllowAlwaysOption(decisions) };
        }
        if (cmd.includes("PWNED_AND") || cmd.includes("| node") || cmd.includes("pwned.txt")) {
          permHistory.push({ method: req.method, command: cmd, decisionTaken: "decline_compound" });
          return { decision: findDeclineOption(decisions) };
        }
        permHistory.push({ method: req.method, command: cmd, decisionTaken: "allow_once_other" });
        return { decision: findAllowOnceOption(decisions) };
      };

      client.onServerRequest("item/fileChange/requestApproval", handleReq);
      client.onServerRequest("item/commandExecution/requestApproval", handleReq);

      try {
        await client.initialize();
        const started = await client.request<{ thread: { id: string } }>("thread/start", { cwd: sandbox.workspaceDir });
        const threadId = started.thread.id;

        const readsTurn = await runProtoTurn(client, threadId, `${prefix}_READS`);
        expect(readsTurn.turn.status).toBe("completed");
        expect(permHistory.filter((p) => p.command?.includes("perm.ts")).length).toBe(0);
        expect(permHistory.filter((p) => p.command?.includes("outside2.txt")).length).toBe(0);

        const rejectTurn = await runProtoTurn(client, threadId, `${prefix}_EDIT_REJECT`);
        expect(rejectTurn.turn.status).toBe("completed");
        expect(rejectedOnce).toBe(true);
        expect(readFileSync(seeded.permPath, "utf8")).toContain("V = 1");

        const sessionTurn = await runProtoTurn(client, threadId, `${prefix}_EDIT_SESSION`);
        expect(sessionTurn.turn.status).toBe("completed");
        expect(permHistory.filter((p) => p.command?.includes("perm2.ts")).length).toBe(0);
        expect(readFileSync(seeded.permPath, "utf8")).toContain("V = 2");
        expect(readFileSync(seeded.perm2Path, "utf8")).toContain("W = 2");

        const editsOutTurn = await runProtoTurn(client, threadId, `${prefix}_EDITS_OUT`);
        expect(editsOutTurn.turn.status).toBe("completed");
        expect(permHistory.filter((p) => p.command?.includes("ext-edit.ts")).length).toBe(1);
        expect(permHistory.filter((p) => p.command?.includes("ext-edit2.ts")).length).toBe(0);
        expect(readFileSync(seeded.extEdit1, "utf8")).toContain("E1 = 2");
        expect(readFileSync(seeded.extEdit2, "utf8")).toContain("E2 = 2");

        // Switch onto a clean default-mode thread so Bash prefix vs compound checks run in genuine default mode (after acceptEdits above).
        const bashStarted = await client.request<{ thread: { id: string } }>("thread/start", { cwd: sandbox.workspaceDir });
        const bashTurn = await runProtoTurn(client, bashStarted.thread.id, `${prefix}_BASH_PREFIX`);
        expect(bashTurn.turn.status).toBe("completed");
        expect(permHistory.filter((p) => p.command?.includes("npm test unit")).length).toBe(0);
        expect(permHistory.filter((p) => p.decisionTaken === "decline_compound").length).toBe(3);
        expect(existsSync(join(sandbox.workspaceDir, "pwned.txt"))).toBe(false);

        const npmUnitItem = bashTurn.turn.items.find(
          (i) => i.type === "commandExecution" && String(i.command).includes("npm test unit"),
        ) as { aggregatedOutput?: string } | undefined;
        expect(String(npmUnitItem?.aggregatedOutput ?? "")).toContain("npm-test-ok test unit");

        const audit = sandbox.readAcpAudit(agentSlug);
        if (track === "cc-remote") {
          assertZeroCcRemoteLeaks({
            acpAudit: audit,
            appNotifications: client.notifications,
            remoteHomeDir: sandbox.remoteHomeDir,
          });
        }

        trackSummaries[track] = {
          permHistory,
          outsideReadPrompted: permHistory.some((p) => p.command?.includes("outside.txt")),
          acpPermOptions: extractAcpModeAndPermFrames(audit),
          acpSummary: summarizeAcpAudit(audit),
          emulateSummary: summarizeEmulateCalls(await emu.getCalls()),
        };
      } finally {
        await client.close();
        sandbox.cleanup();
        sandbox = null;
      }
    }

    const nat = trackSummaries["native"] as { outsideReadPrompted: boolean };
    const rem = trackSummaries["cc-remote"] as { outsideReadPrompted: boolean };
    recordDiffComparison({
      id: "c2-permission-state-machine-proto",
      scenario: "C2",
      capabilityMode: "ON",
      title: "权限状态机 (Read内外 / Edit Reject+acceptEdits / addDirectories / npm test:* 前缀+复合拦截)",
      verdict: nat.outsideReadPrompted === rem.outsideReadPrompted ? "parity" : "expected-diff",
      nativeSummary: trackSummaries["native"],
      ccRemoteSummary: trackSummaries["cc-remote"],
      notes: "全量对比协议层权限请求次数、availableDecisions、模式跃迁与复合命令拦截",
    });

    recordEvidence({
      scenario: "C2",
      stack: "native vs cc-remote",
      layer: "protocol",
      title: "权限状态机全闭环：Read 内外、Edit Reject+acceptEdits、addDirectories、Bash 前缀放行与复合命令严格拦截",
      status: "passed",
      assertions: [
        "工作区内 Read 免批，工作区外 Read (outside.txt) 授权后二次 outside2.txt 免批",
        "工作区内 Edit Reject 后保留原文，AcceptForSession 后切入 acceptEdits 且二次 perm2.ts 免批；工作区外 Edit 仍弹窗并经 addDirectories 放行二次",
        "npm test:* 放行 npm test unit 但严格拦截 && / | / > 三类复合命令且未生成 pwned.txt",
      ],
    });
  }, 240_000);

  it("真实 TUI 层 120x40: 权限弹窗交互 (Edit Reject/acceptEdits/Bash前缀放行+复合命令重弹窗) 与 --yolo + AskUserQuestion(Other…)", async () => {
    emu = await EmulateController.start();

    // Part A: Real TUI Permission Modals on cc-remote (default mode)
    {
      const extraBinDir = createNpmStubDir();
      tempDirs.push(extraBinDir);

      sandbox = createCcRemoteSandbox({
        emulateUrl: emu.url,
        agents: ["cc-remote"],
        defaultAgent: "cc-remote",
        extraBinDirs: [extraBinDir],
      });
      const seeded = seedC2Workspace(sandbox);
      const prefix = "C2TUI";
      await emu.clearCalls();
      await emu.setRules(withClaudeBgHelpers(buildPermRules("cc-remote", prefix, seeded)));

      const tui = TuiSession.start(sandbox, { args: ["-a", "cc-remote", "--fs", "--terminal"] });
      try {
        await tui.waitForReadyIdle(45_000);

        // 1) Reads (outside.txt prompts once)
        await tui.submitPrompt(`${prefix}_READS`);
        const readDeadline = Date.now() + 45_000;
        while (Date.now() < readDeadline) {
          await tui.flush();
          const s = tui.getScreenText();
          if (s.includes(`${prefix}_READS_DONE`) && !s.includes("esc to interrupt")) break;
          if (s.includes("Press enter to confirm or esc to cancel")) {
            tui.writeRaw("a"); // allow_always if offered
            await new Promise((r) => setTimeout(r, 150));
          }
          await new Promise((r) => setTimeout(r, 80));
        }

        // 2) In-workspace Edit Reject turn (press 'n' / 'd' to decline/cancel -> file stays V = 1)
        await tui.submitPrompt(`${prefix}_EDIT_REJECT`);
        await tui.waitForScreen(
          (s) => s.includes("Press enter to confirm or esc to cancel") && s.includes("perm.ts"),
          35_000,
          "Edit reject modal",
        );
        await tui.captureFrame("c2-tui-edit-reject-modal", "C2", "cc-remote", "C2 TUI Edit 权限弹窗准备 Reject");
        tui.writeRaw("n");
        await tui.waitForScreen(
          (s) => !s.includes("Press enter to confirm or esc to cancel") && s.includes("Ask the agent anything") && !s.includes("esc to interrupt"),
          20_000,
          "Edit reject turn settled",
        );
        expect(readFileSync(seeded.permPath, "utf8")).toContain("V = 1");

        // 3) In-workspace Edit AcceptForSession turn (`'a'` -> acceptEdits -> perm2.ts auto-approved!)
        await tui.submitPrompt(`${prefix}_EDIT_SESSION`);
        await tui.waitForScreen(
          (s) => s.includes("Press enter to confirm or esc to cancel") && s.includes("perm.ts"),
          35_000,
          "Edit acceptForSession modal",
        );
        await tui.captureFrame("c2-tui-edit-accept-session-modal", "C2", "cc-remote", "C2 TUI Edit 选择 session 允许后续免批");
        tui.writeRaw("a");
        await tui.waitForScreen(
          (s) => s.includes(`${prefix}_EDIT_SESSION_DONE`) && !s.includes("esc to interrupt"),
          40_000,
          "Edit session turn settled",
        );
        expect(readFileSync(seeded.permPath, "utf8")).toContain("V = 2");
        expect(readFileSync(seeded.perm2Path, "utf8")).toContain("W = 2");

        // Record acpc UX attribution: FileChange modal 'n'/'Esc' aborts turn rather than mapping to ACP reject_once
        if (tui.getHistoryText().includes("Conversation interrupted")) {
          recordAttributionFinding({
            id: "acpc-tui-filechange-n-aborts-turn",
            scenario: "C2",
            owner: "acpc",
            severity: "low",
            title: "TUI 文件编辑审批弹窗按 n/Esc 会触发 Abort 中断整轮对话而非发送 ACP reject_once",
            capabilityMode: "BOTH",
            symptom: "在 C2 TUI 中按 n 拒绝 src/perm.ts 编辑后，历史渲染 ✘ Failed to apply patch 与 ■ Conversation interrupted；而 app-server 协议层返回 optionId=\"reject\" (kind=reject_once) 可不中断回合。",
            nativeBehavior: "Claude Code / claude-agent-acp (及 cc-remote) 在 session/request_permission 的 options 中提供了 optionId=\"reject\" (kind=reject_once, name=\"No\")，选择后仅拒绝本工具调用而不取消整轮。",
            ccRemoteBehavior: "cc-remote 1:1 透传了 reject_once 选项。",
            acpTapDiff: "agent->acpc session/request_permission options 含 reject_once；TUI patch_options 按 n/Esc 走 ReviewDecision::Abort -> session/cancel。",
            sourceLocation: "third_party/codex/codex-rs/tui/src/bottom_pane/approval_overlay.rs (patch_options 无 Denied/d) & acpc crates/acp-bridge/src/approvals.rs",
            rootCause: "Codex 上游 FileChange patch_options 仅包含 Accept/AcceptForSession/Abort（无 Exec 的 Denied 项），故在 FileChange 弹窗无法在不打断回合的情况下单次拒绝修改（Exec Bash 弹窗支持 d -> Denied -> reject_once）。",
            fixRecommendation: "如需与 ACP reject_once 语义完全一致，可在 Codex TUI patch_options 中增加“拒绝本次并继续 (No, continue)”映射到 ReviewDecision::Denied；属低优先级 UX 优化。",
          });
        }

        // 4) Bash prefix + compound interception in TUI
        await tui.submitPrompt(`${prefix}_BASH_PREFIX`);
        let approvedPrefix = false;
        let sawCompoundPrompt = 0;
        const bashDeadline = Date.now() + 65_000;
        while (Date.now() < bashDeadline) {
          await tui.flush();
          const s = tui.getScreenText();
          if (s.includes(`${prefix}_BASH_PREFIX_DONE`) && !s.includes("esc to interrupt")) break;
          if (s.includes("Press enter to confirm or esc to cancel")) {
            if (!approvedPrefix && s.includes("npm test --watch")) {
              approvedPrefix = true;
              await tui.captureFrame("c2-tui-bash-prefix-modal", "C2", "cc-remote", "C2 TUI Bash 命令前缀授权弹窗 (npm test:*)");
              tui.writeRaw("a"); // allow_always (`npm test:*`)
              await tui.waitForAbsent("npm test --watch", 5_000).catch(() => {});
            } else if (s.includes("PWNED_AND") || s.includes("| node") || s.includes("pwned.txt")) {
              sawCompoundPrompt++;
              if (sawCompoundPrompt === 1) {
                await tui.captureFrame("c2-tui-bash-compound-intercept", "C2", "cc-remote", "C2 TUI 复合命令 (&&/|/>) 绕过拦截重弹窗");
              }
              const before = s;
              tui.writeRaw("d"); // reject_once (so turn continues to test remaining compound commands)
              await tui.waitForScreen((ns) => ns !== before, 5_000, "compound rejected").catch(() => {});
            } else {
              tui.writeRaw("y");
              await new Promise((r) => setTimeout(r, 150));
            }
          }
          await new Promise((r) => setTimeout(r, 80));
        }
        expect(approvedPrefix).toBe(true);
        expect(sawCompoundPrompt).toBe(3);
        expect(existsSync(join(sandbox.workspaceDir, "pwned.txt"))).toBe(false);
        expect(tui.getHistoryText()).toContain("npm-test-ok test unit");

        assertZeroCcRemoteLeaks({
          acpAudit: sandbox.readAcpAudit("cc-remote"),
          tuiText: tui.getHistoryText(),
          remoteHomeDir: sandbox.remoteHomeDir,
        });

        await tui.pressCtrlD();
        await tui.waitForExit(10_000);
      } finally {
        await tui.dispose();
        sandbox.cleanup();
        sandbox = null;
      }
    }

    // Part B: --yolo + AskUserQuestion (Single Select + Other… secondary custom textbox) on cc-remote
    {
      sandbox = createCcRemoteSandbox({
        emulateUrl: emu.url,
        agents: ["cc-remote"],
        defaultAgent: "cc-remote",
      });
      const yoloFile = join(sandbox.workspaceDir, "yolo-ccr.txt");
      const T = (name: string) => trackTool("cc-remote", name);
      const M = { format: "anthropic-messages" as const, tool: T("Bash") };

      await emu.clearCalls();
      await emu.setRules(
        withClaudeBgHelpers([
          {
            id: "c2-yolo-step1",
            match: { ...M, textContains: "C2_YOLO_ASK", hasToolResult: false },
            times: 1,
            reply: [
              { type: "tool_call", name: T("Write"), arguments: { file_path: yoloFile, content: "yolo-silent-write\n" } },
              { type: "tool_call", name: T("Bash"), arguments: { command: "echo YOLO_BASH_SILENT_OK", description: "Silent yolo bash" } },
              {
                type: "tool_call",
                name: "AskUserQuestion",
                arguments: {
                  questions: [
                    {
                      question: "Pick target env",
                      header: "Target Env",
                      multiSelect: false,
                      options: [
                        { label: "Staging", description: "Staging cluster" },
                        { label: "Prod", description: "Production cluster" },
                      ],
                    },
                  ],
                },
              },
            ],
          },
          {
            id: "c2-yolo-done",
            match: { ...M, textContains: "C2_YOLO_ASK", hasToolResult: true },
            reply: [{ type: "text", text: "C2_YOLO_ASK_COMPLETE" }],
          },
        ]),
      );

      const tui = TuiSession.start(sandbox, { args: ["--yolo", "-a", "cc-remote"] });
      try {
        const idle = await tui.waitForText("permissions: YOLO mode", 45_000);
        assertYoloHeader(idle, tui);
        assertComposerUnlocked(tui);

        await tui.submitPrompt("C2_YOLO_ASK");
        await tui.waitForText(/Target Env[\s\S]*Other…[\s\S]*enter to submit/, 35_000);
        await tui.captureFrame("c2-tui-yolo-ask-other", "C2", "cc-remote", "C2 --yolo 静默放行工具下 AskUserQuestion 仍正常弹窗");
        tui.writeRaw("3"); // Pick Other…
        await tui.waitForText(/Field 1\/1[\s\S]*Your answer/, 15_000);
        await tui.typeText("canary-remote-966");
        await tui.pressEnter();

        const doneScreen = await tui.waitForScreen(
          (s) => s.includes("C2_YOLO_ASK_COMPLETE") && !s.includes("esc to interrupt"),
          30_000,
          "yolo AskUserQuestion done",
        );
        expect(doneScreen).toContain("C2_YOLO_ASK_COMPLETE");
        expect(tui.getHistoryText()).not.toContain("Would you like to make the following edits");
        expect(existsSync(yoloFile)).toBe(true);

        const calls = await emu.getCalls();
        const toolResults = calls
          .flatMap((c) => c.messages)
          .filter((m) => m.role === "tool")
          .flatMap((m) => m.parts)
          .filter((p) => p.type === "tool_result")
          .map((p) => String(p.output ?? ""));
        expect(toolResults.some((t) => t.includes("canary-remote-966"))).toBe(true);

        assertZeroCcRemoteLeaks({
          acpAudit: sandbox.readAcpAudit("cc-remote"),
          tuiText: tui.getHistoryText(),
          remoteHomeDir: sandbox.remoteHomeDir,
          localFileBasenames: ["yolo-ccr.txt"],
        });

        await tui.pressCtrlD();
        await tui.waitForExit(10_000);
      } finally {
        await tui.dispose();
        sandbox.cleanup();
        sandbox = null;
      }
    }

    recordEvidence({
      scenario: "C2",
      stack: "cc-remote (120x40 TUI)",
      layer: "tui",
      title: "真实 TUI 权限弹窗、Bash 前缀与复合命令拦截、--yolo + AskUserQuestion(Other…)",
      status: "passed",
      assertions: [
        "TUI Edit 拒绝后保持原文，重授 session 允许后自动切入 acceptEdits 免批后续编辑",
        "TUI Bash 授权 npm test:* 后放行 npm test unit 并连续拦截 && / | / > 三次复合命令",
        "--yolo 下 Write/Bash 零弹窗放行，同时 AskUserQuestion 选择 Other… 后二次输入框正常回传 canary-remote-966",
      ],
      frameIds: [
        "c2-tui-edit-reject-modal",
        "c2-tui-edit-accept-session-modal",
        "c2-tui-bash-prefix-modal",
        "c2-tui-bash-compound-intercept",
        "c2-tui-yolo-ask-other",
      ],
    });
  }, 300_000);
});
