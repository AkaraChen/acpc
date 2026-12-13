import { afterEach, describe, expect, it } from "vitest";
import { assertComposerUnlocked, summarizeAcpAudit, summarizeEmulateCalls } from "../src/harness/assertions.js";
import { EmulateController } from "../src/harness/emulate-controller.js";
import { recordEvidence } from "../src/harness/evidence.js";
import { AppServerClient } from "../src/harness/protocol-harness.js";
import { withClaudeBgHelpers } from "../src/harness/rules.js";
import { createSandbox, type Sandbox } from "../src/harness/sandbox.js";
import { TuiSession } from "../src/harness/tui-harness.js";

async function quitViaSlash(tui: TuiSession) {
  await tui.typeText("/quit", 22);
  await tui.waitForText(/› \/quit\b/, 5_000);
  await tui.pressEnter();
  return tui.waitForExit(15_000);
}

describe("剧本 9：ACP 会话标题协议、TUI /rename 与全界面标题展示", () => {
  let emu: EmulateController | null = null;
  let sandbox: Sandbox | null = null;

  afterEach(async () => {
    await emu?.close();
    emu = null;
    sandbox?.cleanup();
    sandbox = null;
  });

  it("双栈 [协议层]: ACP session/set_title 能力门控、零 token 规范化重命名、未加载历史重命名与 direct resume 回填", async () => {
    emu = await EmulateController.start();
    sandbox = createSandbox({
      emulateUrl: emu.url,
      defaultAgent: "claude",
      agents: ["claude", "codex"],
      yolo: true,
    });

    await emu.setRules(
      withClaudeBgHelpers([
        {
          id: "s9-claude-ai-title",
          match: { format: "anthropic-messages", textContains: "Write the title" },
          reply: [{ type: "text", text: JSON.stringify({ title: "E2E AI Generated Title" }) }],
        },
        {
          id: "s9-p-claude",
          match: { format: "anthropic-messages", tool: "AskUserQuestion", textContains: "S9_CLAUDE_AUTO_TITLE" },
          reply: [{ type: "text", text: "S9_CLAUDE_PROTO_OK" }],
        },
        {
          id: "s9-p-codex",
          match: { format: "openai-responses", textContains: "S9_CODEX_TITLE_PROMPT" },
          reply: [{ type: "text", text: "S9_CODEX_PROTO_OK" }],
        },
      ]),
    );

    // 1) Claude: supports sessionCapabilities.title
    const client = AppServerClient.start(sandbox, { agent: "claude", yolo: true });
    await client.initialize();
    let claudeThreadId = "";
    try {
      const cmdMark = client.mark();
      const started = await client.request<{ thread: { id: string } }>("thread/start", {
        cwd: sandbox.workspaceDir,
        modelProvider: "claude",
      });
      claudeThreadId = started.thread.id;

      // Agent advertises "rename" in ACP available_commands_update, but bridge filters it out
      // because Claude supports native sessionCapabilities.title.
      const cmdNote = await client.waitForNotification(
        "acpc/availableCommands/updated",
        (p) =>
          p.threadId === claudeThreadId &&
          Array.isArray(p.commands) &&
          (p.commands as Array<{ name: string }>).length > 0,
        15_000,
        cmdMark,
      );
      const forwardedCommands = (cmdNote.params.commands as Array<{ name: string }>).map((c) => c.name);
      expect(forwardedCommands).not.toContain("rename");

      const initAudit = sandbox.readAcpAudit("claude");
      const agentSentRename = initAudit.some(
        (e) =>
          e.dir === "agent->acpc" &&
          e.msg.method === "session/update" &&
          JSON.stringify(e.msg.params ?? {}).includes('"name":"rename"'),
      );
      expect(agentSentRename).toBe(true);

      // Prompt >= 10 chars triggers Claude's background title helper -> session_info_update ("E2E AI Generated Title") -> thread/name/updated.
      const turnMark = client.mark();
      await client.request("turn/start", {
        threadId: claudeThreadId,
        input: [{ type: "text", text: "S9_CLAUDE_AUTO_TITLE" }],
      });
      await client.waitForNotification("turn/completed", (p) => p.threadId === claudeThreadId, 30_000, turnMark);
      const autoTitleNote = await client.waitForNotification(
        "thread/name/updated",
        (p) => p.threadId === claudeThreadId && p.threadName === "E2E AI Generated Title",
        20_000,
        turnMark,
      );
      expect(autoTitleNote.params.threadName).toBe("E2E AI Generated Title");

      // Zero-token rename via thread/name/set -> ACP session/set_title + normalized response.
      const callsBeforeRename = (await emu.getCalls()).length;
      const renameMark = client.mark();
      await client.request("thread/name/set", {
        threadId: claudeThreadId,
        name: "  Custom   Claude   Title  ",
      });
      const manualTitleNote = await client.waitForNotification(
        "thread/name/updated",
        (p) => p.threadId === claudeThreadId && p.threadName === "Custom Claude Title",
        10_000,
        renameMark,
      );
      expect(manualTitleNote.params.threadName).toBe("Custom Claude Title");
      expect((await emu.getCalls()).length).toBe(callsBeforeRename);

      const claudeAuditAfterRename = sandbox.readAcpAudit("claude");
      const setTitleReq = claudeAuditAfterRename.find(
        (e) => e.dir === "acpc->agent" && e.msg.method === "session/set_title",
      );
      expect(setTitleReq).toBeDefined();
      const setTitleResp = claudeAuditAfterRename.find(
        (e) => e.dir === "agent->acpc" && e.msg.id === setTitleReq!.msg.id,
      );
      expect((setTitleResp?.msg.result as { title?: string } | undefined)?.title).toBe("Custom Claude Title");

      // Blank title forwards -32602 without overwriting cached title.
      await client.expectError(
        "thread/name/set",
        { threadId: claudeThreadId, name: "   " },
        -32602,
      );
      const readAfterErr = await client.request<{ thread: { name: string | null } }>("thread/read", {
        threadId: claudeThreadId,
      });
      expect(readAfterErr.thread.name).toBe("Custom Claude Title");
    } finally {
      await client.close();
    }

    // 2) Rename an unloaded historical session BEFORE thread/list or thread/resume (no session/load).
    sandbox.clearAcpAudit("claude");
    const clientUnloaded = AppServerClient.start(sandbox, { agent: "claude", yolo: true });
    await clientUnloaded.initialize();
    try {
      const unloadedMark = clientUnloaded.mark();
      await clientUnloaded.request("thread/name/set", {
        threadId: claudeThreadId,
        name: "  Unloaded   Historical   Rename  ",
      });
      const unloadedNote = await clientUnloaded.waitForNotification(
        "thread/name/updated",
        (p) => p.threadId === claudeThreadId,
        15_000,
        unloadedMark,
      );
      expect(unloadedNote.params.threadName).toBe("Unloaded Historical Rename");

      const auditUnloaded = sandbox.readAcpAudit("claude");
      expect(auditUnloaded.some((e) => e.dir === "acpc->agent" && e.msg.method === "session/set_title")).toBe(true);
      expect(auditUnloaded.some((e) => e.dir === "acpc->agent" && e.msg.method === "session/load")).toBe(false);

      const listedAfter = await clientUnloaded.request<{ data: Array<{ id: string; name: string | null }> }>(
        "thread/list",
        { cwd: sandbox.workspaceDir },
      );
      const listedEntry = listedAfter.data.find((t) => t.id === claudeThreadId);
      expect(listedEntry?.name).toBe("Unloaded Historical Rename");
    } finally {
      await clientUnloaded.close();
    }

    // Direct resume on a fresh app-server WITHOUT thread/list preserves renamed title.
    const clientClaudeResume = AppServerClient.start(sandbox, { agent: "claude", yolo: true });
    await clientClaudeResume.initialize();
    try {
      const resumedClaude = await clientClaudeResume.request<{ thread: { id: string; name: string | null } }>(
        "thread/resume",
        { threadId: claudeThreadId },
      );
      expect(resumedClaude.thread.name).toBe("Unloaded Historical Rename");
    } finally {
      await clientClaudeResume.close();
    }

    // 3) Codex: does NOT advertise sessionCapabilities.title -> capability-gated -32601 & direct resume backfill.
    const clientCodex = AppServerClient.start(sandbox, { agent: "codex", yolo: true });
    await clientCodex.initialize();
    let codexThreadId = "";
    try {
      const startedCodex = await clientCodex.request<{ thread: { id: string } }>("thread/start", {
        cwd: sandbox.workspaceDir,
        modelProvider: "codex",
      });
      codexThreadId = startedCodex.thread.id;

      const codexTurnMark = clientCodex.mark();
      await clientCodex.request("turn/start", {
        threadId: codexThreadId,
        input: [{ type: "text", text: "S9_CODEX_TITLE_PROMPT" }],
      });
      await clientCodex.waitForNotification(
        "turn/completed",
        (p) => p.threadId === codexThreadId,
        30_000,
        codexTurnMark,
      );

      const gatedErr = await clientCodex.expectError(
        "thread/name/set",
        { threadId: codexThreadId, name: "Codex Should Gate" },
        -32601,
      );
      expect(gatedErr.message).toContain("does not support renaming sessions");
      const codexAudit = sandbox.readAcpAudit("codex");
      expect(codexAudit.some((e) => e.dir === "acpc->agent" && e.msg.method === "session/set_title")).toBe(false);
    } finally {
      await clientCodex.close();
    }

    const clientCodexList = AppServerClient.start(sandbox, { agent: "codex", yolo: true });
    await clientCodexList.initialize();
    try {
      const codexListed = await clientCodexList.request<{ data: Array<{ id: string; name: string | null }> }>(
        "thread/list",
        { cwd: sandbox.workspaceDir },
      );
      const entry = codexListed.data.find((t) => t.id === codexThreadId);
      expect(entry?.name).toContain("S9_CODEX_TITLE_PROMPT");
    } finally {
      await clientCodexList.close();
    }

    // Fresh app-server WITHOUT thread/list: direct thread/resume backfills title from session/list
    // even when codex-acp session/load replay omits session_info_update.
    const clientCodexDirect = AppServerClient.start(sandbox, { agent: "codex", yolo: true });
    await clientCodexDirect.initialize();
    try {
      const resumedCodex = await clientCodexDirect.request<{ thread: { id: string; name: string | null } }>(
        "thread/resume",
        { threadId: codexThreadId },
      );
      expect(resumedCodex.thread.name).toContain("S9_CODEX_TITLE_PROMPT");
    } finally {
      await clientCodexDirect.close();
    }

    const allCalls = await emu.getCalls();
    recordEvidence({
      scenario: "S9",
      stack: "claude (anthropic-messages) + codex (openai-responses)",
      layer: "protocol",
      title: "ACP session/set_title 能力门控、零 token 规范化重命名、未加载历史重命名与 direct resume 回填",
      status: "passed",
      assertions: [
        "Claude 声明 sessionCapabilities.title 后，bridge 过滤 Agent 同名 rename 命令，并在 session_info_update 时同步 thread/name/updated",
        "thread/name/set 走 ACP session/set_title 零 token 调用，返回 Agent 规范化标题 Custom Claude Title；空白标题透传 -32602 且不污染缓存",
        "支持对未加载历史会话直接重命名（acp-tap 实锤仅 session/set_title 无 session/load），fresh 客户端直接 thread/resume 仍保持 Unloaded Historical Rename",
        "Codex 未声明 sessionCapabilities.title 时严格返回 -32601 且不发 session/set_title；direct thread/resume 自动从 session/list 回填标题",
      ],
      emulateSummary: summarizeEmulateCalls(allCalls),
      acpSummary: summarizeAcpAudit([...sandbox.readAcpAudit("claude"), ...sandbox.readAcpAudit("codex")]),
    });
  });

  it("双栈 [真实 TUI 层]: /rename、状态栏、OSC 窗口标题、/status、/resume 搜索与 Fork 源标题、退出提示及 acpc resume", async () => {
    emu = await EmulateController.start();
    sandbox = createSandbox({
      emulateUrl: emu.url,
      defaultAgent: "claude",
      agents: ["claude", "codex"],
      yolo: true,
    });

    await emu.setRules(
      withClaudeBgHelpers([
        {
          id: "s9-tui-claude-ai-title",
          match: { format: "anthropic-messages", textContains: "Write the title" },
          reply: [{ type: "text", text: JSON.stringify({ title: "E2E AI Generated Title" }) }],
        },
        {
          id: "s9-tui-claude",
          match: { format: "anthropic-messages", tool: "AskUserQuestion", textContains: "S9_TUI_CLAUDE_AUTO_TITLE" },
          reply: [{ type: "text", text: "S9_TUI_CLAUDE_REPLY" }],
        },
        {
          id: "s9-tui-codex",
          match: { format: "openai-responses", textContains: "S9_TUI_CODEX_SAVED_TITLE" },
          reply: [{ type: "text", text: "S9_TUI_CODEX_REPLY" }],
        },
      ]),
    );

    let claudeSessionId = "";
    let codexSessionId = "";

    // 1) Claude live session: auto title -> /rename -> status bar, OSC title, /status -> /agent fork to Codex -> /rename error -> Codex prompt -> /quit
    const tui1 = TuiSession.start(sandbox, { args: ["--yolo", "-a", "claude"] });
    try {
      await tui1.waitForReadyIdle(30_000);
      assertComposerUnlocked(tui1);

      await tui1.submitPrompt("S9_TUI_CLAUDE_AUTO_TITLE");
      await tui1.waitForText("S9_TUI_CLAUDE_REPLY", 30_000);
      await tui1.waitForText("E2E AI Generated Title", 20_000);
      await tui1.waitForWindowTitle("E2E AI Generated Title", 15_000);

      // Zero-token /rename with extra spacing -> normalized "S9 Manual Title" displayed across status bar, OSC title & /status.
      const callsBeforeRename = (await emu.getCalls()).length;
      await tui1.typeText("/rename   S9   Manual   Title  ", 15);
      await tui1.waitForText(/› \/rename   S9   Manual   Title/, 8_000);
      await tui1.pressEnter();

      const renamedScreen = await tui1.waitForScreen(
        (t) => t.includes("S9 Manual Title") && !t.includes("E2E AI Generated Title"),
        15_000,
        "status bar reflects normalized S9 Manual Title",
      );
      expect(renamedScreen).not.toContain("S9   Manual   Title");
      const oscAfterRename = await tui1.waitForWindowTitle("S9 Manual Title", 15_000);
      expect(oscAfterRename).toContain("S9 Manual Title");
      expect((await emu.getCalls()).length).toBe(callsBeforeRename);

      await tui1.typeText("/status", 18);
      await tui1.waitForText(/› \/status\b/, 8_000);
      await tui1.pressEnter();
      const statusScreen = await tui1.waitForScreen(
        (t) => t.includes("Thread name:") && t.includes("S9 Manual Title"),
        12_000,
        "/status card displays Thread name: S9 Manual Title",
      );
      expect(statusScreen).toContain("Thread name:");
      await tui1.captureFrame("s9-claude-status-title", "S9", "claude", "S9 /rename 后状态栏与 /status 卡片实时显示规范化标题");

      // Fork onto Codex -> verifies "Thread forked from S9 Manual Title", capability-gated /rename error, and saves a Codex session.
      await tui1.typeText("/agent", 18);
      await tui1.waitForText("switch to another agent", 8_000);
      await tui1.pressEnter();
      await tui1.waitForText("Switch agent", 8_000);
      await tui1.choosePopupItem("Codex");
      await tui1.waitForText("Bring this conversation", 8_000);
      await tui1.pressEnter();

      const forkedScreen = await tui1.waitForScreen(
        (t) => t.includes("Thread forked from") && t.includes("S9 Manual Title") && t.includes("gpt-5.4"),
        30_000,
        "forked Codex transcript displays source title S9 Manual Title",
      );
      expect(forkedScreen).toContain("S9 Manual Title");
      await tui1.captureFrame("s9-forked-parent-title", "S9", "claude->codex", "S9 跨 Agent Fork 显示原会话标题 S9 Manual Title");

      await tui1.typeText("/rename Codex Nope", 16);
      await tui1.waitForText("› /rename Codex Nope", 8_000);
      await tui1.pressEnter();
      await tui1.waitForText("does not support renaming sessions", 15_000);
      assertComposerUnlocked(tui1);
      await tui1.captureFrame("s9-codex-rename-gated", "S9", "codex", "S9 Codex 不支持 session/set_title 时提示清晰错误且保持 TUI 正常");

      const forkedQuit = await quitViaSlash(tui1);
      expect(forkedQuit.exitCode).toBe(0);
    } finally {
      await tui1.dispose();
    }

    // Seed a fresh (non-forked) Codex session so its session/list title is S9_TUI_CODEX_SAVED_TITLE.
    const tuiCodexSeed = TuiSession.start(sandbox, { args: ["--yolo", "-a", "codex"] });
    try {
      await tuiCodexSeed.waitForReadyIdle(30_000);
      await tuiCodexSeed.submitPrompt("S9_TUI_CODEX_SAVED_TITLE");
      await tuiCodexSeed.waitForText("S9_TUI_CODEX_REPLY", 30_000);
      const codexQuit = await quitViaSlash(tuiCodexSeed);
      expect(codexQuit.exitCode).toBe(0);
      const codexMatch = codexQuit.cleanOutput.match(/To continue this session, run:\s*acpc resume -a codex (\S+)/);
      expect(codexMatch).not.toBeNull();
      codexSessionId = codexMatch![1];
    } finally {
      await tuiCodexSeed.dispose();
    }

    // 2) Open /resume picker on Claude, filter by title ("Manual"), open it, and verify exit summary lines.
    const tuiPicker = TuiSession.start(sandbox, { args: ["--yolo", "-a", "claude"] });
    try {
      await tuiPicker.waitForReadyIdle(30_000);
      await tuiPicker.typeText("/resume", 18);
      await tuiPicker.waitForText("resume a saved chat", 8_000);
      await tuiPicker.pressEnter();

      await tuiPicker.waitForText("S9 Manual Title", 15_000);
      await tuiPicker.typeText("Manual", 22);
      const filteredPicker = await tuiPicker.waitForScreen(
        (t) => t.includes("Manual") && t.includes("S9 Manual Title"),
        10_000,
        "/resume search by title",
      );
      expect(filteredPicker).toContain("S9 Manual Title");
      await tuiPicker.captureFrame("s9-claude-resume-picker", "S9", "claude", "S9 /resume 列表展示并按标题搜索 S9 Manual Title");
      await tuiPicker.pressEnter();

      const afterPickerEnter = await tuiPicker.waitForScreen(
        (t) =>
          t.includes("Trust this folder?") ||
          (t.includes("S9_TUI_CLAUDE_REPLY") && t.includes("Ask the agent anything")),
        20_000,
        "resume picker selection or trust confirmation",
      );
      if (afterPickerEnter.includes("Trust this folder?")) {
        await tuiPicker.pressEnter();
      }

      await tuiPicker.waitForScreen(
        (t) =>
          t.includes("S9_TUI_CLAUDE_REPLY") &&
          t.includes("S9 Manual Title") &&
          t.includes("Ask the agent anything"),
        30_000,
        "resumed Claude session via /resume displays S9 Manual Title",
      );
      await tuiPicker.waitForWindowTitle("S9 Manual Title", 15_000);

      const claudeQuit = await quitViaSlash(tuiPicker);
      expect(claudeQuit.exitCode).toBe(0);
      const claudeMatch = claudeQuit.cleanOutput.match(/To continue this session, run:\s*acpc resume -a claude (\S+)/);
      expect(claudeMatch).not.toBeNull();
      claudeSessionId = claudeMatch![1];
      expect(claudeQuit.cleanOutput).toContain("Session: S9 Manual Title");
      expect(claudeQuit.cleanOutput).toContain(`To continue this session, run: acpc resume -a claude ${claudeSessionId}`);
      expect(claudeQuit.cleanOutput).toContain('Or run acpc resume -a claude and select "S9 Manual Title".');
    } finally {
      await tuiPicker.dispose();
    }

    // 3) Direct CLI `acpc resume -a claude <id>` restores title in status bar, OSC title, and exit summary.
    const tuiDirectClaude = TuiSession.start(sandbox, {
      args: ["--yolo", "resume", "-a", "claude", claudeSessionId],
    });
    try {
      await tuiDirectClaude.waitForScreen(
        (t) =>
          t.includes("S9_TUI_CLAUDE_REPLY") &&
          t.includes("S9 Manual Title") &&
          t.includes("Ask the agent anything"),
        30_000,
        "direct Claude resume status bar shows S9 Manual Title",
      );
      await tuiDirectClaude.waitForWindowTitle("S9 Manual Title", 15_000);
      expect(tuiDirectClaude.getViewportLines().slice(-4).join("\n")).toContain("S9 Manual Title");
      await tuiDirectClaude.captureFrame(
        "s9-claude-direct-resume",
        "S9",
        "claude",
        "S9 直接 acpc resume -a claude <id> 在状态栏与 OSC 标题恢复展示 S9 Manual Title",
      );
      const directClaudeQuit = await quitViaSlash(tuiDirectClaude);
      expect(directClaudeQuit.exitCode).toBe(0);
      expect(directClaudeQuit.cleanOutput).toContain("Session: S9 Manual Title");
      expect(directClaudeQuit.cleanOutput).toContain(`To continue this session, run: acpc resume -a claude ${claudeSessionId}`);
      expect(directClaudeQuit.cleanOutput).toContain('Or run acpc resume -a claude and select "S9 Manual Title".');
    } finally {
      await tuiDirectClaude.dispose();
    }

    // 4) Direct CLI `acpc resume -a codex <id>` backfills title from session/list into status bar, OSC title, and exit summary.
    const tuiDirectCodex = TuiSession.start(sandbox, {
      args: ["--yolo", "resume", "-a", "codex", codexSessionId],
    });
    try {
      await tuiDirectCodex.waitForScreen(
        (t) =>
          t.includes("S9_TUI_CODEX_REPLY") &&
          t.includes("S9_TUI_CODEX_SAVED_TITLE") &&
          t.includes("Ask the agent anything"),
        30_000,
        "direct Codex resume backfills S9_TUI_CODEX_SAVED_TITLE into status bar",
      );
      await tuiDirectCodex.waitForWindowTitle("S9_TUI_CODEX_SAVED_TITLE", 15_000);
      expect(tuiDirectCodex.getViewportLines().slice(-4).join("\n")).toContain("S9_TUI_CODEX_SAVED_TITLE");
      await tuiDirectCodex.captureFrame(
        "s9-codex-direct-resume",
        "S9",
        "codex",
        "S9 直接 acpc resume -a codex <id> 从 session/list 回填并在状态栏展示标题",
      );
      const directCodexQuit = await quitViaSlash(tuiDirectCodex);
      expect(directCodexQuit.exitCode).toBe(0);
      expect(directCodexQuit.cleanOutput).toContain("Session: S9_TUI_CODEX_SAVED_TITLE");
      expect(directCodexQuit.cleanOutput).toContain(`To continue this session, run: acpc resume -a codex ${codexSessionId}`);
      expect(directCodexQuit.cleanOutput).toContain('Or run acpc resume -a codex and select "S9_TUI_CODEX_SAVED_TITLE".');
    } finally {
      await tuiDirectCodex.dispose();
    }

    recordEvidence({
      scenario: "S9",
      stack: "claude <-> codex",
      layer: "tui",
      title: "真实 120x40 TUI /rename、状态栏、OSC 窗口标题、/status、/resume 搜索、Fork 源标题与退出提示",
      status: "passed",
      assertions: [
        "Claude 首回合后底部状态栏与 xterm OSC 窗口标题实时呈现自动标题 E2E AI Generated Title",
        "/rename   S9   Manual   Title   零 token 调用 ACP 并回显规范化 S9 Manual Title，同步刷新状态栏、OSC 窗口标题与 /status (Thread name)",
        "跨 Agent Fork 显示 Thread forked from S9 Manual Title；Codex 上执行 /rename 显示能力门控错误且不破坏输入框",
        "/resume 选择器支持标题显示与输入关键词搜索打开；/quit 退出 stdout 打印 Session: <title> 与两种 resume 指引",
        "acpc resume -a claude <id> 与 acpc resume -a codex <id> 均立即在状态栏与 OSC 标题恢复标题，再次退出仍打印完整退出提示",
      ],
      frameIds: [
        "s9-claude-status-title",
        "s9-forked-parent-title",
        "s9-codex-rename-gated",
        "s9-claude-resume-picker",
        "s9-claude-direct-resume",
        "s9-codex-direct-resume",
      ],
    });
  });
});
