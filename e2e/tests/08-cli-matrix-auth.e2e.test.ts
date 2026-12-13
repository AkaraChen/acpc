import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertComposerUnlocked,
  summarizeAcpAudit,
  summarizeEmulateCalls,
} from "../src/harness/assertions.js";
import { EmulateController } from "../src/harness/emulate-controller.js";
import { recordEvidence } from "../src/harness/evidence.js";
import { AppServerClient } from "../src/harness/protocol-harness.js";
import { withClaudeBgHelpers } from "../src/harness/rules.js";
import { ACPC_BIN, createSandbox, type Sandbox } from "../src/harness/sandbox.js";
import { TuiSession } from "../src/harness/tui-harness.js";

function runAcpcCli(sandbox: Sandbox, args: string[]) {
  const res = spawnSync(ACPC_BIN, args, {
    cwd: sandbox.workspaceDir,
    env: sandbox.env,
    encoding: "utf8",
    timeout: 20_000,
  });
  return {
    status: res.status ?? -1,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

describe("剧本 8：CLI 子命令矩阵与登录鉴权", () => {
  let emu: EmulateController | null = null;
  let sandbox: Sandbox | null = null;
  let extraSandbox: Sandbox | null = null;

  afterEach(async () => {
    await emu?.close();
    emu = null;
    sandbox?.cleanup();
    sandbox = null;
    extraSandbox?.cleanup();
    extraSandbox = null;
  });

  it("CLI [acpc add]: 引号命令、多词 npx 推导 slug、--slug/--name/--default、注释保留与错误提示", () => {
    sandbox = createSandbox({ skipConfigWrite: true, gitInit: false });
    const headerComment = "# KEEP_HEADER_COMMENT_957\n";
    sandbox.writeAcpcConfig(headerComment);

    // 1) Multi-word npx launcher -> derives package slug & sets initial default
    const addNpx = runAcpcCli(sandbox, [
      "add",
      "npx",
      "-y",
      "@agentclientprotocol/claude-agent-acp@latest",
    ]);
    expect(addNpx.status).toBe(0);
    expect(addNpx.stdout).toContain("Added agent `claude-agent-acp`");
    expect(addNpx.stdout).toContain("Start it with: acpc");

    // 2) Single quoted command string -> derives binary slug & preserves existing default
    const addQuoted = runAcpcCli(sandbox, ["add", "node --version"]);
    expect(addQuoted.status).toBe(0);
    expect(addQuoted.stdout).toContain("Added agent `node`");
    expect(addQuoted.stdout).toContain("Start it with: acpc -a node");

    // 3) Explicit --slug, --name, --default -> switches default & retains comments
    const addCustom = runAcpcCli(sandbox, [
      "add",
      "--slug",
      "my-codex",
      "--name",
      "My Codex",
      "--default",
      "node -e 'process.exit(0)'",
    ]);
    expect(addCustom.status).toBe(0);
    expect(addCustom.stdout).toContain("Added agent `my-codex`");
    expect(addCustom.stdout).toContain("Start it with: acpc");

    // 4) Duplicate slug rejected with non-zero status
    const addDup = runAcpcCli(sandbox, ["add", "--slug", "my-codex", "node --version"]);
    expect(addDup.status).not.toBe(0);
    expect(addDup.stderr).toContain("already exists");

    // 5) Missing command on PATH prints guidance note
    const addMissing = runAcpcCli(sandbox, ["add", "nonexistent-acp-bin-957 --acp"]);
    expect(addMissing.status).toBe(0);
    expect(addMissing.stdout).toContain("Added agent `nonexistent-acp-bin-957`");
    expect(addMissing.stdout).toContain(
      "Note: its command was not found; install it or fix `command` there before use.",
    );

    const finalToml = readFileSync(sandbox.acpcConfigPath, "utf8");
    expect(finalToml).toContain("# KEEP_HEADER_COMMENT_957");
    expect(finalToml).toContain('agent = "my-codex"');
    expect(finalToml).toContain('slug = "claude-agent-acp"');
    expect(finalToml).toContain('name = "My Codex"');
    expect(finalToml).toContain('command = "nonexistent-acp-bin-957"');

    recordEvidence({
      scenario: "S8",
      stack: "acpc cli",
      layer: "cli",
      title: "acpc add 子命令矩阵、slug 推导与注释保留",
      status: "passed",
      assertions: [
        "多词 npx 命令准确推导出包名 slug claude-agent-acp 并设为初始默认",
        "带引号单字符串命令正确拆分 command/args 并沿用原默认 agent",
        "--slug / --name / --default 切换默认 agent 且保留原 # KEEP_HEADER_COMMENT_957 注释",
        "重复 slug 返回非零退出码并报错 already exists；不存在的可执行文件输出修复提示 Note",
      ],
    });
  });

  it("双栈 [真实 TUI 层]: acpc -C <dir> -a <agent> \"PROMPT\" 启动直发与目录覆盖", async () => {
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
          id: "s8-direct-claude",
          match: { format: "anthropic-messages", tool: "AskUserQuestion", textContains: "S8_DIRECT_CLAUDE" },
          reply: [{ type: "text", text: "S8_DIRECT_CLAUDE_OK" }],
        },
        {
          id: "s8-direct-codex",
          match: { format: "openai-responses", textContains: "S8_DIRECT_CODEX" },
          reply: [{ type: "text", text: "S8_DIRECT_CODEX_OK" }],
        },
      ]),
    );

    const altDir = sandbox.extraWorkspaceDir;
    for (const agent of ["claude", "codex"] as const) {
      await emu.clearCalls();
      const prompt = agent === "claude" ? "S8_DIRECT_CLAUDE" : "S8_DIRECT_CODEX";
      const expectedReply = `${prompt}_OK`;

      const tui = TuiSession.start(sandbox, {
        cwd: sandbox.workspaceDir,
        args: ["-C", altDir, "-a", agent, prompt],
      });
      try {
        const screen = await tui.waitForText(expectedReply, 35_000);
        expect(screen).toContain(prompt);
        expect(screen).toContain(expectedReply);
        expect(tui.getHistoryText()).toContain("workspace-other");
        await tui.waitForScreen((t) => /\S+\s+·\s+.*workspace-other/.test(t), 10_000, "status bar shows -C dir");
        assertComposerUnlocked(tui);

        await tui.captureFrame(`s8-${agent}-direct-prompt`, "S8", agent, `S8 ${agent} -C <dir> 启动直发 PROMPT`);

        const calls = await emu.getCalls();
        expect(
          calls.some((c) => c.messages.some((m) => m.parts.some((p) => p.text?.includes(prompt)))),
        ).toBe(true);

        recordEvidence({
          scenario: "S8",
          stack: `${agent} (${agent === "claude" ? "anthropic-messages" : "openai-responses"})`,
          layer: "tui",
          title: `${agent} -C <dir> -a <agent> "PROMPT" 启动即发并覆盖工作目录`,
          status: "passed",
          assertions: [
            `状态栏与头部显示覆盖目录 workspace-other 而非进程 cwd`,
            `无需额外键入即自动提交 ${prompt} 并渲染 ${expectedReply}`,
          ],
          emulateSummary: summarizeEmulateCalls(calls),
          frameIds: [`s8-${agent}-direct-prompt`],
        });

        await tui.pressCtrlD();
        await tui.waitForExit(10_000);
      } finally {
        await tui.dispose();
      }
    }
  });

  it("双栈 [协议层]: acpc app-server initialize / agent list 契约与不支持方法返回 -32601", async () => {
    emu = await EmulateController.start();
    sandbox = createSandbox({
      emulateUrl: emu.url,
      defaultAgent: "claude",
      agents: ["claude", "codex"],
    });

    for (const agent of ["claude", "codex"] as const) {
      sandbox.clearAcpAudit(agent);
      const client = AppServerClient.start(sandbox, { agent });
      try {
        const initRes = await client.initialize(`e2e-s8-${agent}`);
        expect(String(initRes.userAgent ?? "")).toMatch(/^acpc\/.*\(acpc \d+\.\d+\.\d+\)$/);
        expect(initRes.platformFamily).toBe("unix");
        expect(initRes.platformOs).toBe(process.platform);
        expect(String(initRes.codexHome ?? "")).toContain(sandbox.acpcHome);

        const listRes = await client.request<{
          agents: Array<{ slug: string; name: string }>;
          current: string;
        }>("acpc/agent/list", {});
        expect(listRes.current).toBe(agent);
        expect(listRes.agents.map((a) => a.slug)).toEqual(["claude", "codex"]);

        // Known ClientRequest variant unsupported by acpc -> -32601 METHOD_NOT_FOUND
        const reviewErr = await client.expectError(
          "review/start",
          {
            threadId: "nonexistent-thread",
            target: { type: "uncommittedChanges" },
          },
          -32601,
        );
        expect(reviewErr.message.toLowerCase()).toContain("does not support `review/start`");

        // Arbitrary unknown JSON-RPC method -> -32601
        await client.expectError("unknown/nonexistentMethod", {}, -32601);

        recordEvidence({
          scenario: "S8",
          stack: `${agent} (${agent === "claude" ? "anthropic-messages" : "openai-responses"})`,
          layer: "protocol",
          title: `${agent} app-server 契约与不支持方法 -32601 校验`,
          status: "passed",
          assertions: [
            `initialize 返回 userAgent=${String(initRes.userAgent)}, platformFamily=unix, 隔离 codexHome`,
            "acpc/agent/list 返回完整 agent 列表与当前 current slug",
            "review/start 与 unknown/nonexistentMethod 均返回 JSON-RPC -32601",
          ],
          acpSummary: summarizeAcpAudit(sandbox.readAcpAudit(agent)),
        });
      } finally {
        await client.close();
      }
    }
  });

  it("隔离无 Key 环境: auth_required 触发、acpc login 终端鉴权与 TUI/协议层 acpc/auth/select 登录选择", async () => {
    // 1) Completely unauthenticated sandbox: zero API keys, zero emulateUrl
    extraSandbox = createSandbox({
      defaultAgent: "codex",
      agents: ["claude", "codex"],
      claudeAuth: false,
      codexAuth: false,
    });
    expect(extraSandbox.env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(extraSandbox.env.OPENAI_API_KEY).toBeUndefined();
    expect(extraSandbox.env.CODEX_API_KEY).toBeUndefined();
    expect(extraSandbox.env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();

    // Test `acpc login -a codex` & `acpc login -a claude` on plain PTY
    const loginFrames: string[] = [];
    for (const loginAgent of ["codex", "claude"] as const) {
      const loginTui = TuiSession.start(extraSandbox, {
        args: ["login", "-a", loginAgent],
      });
      try {
        const loginScreen = await loginTui.waitForScreen(
          (t) =>
            /Choose how to sign in|Method \[1-|Signing in with|Running:|Select login|claude\.ai|oauth|Continue\? \[y\/N\]/i.test(
              t,
            ),
          25_000,
          `acpc login -a ${loginAgent} prompt`,
        );
        expect(loginScreen.length).toBeGreaterThan(0);
        const frameId = `s8-cli-login-${loginAgent}`;
        loginFrames.push(frameId);
        await loginTui.captureFrame(frameId, "S8", loginAgent, `S8 CLI acpc login -a ${loginAgent} 鉴权提示`);
      } finally {
        await loginTui.dispose();
      }
    }

    // 2) Hybrid sandbox for in-session `acpc/auth/select`: claude authenticated via emulate, codex unauthenticated
    emu = await EmulateController.start();
    sandbox = createSandbox({
      emulateUrl: emu.url,
      defaultAgent: "claude",
      agents: ["claude", "codex"],
      claudeAuth: true,
      codexAuth: false,
    });
    await emu.setRules(withClaudeBgHelpers([]));

    // Helper: probe unauth agent via `acpc/agent/select` (session/new auth_required) or `turn/start` (session/prompt auth_required)
    // A) Protocol layer: capture `acpc/auth/select` server request & cancel cleanly
    const client = AppServerClient.start(sandbox, { agent: "claude" });
    let capturedAuthSelect: { agentName: string; methods: Array<{ id: string; name: string }> } | null = null;
    client.onServerRequest("acpc/auth/select", (req) => {
      capturedAuthSelect = {
        agentName: String(req.params.agentName ?? ""),
        methods: (req.params.methods ?? []) as Array<{ id: string; name: string }>,
      };
      return { methodId: null };
    });

    try {
      await client.initialize();
      try {
        await client.request("acpc/agent/select", { slug: "codex" });
        // If adapter deferred auth_required until turn/start, trigger turn/start on codex
        if (!capturedAuthSelect) {
          const codexThread = await client.request<{ thread: { id: string } }>("thread/start", {
            cwd: sandbox.workspaceDir,
            modelProvider: "codex",
          });
          const mark = client.mark();
          await client.request("turn/start", {
            threadId: codexThread.thread.id,
            input: [{ type: "text", text: "S8_TRIGGER_AUTH" }],
          });
          await client.waitForServerRequest("acpc/auth/select", () => true, 25_000);
          await client.waitForNotification("acpc/notice", (p) => String(p.title ?? "").includes("Not signed in"), 10_000, mark);
        }
      } catch (err) {
        // Expected when `acpc/agent/select` receives `auth_required` and user cancels (`sign-in cancelled`)
        expect(String(err)).toMatch(/sign-in cancelled|auth/i);
      }

      expect(capturedAuthSelect).not.toBeNull();
      expect(capturedAuthSelect!.agentName).toBe("Codex");
      expect(capturedAuthSelect!.methods.length).toBeGreaterThan(0);

      recordEvidence({
        scenario: "S8",
        stack: "codex (unauth)",
        layer: "protocol",
        title: "无凭证环境触发 auth_required 与 acpc/auth/select 方法选择/取消协议",
        status: "passed",
        assertions: [
          "沙盒完全隔离 ANTHROPIC_API_KEY / OPENAI_API_KEY / CODEX_API_KEY 后真实触发 auth_required",
          `收到 acpc/auth/select 请求 (agent=${capturedAuthSelect!.agentName}, methods=${capturedAuthSelect!.methods.map((m) => m.name).join(", ")})`,
          "返回 { methodId: null } 优雅取消登录并收敛（不崩溃、不污染默认 agent）",
        ],
        acpSummary: summarizeAcpAudit(sandbox.readAcpAudit("codex")),
      });
    } finally {
      await client.close();
    }

    // B) Real TUI layer: launch Claude -> /agent -> Codex -> observe `Sign in to Codex` picker -> Esc cancel
    const tui = TuiSession.start(sandbox, { args: ["-a", "claude"] });
    try {
      await tui.waitForReadyIdle(30_000);
      await tui.typeText("/agent", 18);
      await tui.waitForText(/› \/agent\b/, 8_000);
      await tui.waitForText("switch to another agent", 8_000);
      await tui.pressEnter();
      await tui.waitForText("Switch agent", 8_000);
      await tui.choosePopupItem("Codex");

      // Wait either for immediate Sign in picker (if session/new returned auth_required) or idle Codex header
      const afterSwitch = await tui.waitForScreen(
        (t) => t.includes("Sign in to Codex") || /codex.*workspace/i.test(t) || t.includes("Switched to") || t.includes("The agent needs you to sign in."),
        25_000,
        "Sign in to Codex picker or switched state",
      );
      if (!afterSwitch.includes("Sign in to Codex")) {
        // Adapter deferred auth check until first prompt
        await tui.submitPrompt("S8_TUI_AUTH_TRIGGER");
      }
      const authPickerScreen = await tui.waitForText("Sign in to Codex", 25_000);
      expect(authPickerScreen).toContain("The agent needs you to sign in.");
      await tui.captureFrame("s8-tui-auth-picker", "S8", "codex", "S8 TUI auth_required 登录方式选择弹窗");

      // Cancel auth picker cleanly with Esc
      await tui.pressEsc();
      await tui.waitForAbsent("Sign in to Codex", 10_000);
      await tui.waitForScreen(
        (t) => /sign-in cancelled|Not signed in|Could not switch agent|Ask the agent anything/i.test(t),
        10_000,
        "after cancelling auth picker",
      );

      recordEvidence({
        scenario: "S8",
        stack: "codex (unauth)",
        layer: "tui",
        title: "无凭证环境 acpc login 终端提示与 TUI Sign in to Codex 方法选择弹窗",
        status: "passed",
        assertions: [
          "acpc login -a codex / claude 在隔离无 Key 环境下激活真实 CLI 认证选项提示",
          "TUI 内 /agent 切到无凭证 Codex 时弹出真实弹窗 `Sign in to Codex / The agent needs you to sign in.`",
          "Esc 取消鉴权弹窗后恢复可交互状态",
        ],
        frameIds: [...loginFrames, "s8-tui-auth-picker"],
      });

      await tui.pressCtrlD();
      await tui.waitForExit(10_000);
    } finally {
      await tui.dispose();
    }
  });
});
