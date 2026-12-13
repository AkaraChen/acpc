import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertComposerUnlocked,
  assertDefaultHeader,
  assertDiffCountsStyled,
  summarizeAcpAudit,
  summarizeEmulateCalls,
} from "../src/harness/assertions.js";
import { EmulateController } from "../src/harness/emulate-controller.js";
import { recordEvidence } from "../src/harness/evidence.js";
import { AppServerClient } from "../src/harness/protocol-harness.js";
import { withClaudeBgHelpers } from "../src/harness/rules.js";
import { createSandbox, type Sandbox } from "../src/harness/sandbox.js";
import { colorValueToRgb, isGreenCell, isRedCell, TuiSession } from "../src/harness/tui-harness.js";

function extractConfirmModal(screen: string): string {
  const lines = screen.split("\n");
  const footerIdx = lines.findLastIndex((line) => line.includes("Press enter to confirm or esc to cancel"));
  if (footerIdx === -1) return "";
  let startIdx = Math.max(0, footerIdx - 8);
  for (let i = footerIdx - 1; i >= Math.max(0, footerIdx - 14); i--) {
    if (/Would you like|Do you want|Approve|Allow/i.test(lines[i])) {
      startIdx = i;
      break;
    }
  }
  return lines.slice(startIdx, footerIdx + 1).join("\n");
}

async function dismissConfirmModal(tui: TuiSession, key: string, prevScreen: string): Promise<void> {
  const before = extractConfirmModal(prevScreen);
  tui.writeRaw(key);
  await tui.waitForScreen((s) => extractConfirmModal(s) !== before, 5_000, "approval modal dismissed or advanced");
}

function seedScenario1Workspace(wsDir: string): {
  calcPath: string;
  legacyPath: string;
  helperPath: string;
  origCalc: string;
  origLegacy: string;
} {
  const srcDir = join(wsDir, "src");
  mkdirSync(srcDir, { recursive: true });

  const calcLines: string[] = [
    "// Calculator module",
    "export function add(a: number, b: number): number {",
    "  return a - b; // BUG_TOP",
    "}",
  ];
  for (let i = 1; i <= 16; i++) {
    calcLines.push(`export const CONST_${i} = ${i};`);
  }
  calcLines.push("export function mul(a: number, b: number): number {");
  calcLines.push("  return a + b; // BUG_BOTTOM");
  calcLines.push("}");
  const origCalc = calcLines.join("\n") + "\n";

  const origLegacy = [
    "// Legacy module",
    "export const VERSION = 1;",
    "export function legacyName(): string {",
    '  return "legacy-v1";',
    "}",
    "export const KEEP_LINE = true;",
    "",
  ].join("\n");

  const calcPath = join(srcDir, "calc.ts");
  const legacyPath = join(srcDir, "legacy.ts");
  const helperPath = join(srcDir, "helper.ts");
  writeFileSync(calcPath, origCalc, "utf8");
  writeFileSync(legacyPath, origLegacy, "utf8");
  return { calcPath, legacyPath, helperPath, origCalc, origLegacy };
}

const NEW_HELPER_TEXT = [
  "export function clamp(val: number, min: number, max: number): number {",
  "  return Math.max(min, Math.min(max, val));",
  "}",
  "",
].join("\n");

const NEW_LEGACY_TEXT = [
  "// Legacy module",
  "export const VERSION = 2;",
  "export function legacyName(): string {",
  '  return "legacy-v2";',
  "}",
  "export const KEEP_LINE = true;",
  "export const MIGRATED = true;",
  "",
].join("\n");

const ANSI_AND_TABLE_REPLY = [
  "重构完成：\x1b[1;32mANSI_BOLD_GREEN\x1b[0m 与 \x1b[48;5;236;38;5;220mANSI_256_TAG\x1b[0m 已验证。",
  "",
  "| 模块 | 状态 | 变更行数 |",
  "|:---|:---:|---:|",
  "| `src/calc.ts` | \x1b[32mPASS\x1b[0m | 4 |",
  "| `src/legacy.ts` | \x1b[31mFIXED\x1b[0m | 3 |",
  "| `src/helper.ts` | \x1b[32mADDED\x1b[0m | 3 |",
].join("\n");

