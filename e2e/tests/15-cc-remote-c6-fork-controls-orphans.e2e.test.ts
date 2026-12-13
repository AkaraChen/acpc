import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertComposerUnlocked,
  summarizeAcpAudit,
  summarizeEmulateCalls,
} from "../src/harness/assertions.js";
import {
  assertZeroCcRemoteLeaks,
  assertZeroOrphanProcesses,
  type CcRemoteSandbox,
  createCcRemoteSandbox,
  trackTool,
} from "../src/harness/cc-remote-harness.js";
import { EmulateController } from "../src/harness/emulate-controller.js";
import { recordEvidence } from "../src/harness/evidence.js";
import { AppServerClient } from "../src/harness/protocol-harness.js";
import { withClaudeBgHelpers } from "../src/harness/rules.js";
import { ACPC_BIN } from "../src/harness/sandbox.js";
import { TuiSession } from "../src/harness/tui-harness.js";

describe("剧本 C6：跨 Agent /agent 会话分叉、控制面板与 /proc 零孤儿进程审计", () => {
  let emu: EmulateController | null = null;
  let sandbox: CcRemoteSandbox | null = null;

  afterEach(async () => {
    sandbox?.cleanup();
    sandbox = null;
    await emu?.close();
    emu = null;
  });

  it("CLI 集成 [acpc add + cc-remote doctor] & 协议层双向 /agent 分叉 (cc-remote ⇄ codex / 原生 claude)", async () => {
    emu = await EmulateController.start();
    // 1. Test `acpc add` + `cc-remote doctor`
    {
      const emptyCfgSandbox = createCcRemoteSandbox({
        emulateUrl: emu.url,
        agents: [],
        gitInit: false,
      });
      try {
        emptyCfgSandbox.writeAcpcConfig("# C6_ADD_HEADER\n");
        const addRes = spawnSync(
          ACPC_BIN,
          ["add", "--slug", "cc-remote", "--name", "Claude Remote", emptyCfgSandbox.ccRemoteBin, "--host", "e2e-remote"],
          { cwd: emptyCfgSandbox.workspaceDir, env: emptyCfgSandbox.env, encoding: "utf8", timeout: 15_000 },
        );
        expect(addRes.status).toBe(0);
        expect(addRes.stdout).toContain("Added agent `cc-remote`");
        const toml = readFileSync(emptyCfgSandbox.acpcConfigPath, "utf8");
        expect(toml).toContain("# C6_ADD_HEADER");
        expect(toml).toContain('slug = "cc-remote"');
        expect(toml).toContain('args = ["--host", "e2e-remote"]');

        const docRes = emptyCfgSandbox.runCcRemoteCli(["--host", "e2e-remote", "doctor"]);
        expect(docRes.status).toBe(0);
        expect(docRes.stdout).toContain("claude-agent-acp 0.117.1");
        expect(docRes.stdout).toContain("remote claude: 2.1.");
        expect(docRes.stdout).toContain("ok");
      } finally {
        emptyCfgSandbox.cleanup();
      }
    }

    // 2. Bidirectional protocol fork: cc-remote <-> codex AND cc-remote <-> native claude
    sandbox = createCcRemoteSandbox({
      emulateUrl: emu.url,
      agents: ["cc-remote", "codex", "claude"],
      defaultAgent: "cc-remote",
      yolo: true,
    });

    await emu.setRules(
      withClaudeBgHelpers([
        // Place follow-up rules in reverse chronological order so replayed handoff transcripts match the newest marker first
        {
          id: "c6-p-native-fork",
          match: { format: "anthropic-messages", tool: "AskUserQuestion", textContains: "C6_P_TO_NATIVE" },
          reply: [{ type: "text", text: "NATIVE_FROM_CCR_OK_966" }],
        },
        {
          id: "c6-p-ccr-back",
          match: { format: "anthropic-messages", tool: "AskUserQuestion", textContains: "C6_P_BACK_CCR" },
          reply: [{ type: "text", text: "CCR_REVERSE_FORK_OK_966" }],
        },
        {
          id: "c6-p-ccr-init",
          match: { format: "anthropic-messages", tool: "AskUserQuestion", textContains: "C6_P_CCR_START" },
          reply: [{ type: "text", text: "CCR_BLUEPRINT_TOKEN_966" }],
        },
        {
          id: "c6-p-codex-fresh",
          match: { format: "openai-responses", textContains: "C6_P_CODEX_FRESH" },
          reply: [{ type: "text", text: "CODEX_FRESH_OK_966" }],
        },
        {
          id: "c6-p-codex-fork",
          match: { format: "openai-responses", textContains: "C6_P_TO_CODEX" },
          reply: [{ type: "text", text: "CODEX_GOT_CCR_OK_966" }],
        },
      ]),
    );

    const client = AppServerClient.start(sandbox, { agent: "cc-remote", yolo: true });
    try {
      await client.initialize();
      const s1 = await client.request<{ thread: { id: string; modelProvider: string } }>("thread/start", {
        cwd: sandbox.workspaceDir,
        modelProvider: "cc-remote",
      });
      const ccrThread = s1.thread.id;
      const m1 = client.mark();
      await client.request("turn/start", { threadId: ccrThread, input: [{ type: "text", text: "C6_P_CCR_START" }] });
      await client.waitForNotification("turn/completed", (p) => p.threadId === ccrThread, 45_000, m1);

      // cc-remote -> codex fork
      await emu.clearCalls();
      const selCodex = client.mark();
      await client.request("acpc/agent/select", { slug: "codex" });
      await client.waitForNotification("acpc/agents/updated", (p) => p.current === "codex", 15_000, selCodex);

      const forkCodex = await client.request<{ thread: { id: string; forkedFromId: string | null; modelProvider: string } }>(
        "thread/fork",
        { threadId: ccrThread },
      );
      expect(forkCodex.thread.forkedFromId).toBe(ccrThread);
      expect(forkCodex.thread.modelProvider).toBe("codex");
      const codexThread = forkCodex.thread.id;

      const m2 = client.mark();
      await client.request("turn/start", { threadId: codexThread, input: [{ type: "text", text: "C6_P_TO_CODEX" }] });
      await client.waitForNotification("turn/completed", (p) => p.threadId === codexThread, 35_000, m2);

      const codexCalls = await emu.getCalls();
      const codexResp = codexCalls.find((c) => c.format === "openai-responses");
      expect(codexResp).toBeDefined();
      const codexCtx = codexResp!.messages.flatMap((m) => m.parts.map((p) => p.text ?? "")).join("\n");
      expect(codexCtx).toContain("CCR_BLUEPRINT_TOKEN_966");

      // codex -> cc-remote reverse fork
      await emu.clearCalls();
      const selCcr = client.mark();
      await client.request("acpc/agent/select", { slug: "cc-remote" });
      await client.waitForNotification("acpc/agents/updated", (p) => p.current === "cc-remote", 15_000, selCcr);

      const forkCcr = await client.request<{ thread: { id: string; forkedFromId: string | null; modelProvider: string } }>(
        "thread/fork",
        { threadId: codexThread },
      );
      expect(forkCcr.thread.forkedFromId).toBe(codexThread);
      expect(forkCcr.thread.modelProvider).toBe("cc-remote");
      const m3 = client.mark();
      await client.request("turn/start", { threadId: forkCcr.thread.id, input: [{ type: "text", text: "C6_P_BACK_CCR" }] });
      await client.waitForNotification("turn/completed", (p) => p.threadId === forkCcr.thread.id, 45_000, m3);
      const backCalls = await emu.getCalls();
      const backMain = backCalls.find((c) => c.format === "anthropic-messages" && c.matched && "id" in c.matched && c.matched.id === "c6-p-ccr-back");
      expect(backMain).toBeDefined();
      const backCtx = backMain!.messages.flatMap((m) => m.parts.map((p) => p.text ?? "")).join("\n");
      expect(backCtx).toContain("CODEX_GOT_CCR_OK_966");

      // cc-remote -> native claude fork
      await emu.clearCalls();
      const selNative = client.mark();
      await client.request("acpc/agent/select", { slug: "claude" });
      await client.waitForNotification("acpc/agents/updated", (p) => p.current === "claude", 15_000, selNative);
      const forkNative = await client.request<{ thread: { id: string; forkedFromId: string | null } }>("thread/fork", {
        threadId: forkCcr.thread.id,
      });
      const m4 = client.mark();
      await client.request("turn/start", { threadId: forkNative.thread.id, input: [{ type: "text", text: "C6_P_TO_NATIVE" }] });
      await client.waitForNotification("turn/completed", (p) => p.threadId === forkNative.thread.id, 35_000, m4);
      const natCalls = await emu.getCalls();
      const natMain = natCalls.find((c) => c.format === "anthropic-messages" && c.matched && "id" in c.matched && c.matched.id === "c6-p-native-fork");
      expect(natMain).toBeDefined();
      expect(natMain!.messages.flatMap((m) => m.parts.map((p) => p.text ?? "")).join("\n")).toContain("CCR_REVERSE_FORK_OK_966");

      // Start fresh on codex (no handoff context)
      await emu.clearCalls();
      await client.request("acpc/agent/select", { slug: "codex" });
      const fresh = await client.request<{ thread: { id: string; forkedFromId: string | null } }>("thread/start", {
        cwd: sandbox.workspaceDir,
        modelProvider: "codex",
      });
      expect(fresh.thread.forkedFromId).toBeNull();
      const m5 = client.mark();
      await client.request("turn/start", { threadId: fresh.thread.id, input: [{ type: "text", text: "C6_P_CODEX_FRESH" }] });
      await client.waitForNotification("turn/completed", (p) => p.threadId === fresh.thread.id, 35_000, m5);
      const freshCalls = await emu.getCalls();
      expect(freshCalls[0].messages.flatMap((m) => m.parts.map((p) => p.text ?? "")).join("\n")).not.toContain("CCR_BLUEPRINT_TOKEN_966");

      assertZeroCcRemoteLeaks({
        acpAudit: sandbox.readAcpAudit("cc-remote"),
        appNotifications: client.notifications,
        remoteHomeDir: sandbox.remoteHomeDir,
      });
    } finally {
      await client.close();
    }

    await assertZeroOrphanProcesses(sandbox.runToken);

    recordEvidence({
      scenario: "C6",
      stack: "cc-remote <-> codex / claude",
      layer: "protocol",
      title: "acpc add + doctor 与双向跨 Agent thread/fork (cc-remote ⇄ codex & 原生 claude)",
      status: "passed",
      assertions: [
        "acpc add 正确写入 [[agents]]；cc-remote doctor 确认 0.117.1 与远端 claude 就绪",
        "cc-remote ⇄ codex 与 cc-remote -> 原生 claude thread/fork 均完整传递 handoff 上下文且 Start fresh 保持干净",
      ],
      acpSummary: summarizeAcpAudit(sandbox.readAcpAudit("cc-remote")),
      emulateSummary: summarizeEmulateCalls(await emu.getCalls()),
    });
  }, 240_000);

  it("真实 120x40 TUI + /proc 审计: /agent 分叉、/model、/options、/ 动态斜杠命令、Ctrl+C 打断流式/弹窗与零孤儿进程", async () => {
    emu = await EmulateController.start();
    sandbox = createCcRemoteSandbox({
      emulateUrl: emu.url,
      agents: ["cc-remote", "codex"],
      defaultAgent: "cc-remote",
      yolo: false,
    });

    await emu.setRules(
      withClaudeBgHelpers([
        {
          id: "c6-t-ccr-back",
          match: { format: "anthropic-messages", tool: "AskUserQuestion", textContains: "C6_TUI_BACK_CCR" },
          reply: [{ type: "text", text: "C6_TUI_CCR_BACK_OK" }],
        },
        {
          id: "c6-t-ccr-after-model",
          match: { format: "anthropic-messages", tool: "AskUserQuestion", textContains: "C6_TUI_MODEL_CHECK" },
          reply: [{ type: "text", text: "C6_TUI_MODEL_CHECK_OK" }],
        },
        {
          id: "c6-t-slow",
          match: { format: "anthropic-messages", tool: "AskUserQuestion", textContains: "C6_TUI_SLOW" },
          timing: { ttftMs: 50, chunkDelayMs: 450 },
          reply: [
            { type: "text", text: "C6_SLOW_1 " },
            { type: "text", text: "C6_SLOW_2 " },
            { type: "text", text: "C6_SLOW_3 " },
            { type: "text", text: "C6_SLOW_4 " },
            { type: "text", text: "C6_SLOW_5" },
          ],
        },
        {
          id: "c6-t-perm",
          match: { format: "anthropic-messages", tool: trackTool("cc-remote", "Bash"), hasToolResult: false, textContains: "C6_TUI_PERM" },
          reply: [
            {
              type: "tool_call",
              name: trackTool("cc-remote", "Bash"),
              arguments: { command: "node -e 'console.log(\"SHOULD_NOT_RUN\")'", description: "Pending modal interrupt" },
            },
          ],
        },
        {
          id: "c6-t-recover",
          match: { format: "anthropic-messages", tool: "AskUserQuestion", textContains: "C6_TUI_RECOVER" },
          reply: [{ type: "text", text: "C6_TUI_RECOVER_OK" }],
        },
        {
          id: "c6-t-ccr-1",
          match: { format: "anthropic-messages", tool: "AskUserQuestion", textContains: "C6_TUI_INIT" },
          reply: [{ type: "text", text: "C6_TUI_CCR_CTX_966" }],
        },
        {
          id: "c6-t-codex-fork",
          match: { format: "openai-responses", textContains: "C6_TUI_TO_CODEX" },
          reply: [{ type: "text", text: "C6_TUI_CODEX_CTX_966" }],
        },
      ]),
    );

    const tui = TuiSession.start(sandbox, { args: ["-a", "cc-remote"] });
    try {
      await tui.waitForReadyIdle(45_000);
      assertComposerUnlocked(tui);

      // 1) `/` dynamic slash commands
      await tui.typeText("/cost", 18);
      await tui.waitForText("/cost", 8_000);
      await tui.captureFrame("c6-tui-slash-commands", "C6", "cc-remote", "C6 / 动态斜杠命令列表");
      await tui.pressBackspace(5);
      await tui.waitForText("Ask the agent anything", 8_000);

      // 2) `/options` panel
      await tui.typeText("/options", 18);
      await tui.waitForScreen(
        (t) => t.includes("/options") && t.includes("change the agent's session options"),
        8_000,
        "/options popup",
      );
      await tui.pressEnter();
      await tui.waitForText("Session options", 8_000);
      await tui.captureFrame("c6-tui-options-picker", "C6", "cc-remote", "C6 /options 控制面板");
      await tui.pressEsc();
      await tui.waitForAbsent("Session options", 8_000);
      await tui.flush();
      if (!tui.getScreenText().includes("Ask the agent anything")) {
        await tui.pressBackspace(8);
      }
      await tui.waitForText("Ask the agent anything", 8_000);

      // 3) `/model` switch + verify in emulate /_ai/calls (tests known-models transformQueryOptions over SSH)
      await tui.typeText("/model", 18);
      await tui.waitForScreen(
        (t) => t.includes("/model") && t.includes("choose what model"),
        8_000,
        "/model popup",
      );
      await tui.pressEnter();
      await tui.waitForText("Select Model", 8_000);
      await tui.captureFrame("c6-tui-model-picker", "C6", "cc-remote", "C6 /model 选择器");
      await tui.choosePopupItem(/sonnet|haiku/i);
      await tui.flush();
      const afterModel = tui.getScreenText();
      if (afterModel.includes("Select Reasoning") || afterModel.includes("Effort")) {
        await tui.choosePopupItem(/high|medium/i);
      }
      await tui.waitForScreen((t) => /sonnet|haiku/i.test(t) && t.includes("Ask the agent anything"), 15_000, "model applied");
      await emu.clearCalls();
      await tui.submitPrompt("C6_TUI_MODEL_CHECK");
      await tui.waitForText("C6_TUI_MODEL_CHECK_OK", 35_000);
      const modelCalls = await emu.getCalls();
      expect(modelCalls.some((c) => c.format === "anthropic-messages" && /sonnet|haiku/i.test(c.model))).toBe(true);

      // 4) Ctrl+C mid-stream interrupt
      await tui.submitPrompt("C6_TUI_SLOW");
      await tui.waitForText("C6_SLOW_1", 25_000);
      await tui.pressCtrlC();
      await tui.waitForText("■ Conversation interrupted", 15_000);
      await tui.captureFrame("c6-tui-ctrl-c-stream", "C6", "cc-remote", "C6 Ctrl+C 打断远端慢流式回复");

      // 5) Ctrl+C pending permission modal interrupt + healthy recovery turn
      await tui.submitPrompt("C6_TUI_PERM");
      await tui.waitForText(/Press enter to confirm|Would you like to run/i, 25_000);
      await tui.captureFrame("c6-tui-ctrl-c-modal", "C6", "cc-remote", "C6 权限弹窗挂起态 Ctrl+C 打断");
      await tui.pressCtrlC();
      await tui.waitForAbsent("Press enter to confirm", 10_000);
      await tui.waitForScreen(
        (t) => (t.match(/■ Conversation interrupted/g) ?? []).length >= 2 && t.includes("Ask the agent anything"),
        15_000,
        "modal interrupt settled",
      );
      await tui.submitPrompt("C6_TUI_RECOVER");
      await tui.waitForText("C6_TUI_RECOVER_OK", 30_000);

      // 6) Bidirectional TUI /agent Bring this conversation fork: cc-remote -> codex -> cc-remote
      await tui.submitPrompt("C6_TUI_INIT");
      await tui.waitForText("C6_TUI_CCR_CTX_966", 30_000);

      await tui.typeText("/agent", 18);
      await tui.waitForScreen(
        (t) => t.includes("/agent") && t.includes("switch to another agent"),
        8_000,
        "/agent popup forward",
      );
      await tui.pressEnter();
      await tui.waitForText("Switch agent", 8_000);
      await tui.choosePopupItem("Codex");
      await tui.waitForText("Bring this conversation", 8_000);
      await tui.pressEnter();

      await tui.waitForScreen(
        (t) => t.includes("Fork created. You can continue here.") && t.includes("gpt-5.4") && t.includes("Ask the agent anything"),
        30_000,
        "forked to codex",
      );
      await emu.clearCalls();
      await tui.submitPrompt("C6_TUI_TO_CODEX");
      await tui.waitForText("C6_TUI_CODEX_CTX_966", 30_000);
      await tui.captureFrame("c6-tui-fork-to-codex", "C6", "cc-remote->codex", "C6 TUI /agent Bring this conversation 分叉至 Codex");
      const codexCalls = await emu.getCalls();
      expect(codexCalls.find((c) => c.format === "openai-responses")?.messages.flatMap((m) => m.parts.map((p) => p.text ?? "")).join("\n")).toContain(
        "C6_TUI_CCR_CTX_966",
      );

      // Reverse fork back to cc-remote
      await tui.typeText("/agent", 18);
      await tui.waitForScreen(
        (t) => t.includes("/agent") && t.includes("switch to another agent"),
        8_000,
        "/agent popup reverse",
      );
      await tui.pressEnter();
      await tui.waitForText("Switch agent", 8_000);
      await tui.choosePopupItem("Claude Remote");
      await tui.waitForText("Bring this conversation", 8_000);
      await tui.pressEnter();
      await tui.waitForScreen(
        (t) =>
          t.includes("Fork created. You can continue here.") &&
          t.includes("C6_TUI_CODEX_CTX_966") &&
          /(?:Default \(recommended\)|Sonnet|Opus|Haiku)/i.test(t) &&
          t.includes("Ask the agent anything"),
        35_000,
        "reverse forked to cc-remote",
      );
      expect((tui.getHistoryText().match(/Fork created\. You can continue here\./g) ?? []).length).toBeGreaterThanOrEqual(1);
      await emu.clearCalls();
      await tui.submitPrompt("C6_TUI_BACK_CCR");
      await tui.waitForText("C6_TUI_CCR_BACK_OK", 30_000);
      const backCalls = await emu.getCalls();
      expect(
        backCalls
          .find((c) => c.format === "anthropic-messages" && c.tools.length > 0)
          ?.messages.flatMap((m) => m.parts.map((p) => p.text ?? ""))
          .join("\n"),
      ).toContain("C6_TUI_CODEX_CTX_966");

      assertZeroCcRemoteLeaks({
        acpAudit: sandbox.readAcpAudit("cc-remote"),
        tuiText: tui.getHistoryText(),
        remoteHomeDir: sandbox.remoteHomeDir,
      });

      await tui.pressCtrlD();
      await tui.waitForExit(10_000);
    } finally {
      await tui.dispose();
    }

    // /proc zero-orphan audit after exit!
    await assertZeroOrphanProcesses(sandbox.runToken);

    recordEvidence({
      scenario: "C6",
      stack: "cc-remote <-> codex",
      layer: "tui",
      title: "真实 TUI /agent 双向分叉、/model、/options、/ 动态命令、Ctrl+C 打断与 /proc 零孤儿审计",
      status: "passed",
      assertions: [
        "/ 动态命令、/options 面板与 /model 跨 SSH 模型切换经 /_ai/calls 实锤生效",
        "Ctrl+C  cleanly 打断远端慢流式回复与挂起权限弹窗并恢复后续回合",
        "/agent Bring this conversation 实现 cc-remote ⇄ codex 双向分叉保留上下文",
        "退出后扫描 /proc 确认 acpc / cc-remote / ssh / claude / codex-acp / cc-remoted 零孤儿进程残留",
      ],
      frameIds: [
        "c6-tui-slash-commands",
        "c6-tui-options-picker",
        "c6-tui-model-picker",
        "c6-tui-ctrl-c-stream",
        "c6-tui-ctrl-c-modal",
        "c6-tui-fork-to-codex",
      ],
    });
  }, 300_000);
});
