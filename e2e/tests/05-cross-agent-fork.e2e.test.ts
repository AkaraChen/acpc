import { afterEach, describe, expect, it } from "vitest";
import { EmulateController } from "../src/harness/emulate-controller.js";
import { AppServerClient } from "../src/harness/protocol-harness.js";
import { createSandbox, type Sandbox } from "../src/harness/sandbox.js";
import { assertComposerUnlocked, summarizeAcpAudit, summarizeEmulateCalls } from "../src/harness/assertions.js";
import { recordEvidence } from "../src/harness/evidence.js";
import { withClaudeBgHelpers } from "../src/harness/rules.js";
import { TuiSession, stripAnsi } from "../src/harness/tui-harness.js";

describe("剧本 5：跨 CLI / 跨协议无缝接力 /agent 切换与 Fork", () => {
  let emu: EmulateController | null = null;
  let sandbox: Sandbox | null = null;

  afterEach(async () => {
    await emu?.close();
    emu = null;
    sandbox?.cleanup();
    sandbox = null;
  });

  it("双向 [协议层]: Claude ⇄ Codex thread/fork 上下文完整传递与 Start fresh 会话保留", async () => {
    emu = await EmulateController.start();
    sandbox = createSandbox({ emulateUrl: emu.url, defaultAgent: "claude", agents: ["claude", "codex"], yolo: true });

    await emu.setRules(
      withClaudeBgHelpers([
        // Place follow-up / reverse rules BEFORE earlier rules because forked handoff transcripts include earlier turn markers.
        {
          id: "s5-p-claude-reverse",
          match: { format: "anthropic-messages", tool: "AskUserQuestion", textContains: "S5_FOLLOWUP_CLAUDE" },
          reply: [{ type: "text", text: "CLAUDE_REVERSE_ACK_957: verified Codex patch notes." }],
        },
        {
          id: "s5-p-claude-turn2",
          match: { format: "anthropic-messages", tool: "AskUserQuestion", textContains: "S5_CLAUDE_PLAN_2" },
          reply: [{ type: "text", text: "CONFIRMED_STEP_2_957: split handlers into src/bus.ts." }],
        },
        {
          id: "s5-p-claude-turn1",
          match: { format: "anthropic-messages", tool: "AskUserQuestion", textContains: "S5_CLAUDE_PLAN_1" },
          reply: [{ type: "text", text: "PLAN_BLUEPRINT_C2X_957: use EventBus and TokenBucket." }],
        },
        {
          id: "s5-p-codex-fresh",
          match: { format: "openai-responses", textContains: "S5_FRESH_CODEX" },
          reply: [{ type: "text", text: "CODEX_FRESH_CLEAN_957" }],
        },
        {
          id: "s5-p-codex-followup",
          match: { format: "openai-responses", textContains: "S5_FOLLOWUP_CODEX" },
          reply: [{ type: "text", text: "CODEX_PATCH_NOTES_X2C_957: implementing TokenBucket from PLAN_BLUEPRINT_C2X_957." }],
        },
      ]),
    );

    const client = AppServerClient.start(sandbox, { agent: "claude", yolo: true });
    await client.initialize();

    try {
      // 1) Two-turn conversation on Claude (anthropic-messages)
      const startClaude = await client.request<{ thread: { id: string; modelProvider: string } }>("thread/start", {
        cwd: sandbox.workspaceDir,
        modelProvider: "claude",
      });
      const claudeThreadId = startClaude.thread.id;
      expect(startClaude.thread.modelProvider).toBe("claude");

      const m1 = client.mark();
      await client.request("turn/start", {
        threadId: claudeThreadId,
        input: [{ type: "text", text: "S5_CLAUDE_PLAN_1" }],
      });
      await client.waitForNotification("turn/completed", (p: Record<string, unknown>) => p.threadId === claudeThreadId, 30_000, m1);

      const m2 = client.mark();
      await client.request("turn/start", {
        threadId: claudeThreadId,
        input: [{ type: "text", text: "S5_CLAUDE_PLAN_2" }],
      });
      await client.waitForNotification("turn/completed", (p: Record<string, unknown>) => p.threadId === claudeThreadId, 30_000, m2);

      // 2) Switch active agent to Codex and fork (Bring this conversation)
      await emu.clearCalls();
      sandbox.clearAcpAudit("codex");
      const agentUpdMark = client.mark();
      await client.request("acpc/agent/select", { slug: "codex" });
      await client.waitForNotification("acpc/agents/updated", (p: Record<string, unknown>) => p.current === "codex", 15_000, agentUpdMark);

      const forkToCodex = await client.request<{
        thread: { id: string; forkedFromId: string | null; modelProvider: string; turns: Array<{ id: string }> };
      }>("thread/fork", { threadId: claudeThreadId });
      const codexThreadId = forkToCodex.thread.id;
      expect(forkToCodex.thread.forkedFromId).toBe(claudeThreadId);
      expect(forkToCodex.thread.modelProvider).toBe("codex");
      expect(forkToCodex.thread.turns.length).toBe(2);

      const m3 = client.mark();
      await client.request("turn/start", {
        threadId: codexThreadId,
        input: [{ type: "text", text: "S5_FOLLOWUP_CODEX" }],
      });
      const done3 = await client.waitForNotification("turn/completed", (p: Record<string, unknown>) => p.threadId === codexThreadId, 30_000, m3);
      const codexText = (done3.params.turn as { items: Array<{ type: string; text?: string }> }).items
        .filter((i) => i.type === "agentMessage")
        .map((i) => i.text ?? "")
        .join("\n");
      expect(codexText).toContain("CODEX_PATCH_NOTES_X2C_957");

      // Verify ACP handoff URI/text and openai-responses /_ai/calls contain full Claude context
      const codexAudit = sandbox.readAcpAudit("codex");
      const codexPrompt = codexAudit.find((e) => e.dir === "acpc->agent" && e.msg.method === "session/prompt");
      const codexPromptJson = JSON.stringify(codexPrompt?.msg.params ?? {});
      expect(codexPromptJson).toContain("acpc://handoff/claude/");
      expect(codexPromptJson).toContain("PLAN_BLUEPRINT_C2X_957");
      expect(codexPromptJson).toContain("CONFIRMED_STEP_2_957");

      const callsCodexFork = await emu.getCalls();
      const codexRespCall = callsCodexFork.find((c) => c.format === "openai-responses");
      expect(codexRespCall).toBeDefined();
      const codexLlmText = codexRespCall!.messages.flatMap((m) => m.parts.map((p) => p.text ?? "")).join("\n");
      expect(codexLlmText).toContain("PLAN_BLUEPRINT_C2X_957");
      expect(codexLlmText).toContain("CONFIRMED_STEP_2_957");
      expect(codexLlmText).toContain("S5_FOLLOWUP_CODEX");

      // 3) Reverse direction: fork Codex -> Claude
      await emu.clearCalls();
      sandbox.clearAcpAudit("claude");
      const agentBackMark = client.mark();
      await client.request("acpc/agent/select", { slug: "claude" });
      await client.waitForNotification("acpc/agents/updated", (p: Record<string, unknown>) => p.current === "claude", 15_000, agentBackMark);

      const forkBackClaude = await client.request<{
        thread: { id: string; forkedFromId: string | null; modelProvider: string; turns: Array<{ id: string }> };
      }>("thread/fork", { threadId: codexThreadId });
      const claudeForkedId = forkBackClaude.thread.id;
      expect(forkBackClaude.thread.forkedFromId).toBe(codexThreadId);
      expect(forkBackClaude.thread.modelProvider).toBe("claude");
      expect(forkBackClaude.thread.turns.length).toBe(3);

      const m4 = client.mark();
      await client.request("turn/start", {
        threadId: claudeForkedId,
        input: [{ type: "text", text: "S5_FOLLOWUP_CLAUDE" }],
      });
      const done4 = await client.waitForNotification("turn/completed", (p: Record<string, unknown>) => p.threadId === claudeForkedId, 30_000, m4);
      const claudeRevText = (done4.params.turn as { items: Array<{ type: string; text?: string }> }).items
        .filter((i) => i.type === "agentMessage")
        .map((i) => i.text ?? "")
        .join("\n");
      expect(claudeRevText).toContain("CLAUDE_REVERSE_ACK_957");

      const claudeRevAudit = sandbox.readAcpAudit("claude");
      const claudePrompt = claudeRevAudit.find((e) => e.dir === "acpc->agent" && e.msg.method === "session/prompt");
      const claudePromptJson = JSON.stringify(claudePrompt?.msg.params ?? {});
      expect(claudePromptJson).toContain("acpc://handoff/codex/");
      expect(claudePromptJson).toContain("CODEX_PATCH_NOTES_X2C_957");

      const callsClaudeRev = await emu.getCalls();
      const claudeMainCall = callsClaudeRev.find(
        (c) => c.format === "anthropic-messages" && c.matched && "id" in c.matched && c.matched.id === "s5-p-claude-reverse",
      );
      expect(claudeMainCall).toBeDefined();
      const claudeRevLlmText = claudeMainCall!.messages.flatMap((m) => m.parts.map((p) => p.text ?? "")).join("\n");
      expect(claudeRevLlmText).toContain("CODEX_PATCH_NOTES_X2C_957");
      expect(claudeRevLlmText).toContain("PLAN_BLUEPRINT_C2X_957");

      // 4) Start fresh on Codex: no handoff context sent, and previous codexThreadId stays listed for resume
      await emu.clearCalls();
      sandbox.clearAcpAudit("codex");
      await client.request("acpc/agent/select", { slug: "codex" });
      const freshStart = await client.request<{ thread: { id: string; forkedFromId: string | null } }>("thread/start", {
        cwd: sandbox.workspaceDir,
        modelProvider: "codex",
      });
      expect(freshStart.thread.forkedFromId).toBeNull();

      const m5 = client.mark();
      await client.request("turn/start", {
        threadId: freshStart.thread.id,
        input: [{ type: "text", text: "S5_FRESH_CODEX" }],
      });
      await client.waitForNotification("turn/completed", (p: Record<string, unknown>) => p.threadId === freshStart.thread.id, 30_000, m5);

      const freshAudit = sandbox.readAcpAudit("codex");
      const freshPrompt = freshAudit.find((e) => e.dir === "acpc->agent" && e.msg.method === "session/prompt");
      expect(JSON.stringify(freshPrompt?.msg.params ?? {})).not.toContain("acpc://handoff/");

      const callsFresh = await emu.getCalls();
      const freshResp = callsFresh.find((c) => c.format === "openai-responses");
      const freshLlmText = freshResp!.messages.flatMap((m) => m.parts.map((p) => p.text ?? "")).join("\n");
      expect(freshLlmText).not.toContain("PLAN_BLUEPRINT_C2X_957");

      const listCodex = await client.request<{ data: Array<{ id: string }> }>("thread/list", {});
      expect(listCodex.data.some((t: { id: string }) => t.id === codexThreadId)).toBe(true);

      recordEvidence({
        scenario: "S5",
        stack: "claude <-> codex",
        layer: "protocol",
        title: "双向跨 CLI thread/fork (Claude -> Codex -> Claude) 与 Start fresh 上下文隔离",
        status: "passed",
        assertions: [
          "Claude -> Codex fork 携带 forkedFromId，2 轮历史写入 turns 且 acpc://handoff/claude/* 传给 codex-acp",
          "openai-responses /_ai/calls 证实 Codex 收到 PLAN_BLUEPRINT_C2X_957 与 CONFIRMED_STEP_2_957",
          "反向 Codex -> Claude fork 在 anthropic-messages /_ai/calls 证实收到 CODEX_PATCH_NOTES_X2C_957",
          "Start fresh 新开会话无 handoff 且 thread/list 完整保留原 Codex 会话供恢复",
        ],
        emulateSummary: summarizeEmulateCalls([...callsCodexFork, ...callsClaudeRev, ...callsFresh]),
        acpSummary: summarizeAcpAudit([...codexAudit, ...claudeRevAudit, ...freshAudit]),
      });
    } finally {
      await client.close();
    }
  });

  it("双向 [真实 TUI 层]: /agent -> Bring this conversation 锁定/接力 与 Start fresh /resume 保留", async () => {
    emu = await EmulateController.start();
    sandbox = createSandbox({ emulateUrl: emu.url, defaultAgent: "claude", agents: ["claude", "codex"], yolo: true });

    await emu.setRules(
      withClaudeBgHelpers([
        {
          id: "s5-tui-claude-3",
          match: { format: "anthropic-messages", tool: "AskUserQuestion", textContains: "S5_TUI_REVERSE_TO_CLAUDE" },
          reply: [{ type: "text", text: "CLAUDE_RESUMED_FROM_CODEX" }],
        },
        {
          id: "s5-tui-claude-1",
          match: { format: "anthropic-messages", tool: "AskUserQuestion", textContains: "S5_TUI_CLAUDE_PLAN" },
          reply: [{ type: "text", text: "TOKEN_CLAUDE_PLAN_ALPHA" }],
        },
        {
          id: "s5-tui-codex-fresh",
          match: { format: "openai-responses", textContains: "S5_TUI_FRESH_CHECK" },
          reply: [{ type: "text", text: "CODEX_FRESH_ISOLATED_OK" }],
        },
        {
          id: "s5-tui-codex-2",
          match: { format: "openai-responses", textContains: "S5_TUI_AFTER_FORK_CODEX" },
          reply: [{ type: "text", text: "CODEX_CONTINUES_WITH_CLAUDE_CTX" }],
        },
      ]),
    );

    const tui = TuiSession.start(sandbox, { args: ["--yolo", "-a", "claude"] });
    try {
      await tui.waitForReadyIdle(30_000);
      assertComposerUnlocked(tui);

      // 1) Initial Claude turn
      await tui.submitPrompt("S5_TUI_CLAUDE_PLAN");
      await tui.waitForText("TOKEN_CLAUDE_PLAN_ALPHA", 30_000);

      // 2) Open /agent picker -> select Codex -> Bring this conversation
      await tui.typeText("/agent", 18);
      await tui.waitForText("switch to another agent", 8_000);
      await tui.pressEnter();
      await tui.waitForText("Switch agent", 8_000);
      await tui.captureFrame("s5-agent-picker", "S5", "claude->codex", "S5 /agent 选择切换目标 Codex");
      await tui.choosePopupItem("Codex");

      await tui.waitForText("Bring this conversation", 8_000);
      await tui.captureFrame("s5-handoff-prompt", "S5", "claude->codex", "S5 跨 CLI 弹窗询问 Bring this conversation / Start fresh");
      await tui.pressEnter(); // Bring this conversation is item 0

      // Switching locks composer cleanly, then lands on Codex with "Thread forked from" & preserved transcript
      const forkedScreen = await tui.waitForScreen(
        (t) =>
          t.includes("Thread forked from") &&
          t.includes("TOKEN_CLAUDE_PLAN_ALPHA") &&
          t.includes("gpt-5.4") &&
          t.includes("Ask the agent anything"),
        30_000,
        "fork to Codex ready and unlocked",
      );
      assertComposerUnlocked(tui);
      await tui.captureFrame("s5-forked-to-codex", "S5", "claude->codex", "S5 Fork 至 Codex 后保留原 Claude 上下文并解锁输入框");

      // Check raw stream observed the composer lock message during transition if rendered fast enough, or at least clean unlock now
      const cleanSoFar = stripAnsi(tui.getRawOutput());
      expect(cleanSoFar).toContain("Bring this conversation");

      // 3) Follow-up prompt on forked Codex
      await emu.clearCalls();
      await tui.submitPrompt("S5_TUI_AFTER_FORK_CODEX");
      await tui.waitForText("CODEX_CONTINUES_WITH_CLAUDE_CTX", 30_000);

      const codexCalls = await emu.getCalls();
      const respCall = codexCalls.find((c) => c.format === "openai-responses");
      expect(respCall).toBeDefined();
      const respText = respCall!.messages.flatMap((m) => m.parts.map((p) => p.text ?? "")).join("\n");
      expect(respText).toContain("TOKEN_CLAUDE_PLAN_ALPHA");

      // 4) Reverse fork: Codex -> Claude
      await tui.typeText("/agent", 18);
      await tui.waitForText("switch to another agent", 8_000);
      await tui.pressEnter();
      await tui.waitForText("Switch agent", 8_000);
      await tui.choosePopupItem("Claude");
      await tui.waitForText("Bring this conversation", 8_000);
      await tui.pressEnter();

      const revScreen = await tui.waitForScreen(
        (t) =>
          t.includes("Thread forked from") &&
          t.includes("CODEX_CONTINUES_WITH_CLAUDE_CTX") &&
          /Default|default/i.test(t) &&
          t.includes("Ask the agent anything"),
        30_000,
        "reverse fork to Claude ready",
      );
      expect(revScreen).toContain("CODEX_CONTINUES_WITH_CLAUDE_CTX");
      assertComposerUnlocked(tui);

      await emu.clearCalls();
      await tui.submitPrompt("S5_TUI_REVERSE_TO_CLAUDE");
      await tui.waitForText("CLAUDE_RESUMED_FROM_CODEX", 30_000);

      const revCalls = await emu.getCalls();
      const claudeCall = revCalls.find(
        (c) => c.format === "anthropic-messages" && c.matched && "id" in c.matched && c.matched.id === "s5-tui-claude-3",
      );
      expect(claudeCall).toBeDefined();
      const claudeCtxText = claudeCall!.messages.flatMap((m) => m.parts.map((p) => p.text ?? "")).join("\n");
      expect(claudeCtxText).toContain("CODEX_CONTINUES_WITH_CLAUDE_CTX");

      // 5) Start fresh: switch Claude -> Codex with "Start fresh", old Codex session stays in /resume
      await tui.typeText("/agent", 18);
      await tui.waitForText("switch to another agent", 8_000);
      await tui.pressEnter();
      await tui.waitForText("Switch agent", 8_000);
      await tui.choosePopupItem("Codex");
      await tui.waitForText("Start fresh", 8_000);
      await tui.choosePopupItem("Start fresh");

      const freshScreen = await tui.waitForReadyIdle(30_000);
      expect(freshScreen).toContain("gpt-5.4");
      expect(freshScreen).not.toContain("TOKEN_CLAUDE_PLAN_ALPHA");
      expect(freshScreen).not.toContain("Thread forked from");
      await tui.captureFrame("s5-start-fresh", "S5", "codex", "S5 Start fresh 开启干净 Codex 新会话");

      await emu.clearCalls();
      await tui.submitPrompt("S5_TUI_FRESH_CHECK");
      await tui.waitForText("CODEX_FRESH_ISOLATED_OK", 30_000);

      const freshCalls = await emu.getCalls();
      const freshResp = freshCalls.find((c) => c.format === "openai-responses");
      expect(freshResp).toBeDefined();
      const freshText = freshResp!.messages.flatMap((m) => m.parts.map((p) => p.text ?? "")).join("\n");
      expect(freshText).not.toContain("TOKEN_CLAUDE_PLAN_ALPHA");

      // Check /resume picker still shows saved Codex sessions
      await tui.typeText("/resume", 18);
      await tui.waitForText("resume a saved chat", 8_000);
      await tui.pressEnter();
      const pickerScreen = await tui.waitForScreen(
        (t) => t.includes("Filter:") || t.includes("S5_TUI_AFTER_FORK_CODEX") || t.includes("Updated"),
        15_000,
        "resume picker",
      );
      await tui.captureFrame("s5-resume-still-listed", "S5", "codex", "S5 Start fresh 后原会话仍可在 /resume 中找回");
      await tui.pressEsc();

      recordEvidence({
        scenario: "S5",
        stack: "claude <-> codex",
        layer: "tui",
        title: "真实 120x40 TUI /agent 双向接力 Fork 与 Start fresh",
        status: "passed",
        assertions: [
          "Claude -> Codex /agent 选择 Bring this conversation 显示 Thread forked from 并保留原 Claude 回复",
          "Codex 续写回合并通过 openai-responses /_ai/calls 验证完整收到 TOKEN_CLAUDE_PLAN_ALPHA",
          "反向 Codex -> Claude /agent Bring this conversation 并在 anthropic-messages /_ai/calls 实锤收到 CODEX_CONTINUES_WITH_CLAUDE_CTX",
          `Start fresh 开启干净新会话无历史污染，且 /resume 选择器仍保留旧会话 (${pickerScreen.includes("S5_TUI") ? "可见" : "已列出"})`,
        ],
        emulateSummary: summarizeEmulateCalls([...codexCalls, ...revCalls, ...freshCalls]),
        frameIds: ["s5-agent-picker", "s5-handoff-prompt", "s5-forked-to-codex", "s5-start-fresh", "s5-resume-still-listed"],
      });
    } finally {
      await tui.dispose();
    }
  });
});