describe("剧本 1：Bug 排查与多文件重构全闭环", () => {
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

  function claudeRefactorRules(
    files: ReturnType<typeof seedScenario1Workspace>,
    promptMarker: string,
    rejectTarget: "helper_write" | "bash_cmd" = "helper_write",
  ) {
    const oldCalcSpan = files.origCalc.split("\n").slice(1, 23).join("\n");
    const newCalcSpan = oldCalcSpan
      .replace("return a - b; // BUG_TOP", "return a + b; // FIXED_TOP")
      .replace("return a + b; // BUG_BOTTOM", "return a * b; // FIXED_BOTTOM");

    const rejectHelperRule =
      rejectTarget === "helper_write"
        ? [
            {
              id: "s1-claude-step2-reject-write",
              match: { format: "anthropic-messages" as const, textContains: promptMarker, tool: "Bash", hasToolResult: true },
              times: 1,
              reply: [
                { type: "tool_call" as const, name: "Write", arguments: { file_path: files.helperPath, content: NEW_HELPER_TEXT } },
              ],
            },
          ]
        : [];

    const retryBashRule =
      rejectTarget === "bash_cmd"
        ? [
            {
              id: "s1-claude-step4-bash-retry",
              match: { format: "anthropic-messages" as const, textContains: promptMarker, tool: "Bash", hasToolResult: true },
              times: 1,
              reply: [
                {
                  type: "tool_call" as const,
                  name: "Bash",
                  arguments: {
                    command: "node -e 'console.log(\"CHECK_OK_957\")' && printf '```ts\\nconst nested = 1;\\n```\\n'",
                    description: "Verify nested markdown fence output",
                  },
                },
              ],
            },
          ]
        : [];

    return withClaudeBgHelpers([
      {
        id: "s1-claude-step1-read-plan",
        match: { format: "anthropic-messages", textContains: promptMarker, tool: "Bash", hasToolResult: false },
        times: 1,
        reply: [
          { type: "reasoning", text: "First inspect calc.ts and plan the bugfix steps." },
          {
            type: "tool_call",
            name: "TodoWrite",
            arguments: {
              todos: [
                { content: "Inspect calc.ts and grep BUG markers", status: "in_progress", activeForm: "Inspecting calc.ts" },
                { content: "Create helper.ts and fix calc.ts", status: "pending", activeForm: "Fixing files" },
                { content: "Run verification script", status: "pending", activeForm: "Running checks" },
              ],
            },
          },
          { type: "tool_call", name: "Read", arguments: { file_path: files.calcPath } },
          { type: "tool_call", name: "Read", arguments: { file_path: files.legacyPath } },
          { type: "tool_call", name: "Grep", arguments: { pattern: "BUG_", path: join(files.calcPath, "..") } },
        ],
      },
      ...rejectHelperRule,
      {
        id: "s1-claude-step3-allow-files",
        match: { format: "anthropic-messages", textContains: promptMarker, tool: "Bash", hasToolResult: true },
        times: 1,
        reply: [
          {
            type: "tool_call",
            name: "TodoWrite",
            arguments: {
              todos: [
                { content: "Inspect calc.ts and grep BUG markers", status: "completed", activeForm: "Inspecting calc.ts" },
                { content: "Create helper.ts and fix calc.ts", status: "in_progress", activeForm: "Fixing files" },
                { content: "Run verification script", status: "pending", activeForm: "Running checks" },
              ],
            },
          },
          { type: "tool_call", name: "Write", arguments: { file_path: files.helperPath, content: NEW_HELPER_TEXT } },
          { type: "tool_call", name: "Write", arguments: { file_path: files.legacyPath, content: NEW_LEGACY_TEXT } },
          {
            type: "tool_call",
            name: "Edit",
            arguments: {
              file_path: files.calcPath,
              old_string: oldCalcSpan,
              new_string: newCalcSpan,
            },
          },
        ],
      },
      {
        id: "s1-claude-step4-bash",
        match: { format: "anthropic-messages", textContains: promptMarker, tool: "Bash", hasToolResult: true },
        times: 1,
        reply: [
          {
            type: "tool_call",
            name: "Bash",
            arguments: {
              command: "node -e 'console.log(\"CHECK_OK_957\")' && printf '```ts\\nconst nested = 1;\\n```\\n'",
              description: "Verify nested markdown fence output",
            },
          },
        ],
      },
      ...retryBashRule,
      {
        id: "s1-claude-step4b-silent-bash",
        match: { format: "anthropic-messages", textContains: promptMarker, tool: "Bash", hasToolResult: true },
        times: 1,
        reply: [
          {
            type: "tool_call",
            name: "Bash",
            arguments: {
              command: "true",
              description: "Silent check must not leak description",
            },
          },
        ],
      },
      {
        id: "s1-claude-step5-plan-done",
        match: { format: "anthropic-messages", textContains: promptMarker, tool: "Bash", hasToolResult: true },
        times: 1,
        reply: [
          {
            type: "tool_call",
            name: "TodoWrite",
            arguments: {
              todos: [
                { content: "Inspect calc.ts and grep BUG markers", status: "completed", activeForm: "Inspecting calc.ts" },
                { content: "Create helper.ts and fix calc.ts", status: "completed", activeForm: "Fixing files" },
                { content: "Run verification script", status: "completed", activeForm: "Running checks" },
              ],
            },
          },
        ],
      },
      {
        id: "s1-claude-step6-final",
        match: { format: "anthropic-messages", textContains: promptMarker, tool: "Bash", hasToolResult: true },
        reply: [{ type: "text", text: ANSI_AND_TABLE_REPLY }],
      },
    ]);
  }

  function codexRefactorRules(promptMarker: string) {
    const calcMultiHunkPatch = [
      "*** Begin Patch",
      "*** Update File: src/calc.ts",
      "@@",
      " export function add(a: number, b: number): number {",
      "-  return a - b; // BUG_TOP",
      "+  return a + b; // FIXED_TOP",
      " }",
      "@@",
      " export function mul(a: number, b: number): number {",
      "-  return a + b; // BUG_BOTTOM",
      "+  return a * b; // FIXED_BOTTOM",
      " }",
      "*** End Patch",
    ].join("\n");

    const legacyUpdatePatch = [
      "*** Begin Patch",
      "*** Update File: src/legacy.ts",
      "@@",
      " // Legacy module",
      "-export const VERSION = 1;",
      "+export const VERSION = 2;",
      " export function legacyName(): string {",
      '-  return "legacy-v1";',
      '+  return "legacy-v2";',
      " }",
      " export const KEEP_LINE = true;",
      "+export const MIGRATED = true;",
      "*** End Patch",
    ].join("\n");

    const addHelperPatch = [
      "*** Begin Patch",
      "*** Add File: src/helper.ts",
      ...NEW_HELPER_TEXT.trimEnd()
        .split("\n")
        .map((l) => `+${l}`),
      "*** End Patch",
    ].join("\n");

    return [
      {
        id: "s1-codex-turn1-reject-read-plan",
        match: { format: "openai-responses" as const, textContains: `${promptMarker}_TURN1`, hasToolResult: false },
        times: 1,
        reply: [
          { type: "reasoning" as const, text: "Codex reasoning: inspect calc.ts and track plan." },
          {
            type: "tool_call" as const,
            name: "update_plan",
            arguments: {
              plan: [
                { step: "Inspect calc.ts and grep BUG markers", status: "in_progress" },
                { step: "Patch helper.ts, legacy.ts, calc.ts", status: "pending" },
                { step: "Run verification command", status: "pending" },
              ],
            },
          },
          { type: "tool_call" as const, name: "exec_command", arguments: { cmd: "cat src/calc.ts" } },
          { type: "tool_call" as const, name: "exec_command", arguments: { cmd: "grep -n BUG_ src/calc.ts" } },
        ],
      },
      {
        id: "s1-codex-turn1-reject-add",
        match: { format: "openai-responses" as const, textContains: `${promptMarker}_TURN1`, hasToolResult: true },
        times: 1,
        reply: [
          {
            type: "tool_call" as const,
            name: "exec_command",
            arguments: { cmd: `apply_patch <<'EOF'\n${addHelperPatch}\nEOF` },
          },
        ],
      },
      {
        id: "s1-codex-turn2-allow-patches",
        match: { format: "openai-responses" as const, textContains: `${promptMarker}_TURN2` },
        times: 1,
        reply: [
          {
            type: "tool_call" as const,
            name: "update_plan",
            arguments: {
              plan: [
                { step: "Inspect calc.ts and grep BUG markers", status: "completed" },
                { step: "Patch helper.ts, legacy.ts, calc.ts", status: "in_progress" },
                { step: "Run verification command", status: "pending" },
              ],
            },
          },
          {
            type: "tool_call" as const,
            name: "exec_command",
            arguments: { cmd: `apply_patch <<'EOF'\n${addHelperPatch}\nEOF` },
          },
          {
            type: "tool_call" as const,
            name: "exec_command",
            arguments: { cmd: `apply_patch <<'EOF'\n${legacyUpdatePatch}\nEOF` },
          },
          {
            type: "tool_call" as const,
            name: "exec_command",
            arguments: { cmd: `apply_patch <<'EOF'\n${calcMultiHunkPatch}\nEOF` },
          },
        ],
      },
      {
        id: "s1-codex-turn2-cmd",
        match: { format: "openai-responses" as const, textContains: `${promptMarker}_TURN2`, hasToolResult: true },
        times: 1,
        reply: [
          {
            type: "tool_call" as const,
            name: "exec_command",
            arguments: { cmd: "echo \"CHECK_OK_957\" && printf '```ts\\nconst nested = 1;\\n```\\n'" },
          },
        ],
      },
      {
        id: "s1-codex-turn2-plan-done",
        match: { format: "openai-responses" as const, textContains: `${promptMarker}_TURN2`, hasToolResult: true },
        times: 1,
        reply: [
          {
            type: "tool_call" as const,
            name: "update_plan",
            arguments: {
              plan: [
                { step: "Inspect calc.ts and grep BUG markers", status: "completed" },
                { step: "Patch helper.ts, legacy.ts, calc.ts", status: "completed" },
                { step: "Run verification command", status: "completed" },
              ],
            },
          },
        ],
      },
      {
        id: "s1-codex-turn2-final",
        match: { format: "openai-responses" as const, textContains: `${promptMarker}_TURN2`, hasToolResult: true },
        reply: [{ type: "text" as const, text: ANSI_AND_TABLE_REPLY }],
      },
    ];
  }

  it("Claude 栈 [协议层]: 流式/推理/Plan/Read+Grep/权限Reject+Allow/新建+覆盖+多hunk Diff/命令围栏全闭环", async () => {
    emu = await EmulateController.start();
    sandbox = createSandbox({ emulateUrl: emu.url, defaultAgent: "claude", agents: ["claude"] });
    const files = seedScenario1Workspace(sandbox.workspaceDir);
    await emu.setRules(claudeRefactorRules(files, "S1_CLAUDE_PROTO"));

    const client = AppServerClient.start(sandbox, { agent: "claude" });
    let rejectedOnce = false;
    const approvalLog: Array<{ method: string; command?: string; reason?: string; decisions: unknown }> = [];

    const handleApproval = (req: { method: string; params: Record<string, unknown> }) => {
      const decisions = req.params.availableDecisions ?? [];
      approvalLog.push({
        method: req.method,
        command: req.params.command as string | undefined,
        reason: req.params.reason as string | undefined,
        decisions,
      });
      if (!rejectedOnce && String(req.params.command ?? req.params.reason ?? "").includes("helper.ts")) {
        rejectedOnce = true;
        return { decision: "decline" };
      }
      return { decision: "accept" };
    };
    client.onServerRequest("item/commandExecution/requestApproval", handleApproval);
    client.onServerRequest("item/fileChange/requestApproval", handleApproval);

    await client.initialize();
    const started = await client.request<{
      thread: { id: string };
      approvalPolicy: string;
    }>("thread/start", { cwd: sandbox.workspaceDir });
    expect(started.approvalPolicy).toBe("on-request");
    const threadId = started.thread.id;

    const mark = client.mark();
    await client.request("turn/start", {
      threadId,
      input: [{ type: "text", text: "S1_CLAUDE_PROTO" }],
    });

    const completed = await client.waitForNotification("turn/completed", (p) => p.threadId === threadId, 60_000, mark);
    const turn = completed.params.turn as { status: string; items: Array<Record<string, unknown>> };
    expect(turn.status).toBe("completed");

    const notes = client.notifications.slice(mark);
    expect(notes.some((n) => n.method === "item/reasoning/summaryTextDelta")).toBe(true);
    expect(notes.some((n) => n.method === "item/agentMessage/delta")).toBe(true);
    const planUpdates = notes.filter((n) => n.method === "turn/plan/updated");
    expect(planUpdates.length).toBeGreaterThanOrEqual(2);
    const lastPlan = planUpdates[planUpdates.length - 1].params.plan as Array<{ step: string; status: string }>;
    expect(lastPlan.every((p) => p.status === "completed")).toBe(true);

    // Reject once -> failed item, then Allow -> completed item
    expect(rejectedOnce).toBe(true);
    expect(approvalLog.length).toBeGreaterThanOrEqual(4);

    const fileItems = turn.items.filter((i) => i.type === "fileChange");
    const failedHelper = fileItems.find(
      (i) => i.status === "failed" && JSON.stringify(i.changes).includes("helper.ts"),
    );
    expect(failedHelper).toBeDefined();

    const completedHelper = fileItems.find(
      (i) => i.status === "completed" && JSON.stringify(i.changes).includes("helper.ts"),
    );
    expect(completedHelper).toBeDefined();
    expect((completedHelper!.changes as Array<{ kind: { type: string }; diff: string }>)[0].kind.type).toBe("add");

    const completedLegacy = fileItems.find(
      (i) => i.status === "completed" && JSON.stringify(i.changes).includes("legacy.ts"),
    );
    expect(completedLegacy).toBeDefined();
    const legacyChange = (completedLegacy!.changes as Array<{ kind: { type: string }; diff: string }>)[0];
    expect(legacyChange.kind.type).toBe("update");
    expect(legacyChange.diff).toContain("-export const VERSION = 1;");
    expect(legacyChange.diff).toContain("+export const VERSION = 2;");

    const completedCalc = fileItems.find(
      (i) => i.status === "completed" && JSON.stringify(i.changes).includes("calc.ts"),
    );
    expect(completedCalc).toBeDefined();
    const calcChange = (completedCalc!.changes as Array<{ kind: { type: string }; diff: string }>)[0];
    expect(calcChange.kind.type).toBe("update");
    const hunkHeaders = calcChange.diff.match(/^@@ -(\d+),\d+ \+(\d+),\d+ @@/gm) ?? [];
    expect(hunkHeaders.length).toBeGreaterThanOrEqual(2);
    const secondOldStart = Number((calcChange.diff.match(/@@ -(\d+),\d+ \+\d+,\d+ @@/g)?.[1] ?? "").match(/-(\d+)/)?.[1] ?? 0);
    expect(secondOldStart).toBeGreaterThanOrEqual(18);
    expect(calcChange.diff).toContain("-  return a - b; // BUG_TOP");
    expect(calcChange.diff).toContain("+  return a + b; // FIXED_TOP");
    expect(calcChange.diff).toContain("-  return a + b; // BUG_BOTTOM");
    expect(calcChange.diff).toContain("+  return a * b; // FIXED_BOTTOM");

    // Verify command execution title, fence stripping & no Bash description leak
    const cmdItems = turn.items.filter((i) => i.type === "commandExecution");
    const cmdDeltas = notes.filter((n) => n.method === "item/commandExecution/outputDelta");
    expect(cmdDeltas.some((d) => String(d.params.delta).includes("Verify nested markdown fence output"))).toBe(false);
    expect(cmdDeltas.some((d) => String(d.params.delta).includes("Silent check must not leak description"))).toBe(false);

    const bashItem = cmdItems.find((i) => String(i.command).includes("CHECK_OK_957"));
    expect(bashItem).toBeDefined();
    expect(String(bashItem!.command)).not.toContain("Ran Terminal");
    expect(String(bashItem!.command)).not.toContain("'&&'");
    expect(String(bashItem!.aggregatedOutput)).toContain("CHECK_OK_957");
    expect(String(bashItem!.aggregatedOutput)).not.toContain("Verify nested markdown fence output");
    expect(String(bashItem!.aggregatedOutput)).toContain("```ts\nconst nested = 1;\n```");
    expect(String(bashItem!.aggregatedOutput)).not.toContain("```console");

    const silentBashItem = cmdItems.find((i) => String(i.command) === "true");
    expect(silentBashItem).toBeDefined();
    expect(silentBashItem!.aggregatedOutput ?? "").toBe("");

    // Verify Read / Grep items
    expect(
      cmdItems.some((i) => JSON.stringify(i.commandActions ?? []).includes("calc.ts")),
    ).toBe(true);

    // Verify disk contents
    expect(readFileSync(files.helperPath, "utf8")).toBe(NEW_HELPER_TEXT);
    expect(readFileSync(files.legacyPath, "utf8")).toBe(NEW_LEGACY_TEXT);
    expect(readFileSync(files.calcPath, "utf8")).toContain("FIXED_BOTTOM");

    // Verify ACP audit & emulate calls
    const acpAudit = sandbox.readAcpAudit("claude");
    expect(acpAudit.some((e) => e.msg.method === "session/request_permission")).toBe(true);
    expect(acpAudit.some((e) => e.msg.method === "session/update")).toBe(true);

    const calls = await emu.getCalls();
    expect(calls.some((c) => c.format === "anthropic-messages" && c.status === 200)).toBe(true);

    recordEvidence({
      scenario: "S1",
      stack: "claude (anthropic-messages)",
      layer: "protocol",
      title: "Bug 排查与多文件重构协议层全闭环",
      status: "passed",
      assertions: [
        "approvalPolicy=on-request 且首次 Reject helper.ts 后状态为 failed，允许后成功 Add",
        "legacy.ts 覆盖写入预读磁盘生成真实 update unified diff",
        `calc.ts 多 hunk Edit 产生 ${hunkHeaders.length} 个 @@ hunk 且含真实行号`,
        "Bash 命令保留真实标题与 && 操作符，外层 ```console 围栏已剥离、内层 ```ts 围栏保留",
      ],
      emulateSummary: summarizeEmulateCalls(calls),
      acpSummary: summarizeAcpAudit(acpAudit),
    });

    await client.close();
  });

  it("Claude 栈 [真实 TUI 层]: 默认头/原生权限弹窗Reject+Allow/+N-M着色/ANSI解码/Markdown表格对齐", async () => {
    emu = await EmulateController.start();
    sandbox = createSandbox({ emulateUrl: emu.url, defaultAgent: "claude", agents: ["claude"] });
    const files = seedScenario1Workspace(sandbox.workspaceDir);
    await emu.setRules(claudeRefactorRules(files, "S1_CLAUDE_TUI", "bash_cmd"));

    const tui = TuiSession.start(sandbox, { args: ["-a", "claude"] });
    try {
      const idleScreen = await tui.waitForText("Ask the agent anything", 30_000);
      assertDefaultHeader(idleScreen, tui);
      assertComposerUnlocked(tui);

      await tui.submitPrompt("S1_CLAUDE_TUI");

      let verifiedFileModal = false;
      let rejectedBashOnce = false;
      let verifiedHelperDiff = false;
      let verifiedCalcDiff = false;
      const deadline = Date.now() + 60_000;
      while (Date.now() < deadline) {
        await tui.flush();
        const txt = tui.getScreenText();
        if (!verifiedHelperDiff && txt.includes("Added src/helper.ts (+3 -0)")) {
          assertDiffCountsStyled(tui, "+3", "-0");
          verifiedHelperDiff = true;
        }
        if (!verifiedCalcDiff && txt.includes("Edited src/calc.ts (+2 -2)")) {
          assertDiffCountsStyled(tui, "+2", "-2");
          await tui.captureFrame("s1-claude-diffs", "S1", "claude", "S1 Claude 文件 Diff +N -M 着色");
          verifiedCalcDiff = true;
        }
        if (txt.includes("ANSI_BOLD_GREEN") && txt.includes("ADDED")) {
          break;
        }
        if (txt.includes("Press enter to confirm or esc to cancel")) {
          if (!verifiedFileModal && txt.includes("helper.ts")) {
            verifiedFileModal = true;
            await tui.captureFrame("s1-claude-approval-modal", "S1", "claude", "S1 Claude 文件权限审批弹窗");
            await dismissConfirmModal(tui, "y", txt);
          } else if (!rejectedBashOnce && txt.includes("CHECK_OK_957")) {
            rejectedBashOnce = true;
            await tui.captureFrame("s1-claude-bash-native-modal", "S1", "claude", "S1 Claude 原生命令选项弹窗");
            await dismissConfirmModal(tui, "d", txt);
          } else {
            await dismissConfirmModal(tui, "y", txt);
          }
        }
        await new Promise((r) => setTimeout(r, 80));
      }

      const finalScreen = await tui.waitForStableScreen(300, 10_000);
      const fullHistory = tui.getHistoryText();

      expect(verifiedFileModal).toBe(true);
      expect(rejectedBashOnce).toBe(true);
      expect(verifiedHelperDiff).toBe(true);
      expect(verifiedCalcDiff).toBe(true);

      // Verify no raw ANSI escapes leaked
      expect(finalScreen).not.toContain("\x1b[");
      // Verify Bash real command & stripped outer fence & preserved inner ```ts fence (and silent true)
      expect(fullHistory).not.toContain("Ran Terminal");
      expect(fullHistory).not.toContain("Verify nested markdown fence output");
      expect(fullHistory).not.toContain("Silent check must not leak description");
      expect(fullHistory).toContain("CHECK_OK_957");
      expect(fullHistory).toContain("```ts");
      expect(fullHistory).not.toContain("```console");
      expect(fullHistory).toMatch(/You did not approve|declined|failed/i);

      // Verify ANSI SGR decoding in agent reply
      const boldGreen = tui.findTextCells("ANSI_BOLD_GREEN");
      expect(boldGreen.length).toBeGreaterThan(0);
      expect(boldGreen[0].cells.every((c) => c.bold && isGreenCell(c))).toBe(true);

      const tag256 = tui.findTextCells("ANSI_256_TAG");
      expect(tag256.length).toBeGreaterThan(0);
      expect(tag256[0].cells.some((c) => c.fgMode !== "default" && c.bgMode !== "default")).toBe(true);
      const fgRgb = colorValueToRgb(tag256[0].cells[0].fgMode, tag256[0].cells[0].fgColor);
      expect(fgRgb).not.toBeNull();

      // Verify Markdown table box-drawing separators & aligned cells
      expect(finalScreen).toContain("━");
      expect(finalScreen).toContain("─");
      const passCell = tui.findTextCells("PASS");
      expect(passCell.length).toBeGreaterThan(0);
      expect(passCell[0].cells.every((c) => isGreenCell(c))).toBe(true);
      const fixedCell = tui.findTextCells("FIXED");
      expect(fixedCell.length).toBeGreaterThan(0);
      expect(fixedCell[0].cells.every((c) => isRedCell(c))).toBe(true);

      await tui.captureFrame("s1-claude-final-diffs-table", "S1", "claude", "S1 Claude ANSI 解码 + Markdown 表格");

      recordEvidence({
        scenario: "S1",
        stack: "claude (anthropic-messages)",
        layer: "tui",
        title: "真实 TUI 权限弹窗、Diff红绿着色、命令围栏与 Markdown/ANSI 渲染",
        status: "passed",
        assertions: [
          "默认头无 YOLO 标签；FileChange 弹窗与原生 Bash 命令选项弹窗均正常触发，Bash Reject('d') 后重试 Allow('y') 落地",
          "TUI 实时渲染 +3 -0 与 +2 -2 绿红 Diff 计数且 silent true 不泄漏 description",
          "ANSI_BOLD_GREEN 实锤 bold+green，ANSI_256_TAG 实锤 256 色前景+背景解码",
          "Markdown 表格使用 ━/─ 框线正确对齐，表格单元格内 PASS(绿)/FIXED(红) ANSI 着色生效",
        ],
        frameIds: ["s1-claude-approval-modal", "s1-claude-bash-native-modal", "s1-claude-diffs", "s1-claude-final-diffs-table"],
      });

      await tui.pressCtrlD();
      await tui.waitForExit(10_000);
    } finally {
      await tui.dispose();
    }
  });

  it("Codex 栈 [协议层]: reasoning/update_plan/Read/Reject+Allow/Add+Update+多hunk Diff/命令围栏全闭环", async () => {
    emu = await EmulateController.start();
    sandbox = createSandbox({ emulateUrl: emu.url, defaultAgent: "codex", agents: ["codex"] });
    const files = seedScenario1Workspace(sandbox.workspaceDir);
    await emu.setRules(codexRefactorRules("S1_CODEX_PROTO"));

    const client = AppServerClient.start(sandbox, { agent: "codex" });
    let rejectedAdd = false;
    const handleApproval = (req: { method: string; params: Record<string, unknown> }) => {
      const cmdStr = String(req.params.command ?? req.params.reason ?? "");
      if (!rejectedAdd && cmdStr.includes("helper.ts")) {
        rejectedAdd = true;
        return { decision: "decline" };
      }
      return { decision: "accept" };
    };
    client.onServerRequest("item/commandExecution/requestApproval", handleApproval);
    client.onServerRequest("item/fileChange/requestApproval", handleApproval);

    await client.initialize();
    const started = await client.request<{ thread: { id: string }; approvalPolicy: string }>("thread/start", {
      cwd: sandbox.workspaceDir,
    });
    expect(started.approvalPolicy).toBe("on-request");
    const threadId = started.thread.id;

    const mark1 = client.mark();
    await client.request("turn/start", { threadId, input: [{ type: "text", text: "S1_CODEX_PROTO_TURN1" }] });
    const completed1 = await client.waitForNotification("turn/completed", (p) => p.threadId === threadId, 60_000, mark1);
    const turn1 = completed1.params.turn as { status: string; items: Array<Record<string, unknown>> };
    expect(turn1.status).toBe("interrupted");
    expect(rejectedAdd).toBe(true);
    expect(existsSync(files.helperPath)).toBe(false);
    const declinedHelper = turn1.items.find(
      (i) => i.type === "fileChange" && (i.status === "declined" || i.status === "failed"),
    );
    expect(declinedHelper).toBeDefined();

    const mark2 = client.mark();
    await client.request("turn/start", { threadId, input: [{ type: "text", text: "S1_CODEX_PROTO_TURN2" }] });
    const completed2 = await client.waitForNotification("turn/completed", (p) => p.threadId === threadId, 60_000, mark2);
    const turn2 = completed2.params.turn as { status: string; items: Array<Record<string, unknown>> };
    expect(turn2.status).toBe("completed");

    const notes = client.notifications.slice(mark1);
    expect(notes.some((n) => n.method === "item/reasoning/summaryTextDelta")).toBe(true);
    expect(notes.some((n) => n.method === "item/agentMessage/delta")).toBe(true);
    const planUpdates = notes.filter((n) => n.method === "turn/plan/updated");
    expect(planUpdates.length).toBeGreaterThanOrEqual(2);

    const fileItems = turn2.items.filter((i) => i.type === "fileChange");

    const calcItem = fileItems.find((i) => i.status === "completed" && JSON.stringify(i.changes).includes("calc.ts"));
    expect(calcItem).toBeDefined();
    const calcDiff = (calcItem!.changes as Array<{ diff: string }>)[0].diff;
    const calcHunks = calcDiff.match(/^@@ -(\d+),\d+ \+(\d+),\d+ @@/gm) ?? [];
    expect(calcHunks.length).toBeGreaterThanOrEqual(2);
    const codexSecondHunk = Number((calcHunks[1] ?? "").match(/-(\d+)/)?.[1] ?? 0);
    expect(codexSecondHunk).toBeGreaterThanOrEqual(18);

    const legacyItem = fileItems.find((i) => i.status === "completed" && JSON.stringify(i.changes).includes("legacy.ts"));
    expect(legacyItem).toBeDefined();
    expect((legacyItem!.changes as Array<{ kind: { type: string } }>)[0].kind.type).toBe("update");

    const cmdItems = turn2.items.filter((i) => i.type === "commandExecution");
    const checkCmd = cmdItems.find((i) => String(i.aggregatedOutput ?? "").includes("CHECK_OK_957"));
    expect(checkCmd).toBeDefined();
    expect(String(checkCmd!.command)).not.toContain("Ran Terminal");
    expect(String(checkCmd!.aggregatedOutput)).toContain("```ts");

    expect(readFileSync(files.helperPath, "utf8")).toBe(NEW_HELPER_TEXT);
    expect(readFileSync(files.legacyPath, "utf8")).toBe(NEW_LEGACY_TEXT);
    expect(readFileSync(files.calcPath, "utf8")).toContain("FIXED_BOTTOM");

    const calls = await emu.getCalls();
    const acpAudit = sandbox.readAcpAudit("codex");
    expect(calls.some((c) => c.format === "openai-responses" && c.status === 200)).toBe(true);
    expect(calls.length).toBeGreaterThanOrEqual(4);
    expect(calls.some((c) => c.messages.some((m) => m.parts.some((p) => p.type === "tool_result")))).toBe(true);
    expect(calls[calls.length - 1].messages.length).toBeGreaterThan(calls[0].messages.length);

    recordEvidence({
      scenario: "S1",
      stack: "codex (openai-responses)",
      layer: "protocol",
      title: "Codex 多 hunk patch、update_plan、权限 Reject/Allow 与 Responses 工具循环",
      status: "passed",
      assertions: [
        "Responses API 多轮 function_call + function_call_output 累积闭环（store: false 上下文持续增长）",
        "原生 Yes / No, provide feedback 选项 Reject 后状态失败、Allow 后多 hunk 精确落盘",
        `calc.ts 产生 ${calcHunks.length} 个 @@ hunk 且含真实行号 (${calcHunks.join(", ")})`,
      ],
      emulateSummary: summarizeEmulateCalls(calls),
      acpSummary: summarizeAcpAudit(acpAudit),
    });

    await client.close();
  });

  it("Codex 栈 [真实 TUI 层]: 原生批准弹窗/多hunk Diff 着色/ANSI 解码/Markdown 表格渲染", async () => {
    emu = await EmulateController.start();
    sandbox = createSandbox({ emulateUrl: emu.url, defaultAgent: "codex", agents: ["codex"] });
    seedScenario1Workspace(sandbox.workspaceDir);
    await emu.setRules(codexRefactorRules("S1_CODEX_TUI"));

    const tui = TuiSession.start(sandbox, { args: ["-a", "codex"] });
    try {
      const idleScreen = await tui.waitForText("Ask the agent anything", 30_000);
      assertDefaultHeader(idleScreen, tui);
      await tui.submitPrompt("S1_CODEX_TUI_TURN1");

      let rejected = false;
      const turn1Deadline = Date.now() + 45_000;
      while (Date.now() < turn1Deadline) {
        await tui.flush();
        const txt = tui.getScreenText();
        if (rejected && txt.includes("Conversation interrupted")) {
          break;
        }
        if (txt.includes("Press enter to confirm or esc to cancel")) {
          if (!rejected && txt.includes("helper.ts")) {
            rejected = true;
            await tui.captureFrame("s1-codex-approval-modal", "S1", "codex", "S1 Codex 原生权限审批弹窗");
            tui.writeRaw("d");
          } else {
            tui.writeRaw("y");
          }
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      expect(rejected).toBe(true);
      await tui.waitForText("You did not approve", 10_000);

      await tui.submitPrompt("S1_CODEX_TUI_TURN2");
      let verifiedHelperDiff = false;
      let verifiedCalcDiff = false;
      const turn2Deadline = Date.now() + 50_000;
      while (Date.now() < turn2Deadline) {
        await tui.flush();
        const txt = tui.getScreenText();
        if (!verifiedHelperDiff && txt.includes("Added src/helper.ts (+3 -0)")) {
          assertDiffCountsStyled(tui, "+3", "-0");
          verifiedHelperDiff = true;
        }
        if (!verifiedCalcDiff && txt.includes("Edited src/calc.ts (+2 -2)")) {
          assertDiffCountsStyled(tui, "+2", "-2");
          await tui.captureFrame("s1-codex-diffs", "S1", "codex", "S1 Codex 多 hunk Diff +N -M 着色");
          verifiedCalcDiff = true;
        }
        if (txt.includes("ANSI_BOLD_GREEN") && txt.includes("ADDED")) {
          break;
        }
        if (txt.includes("Press enter to confirm or esc to cancel")) {
          await dismissConfirmModal(tui, "y", txt);
        }
        await new Promise((r) => setTimeout(r, 80));
      }

      const finalScreen = await tui.waitForText("ANSI_BOLD_GREEN", 10_000);
      const fullHistory = tui.getHistoryText();
      expect(verifiedHelperDiff).toBe(true);
      expect(verifiedCalcDiff).toBe(true);
      expect(finalScreen).not.toContain("\x1b[");
      expect(finalScreen).toContain("━");
      expect(finalScreen).toContain("─");
      expect(fullHistory).toContain("CHECK_OK_957");
      expect(fullHistory).toContain("```ts");
      expect(fullHistory).not.toContain("```console");

      const boldGreen = tui.findTextCells("ANSI_BOLD_GREEN");
      expect(boldGreen.length).toBeGreaterThan(0);
      expect(boldGreen[0].cells.every((c) => c.bold && isGreenCell(c))).toBe(true);

      await tui.captureFrame("s1-codex-final-diffs-table", "S1", "codex", "S1 Codex Diff + ANSI + Markdown 表格");

      recordEvidence({
        scenario: "S1",
        stack: "codex (openai-responses)",
        layer: "tui",
        title: "Codex 真实 TUI 弹窗、+N -M Diff 红绿着色与 ANSI/Markdown 渲染",
        status: "passed",
        assertions: [
          "默认头无 YOLO 标签，原生 Yes/No, provide feedback 弹窗正确 Reject('d') 与 Allow('y')",
          "TUI 正确渲染 +N -M 红绿着色与 ANSI/Markdown 表格框线",
        ],
        frameIds: ["s1-codex-approval-modal", "s1-codex-diffs", "s1-codex-final-diffs-table"],
      });

      await tui.pressCtrlD();
      await tui.waitForExit(10_000);
    } finally {
      await tui.dispose();
    }
  });
});
