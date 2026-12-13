import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { summarizeAcpAudit, summarizeEmulateCalls } from "../src/harness/assertions.js";
import { EmulateController } from "../src/harness/emulate-controller.js";
import { recordEvidence } from "../src/harness/evidence.js";
import { AppServerClient } from "../src/harness/protocol-harness.js";
import { withClaudeBgHelpers } from "../src/harness/rules.js";
import { createSandbox, type Sandbox } from "../src/harness/sandbox.js";
import { TuiSession } from "../src/harness/tui-harness.js";

interface ServiceTierEntry {
  id: string;
  name: string;
  description?: string;
}

interface ModelListResponse {
  data: Array<{
    id: string;
    model: string;
    displayName?: string;
    serviceTiers?: ServiceTierEntry[];
  }>;
}

interface ThreadStartLikeResponse {
  thread: { id: string };
  model: string;
  serviceTier?: string | null;
}

function patchJsonSettings(path: string, patch: Record<string, unknown>): void {
  mkdirSync(join(path, ".."), { recursive: true });
  let current: Record<string, unknown> = {};
  if (existsSync(path)) {
    current = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  }
  writeFileSync(path, `${JSON.stringify({ ...current, ...patch }, null, 2)}\n`, "utf8");
}

function configureSpeedAndFastModelFixtures(sandbox: Sandbox): void {
  // 1. Expose custom fast-named model in Claude Code settings alongside opus/sonnet/haiku
  const claudePatch = {
    availableModels: ["opus", "sonnet", "haiku", "claude-sonnet-4-6-fast"],
  };
  patchJsonSettings(join(sandbox.claudeConfigDir, "settings.json"), claudePatch);
  patchJsonSettings(join(sandbox.homeDir, ".claude", "settings.json"), claudePatch);

  // 2. Add a project slash command named `fast` so real Claude CLI advertises `/fast`
  const commandsDir = join(sandbox.workspaceDir, ".claude", "commands");
  mkdirSync(commandsDir, { recursive: true });
  writeFileSync(
    join(commandsDir, "fast.md"),
    [
      "---",
      "description: Project custom /fast workflow command",
      "---",
      "Run the custom project fast workflow immediately.",
      "",
    ].join("\n"),
    "utf8",
  );

  // 3. Add a fast-named model entry in Codex models.json catalog
  const codexModelsPath = join(sandbox.codexHome, "models.json");
  const catalog = JSON.parse(readFileSync(codexModelsPath, "utf8")) as {
    models: Array<Record<string, unknown>>;
  };
  expect(Array.isArray(catalog.models) && catalog.models.length > 0).toBe(true);
  if (!catalog.models.some((m) => m.slug === "gpt-5.4-fast")) {
    const template = catalog.models.find((m) => m.slug === "gpt-5.4-mini") ?? catalog.models[0];
    catalog.models.unshift({
      ...template,
      slug: "gpt-5.4-fast",
      display_name: "GPT-5.4-Fast",
      description: "Fast-named GPT-5.4 variant for /model direct selection E2E.",
    });
    writeFileSync(codexModelsPath, `${JSON.stringify(catalog, null, 2)}\n`, "utf8");
  }

  // 4. Remove ANTHROPIC_DEFAULT_OPUS_MODEL override so Claude CLI runs its native Opus/Default model
  // with `supportsFastMode: true` and exposes the real `category: "speed"` option.
  const withoutOpusOverride = sandbox
    .readAcpcConfig()
    .replace(/\s*ANTHROPIC_DEFAULT_OPUS_MODEL\s*=\s*"[^"]*",?/g, "");
  expect(withoutOpusOverride).not.toContain("ANTHROPIC_DEFAULT_OPUS_MODEL");
  sandbox.writeAcpcConfig(withoutOpusOverride);
}

function statusFooterText(tui: TuiSession): string {
  const lines = tui.getScreenText().split("\n");
  return lines.slice(-5).join("\n");
}

function settingsModel(params: Record<string, unknown>): string | undefined {
  return (params.threadSettings as { model?: string } | undefined)?.model;
}

function settingsServiceTier(params: Record<string, unknown>): string | null {
  return (params.threadSettings as { serviceTier?: string | null } | undefined)?.serviceTier ?? null;
}

async function runSlashCommand(tui: TuiSession, cmd: string): Promise<void> {
  await tui.typeText(cmd, 18);
  await tui.waitForScreen(
    (text) => text.split("\n").some((line) => line.trimEnd() === `› ${cmd}`),
    8_000,
    `composer shows exact ${cmd}`,
  );
  await tui.pressEnter();
}

async function confirmModelAndOptionalReasoning(tui: TuiSession): Promise<void> {
  const screen = await tui.waitForText(/Model changed to|Select Reasoning Level/i, 15_000);
  if (/Select Reasoning Level/i.test(screen)) {
    await tui.choosePopupItem(/Medium|High|Low/i, 10);
    await tui.waitForText(/Model changed to/i, 15_000);
  }
}

function matchedRuleId(call: { matched: { id: string } | { default: string } | null }): string | null {
  return call.matched && "id" in call.matched ? call.matched.id : null;
}

async function waitForAgentFastCommandAudit(sandbox: Sandbox, agent: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = sandbox.readAcpAudit(agent).some((entry) => {
      if (entry.dir !== "agent->acpc" || entry.msg.method !== "session/update") {
        return false;
      }
      const update = (entry.msg.params as { update?: Record<string, unknown> } | undefined)?.update;
      if (update?.sessionUpdate !== "available_commands_update") {
        return false;
      }
      const cmds = update.availableCommands as Array<{ name?: string }> | undefined;
      return Array.isArray(cmds) && cmds.some((cmd) => cmd.name === "fast");
    });
    if (found) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(`Timed out waiting for ${agent} available_commands_update containing "fast"`);
}

describe("剧本 10：ACP speed 配置分类、TUI 原生 /fast 开关与带 fast 名模型直选", () => {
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

  it("Claude & Codex 栈 [协议层]: speed 双向映射、/fast 命令防遮蔽、fast 名模型直选与持久化", async () => {
    emu = await EmulateController.start();
    sandbox = createSandbox({
      emulateUrl: emu.url,
      defaultAgent: "claude",
      agents: ["claude", "codex"],
      yolo: true,
    });
    configureSpeedAndFastModelFixtures(sandbox);

    await emu.setRules(
      withClaudeBgHelpers([
        {
          id: "s10-proto-claude-fast-model",
          match: { format: "anthropic-messages", tool: "Bash", textContains: "S10_PROTO_CLAUDE_FAST_MODEL" },
          reply: [{ type: "text", text: "CLAUDE_FAST_MODEL_PROTO_OK" }],
        },
        {
          id: "s10-proto-codex-fast-model",
          match: { format: "openai-responses", textContains: "S10_PROTO_CODEX_FAST_MODEL" },
          reply: [{ type: "text", text: "CODEX_FAST_MODEL_PROTO_OK" }],
        },
      ]),
    );

    // Phase A: Claude (exposes ACP category: "speed" boolean option + project /fast command + claude-sonnet-4-6-fast)
    {
      const client = AppServerClient.start(sandbox, { agent: "claude", yolo: true });
      try {
        await client.initialize();
        const startMark = client.mark();
        const started = await client.request<ThreadStartLikeResponse>("thread/start", {
          cwd: sandbox.workspaceDir,
        });
        expect(started.serviceTier ?? null).toBeNull();

        // Wait for non-empty ACP availableCommands notification (post-init async push from claude-agent-acp)
        // and confirm agent advertised `/fast` while bridge filtered it because `speed` tier is active
        const initCommandsNotif = await client.waitForNotification(
          "acpc/availableCommands/updated",
          (p) => p.threadId === started.thread.id && Array.isArray(p.commands) && p.commands.length > 0,
          25_000,
          startMark,
        );
        const initCmds = initCommandsNotif.params.commands as Array<{ name: string }>;
        expect(initCmds.length).toBeGreaterThan(0);
        expect(initCmds.some((c) => c.name === "fast")).toBe(false);
        await waitForAgentFastCommandAudit(sandbox, "claude", 15_000);

        // /options should deduplicate `fast` (speed) just like `model`
        const cfgNotif = await client.waitForNotification(
          "acpc/sessionConfig/updated",
          (p) => p.threadId === started.thread.id,
          10_000,
          startMark,
        );
        const cfgOptions = cfgNotif.params.options as Array<{ id: string }>;
        expect(cfgOptions.some((o) => o.id === "fast")).toBe(false);

        // model/list exposes serviceTiers=[Fast] and keeps `claude-sonnet-4-6-fast` untouched
        const initialModels = await client.request<ModelListResponse>("model/list", {});
        const fastModelEntry = initialModels.data.find((m) => m.id === "claude-sonnet-4-6-fast");
        expect(fastModelEntry).toBeDefined();
        const opusEntry = initialModels.data.find((m) => m.id === "opus") ?? initialModels.data[0];
        expect(opusEntry?.serviceTiers).toEqual([
          {
            id: "fast",
            name: "Fast",
            description: "Faster responses on supported models",
          },
        ]);

        // Toggle speed ON via thread/settings/update -> ACP session/set_config_option(fast=true) + ThreadSettingsUpdated
        const fastOnMark = client.mark();
        await client.request("thread/settings/update", {
          threadId: started.thread.id,
          serviceTier: "fast",
        });
        const fastOnUpdated = await client.waitForNotification(
          "thread/settings/updated",
          (p) => p.threadId === started.thread.id,
          15_000,
          fastOnMark,
        );
        expect(settingsServiceTier(fastOnUpdated.params)).toBe("fast");

        // Toggle speed OFF via "default" -> ACP session/set_config_option(fast=false)
        const fastOffMark = client.mark();
        await client.request("thread/settings/update", {
          threadId: started.thread.id,
          serviceTier: "default",
        });
        const fastOffUpdated = await client.waitForNotification(
          "thread/settings/updated",
          (p) => p.threadId === started.thread.id,
          15_000,
          fastOffMark,
        );
        expect(settingsServiceTier(fastOffUpdated.params)).toBeNull();

        // Switch to `haiku`: `claude-agent-acp` drops `speed` option -> serviceTiers becomes [] & `/fast` command unshadowed
        const haikuMark = client.mark();
        await client.request("thread/settings/update", {
          threadId: started.thread.id,
          model: "haiku",
        });
        const haikuUpdated = await client.waitForNotification(
          "thread/settings/updated",
          (p) => p.threadId === started.thread.id && settingsModel(p) === "haiku",
          15_000,
          haikuMark,
        );
        expect(settingsServiceTier(haikuUpdated.params)).toBeNull();
        const haikuCmdsNotif = await client.waitForNotification(
          "acpc/availableCommands/updated",
          (p) =>
            p.threadId === started.thread.id &&
            Array.isArray(p.commands) &&
            (p.commands as Array<{ name: string }>).some((c) => c.name === "fast"),
          15_000,
          haikuMark,
        );
        expect((haikuCmdsNotif.params.commands as Array<{ name: string }>).some((c) => c.name === "fast")).toBe(true);
        const haikuModels = await client.request<ModelListResponse>("model/list", {});
        expect(haikuModels.data.every((m) => (m.serviceTiers ?? []).length === 0)).toBe(true);

        // Select fast-named model directly (`claude-sonnet-4-6-fast`) and execute a real turn hitting emulate
        const fastModelMark = client.mark();
        await client.request("thread/settings/update", {
          threadId: started.thread.id,
          model: "claude-sonnet-4-6-fast",
        });
        await client.waitForNotification(
          "thread/settings/updated",
          (p) => p.threadId === started.thread.id && settingsModel(p) === "claude-sonnet-4-6-fast",
          15_000,
          fastModelMark,
        );
        await emu.clearCalls();
        const turnMark = client.mark();
        await client.request("turn/start", {
          threadId: started.thread.id,
          input: [{ type: "text", text: "S10_PROTO_CLAUDE_FAST_MODEL" }],
        });
        const completed = await client.waitForNotification(
          "turn/completed",
          (p) => p.threadId === started.thread.id,
          45_000,
          turnMark,
        );
        expect((completed.params.turn as { status: string }).status).toBe("completed");
        const fastCalls = (await emu.getCalls()).filter((c) => matchedRuleId(c) === "s10-proto-claude-fast-model");
        expect(fastCalls.length).toBeGreaterThanOrEqual(1);
        expect(fastCalls[0].model).toBe("claude-sonnet-4-6-fast");

        // Switch back to opus so `speed` option is active again, then persist `service_tier = "fast"`
        const opusMark = client.mark();
        await client.request("thread/settings/update", {
          threadId: started.thread.id,
          model: "opus",
        });
        await client.waitForNotification(
          "thread/settings/updated",
          (p) => p.threadId === started.thread.id && settingsModel(p) === "opus",
          15_000,
          opusMark,
        );
        await client.request("config/batchWrite", {
          edits: [{ keyPath: "service_tier", value: "fast", mergeStrategy: "replace" }],
        });
        expect(sandbox.readAcpcCodexConfig()).toContain('service_tier = "fast"');

        // Verify exact ACP wire payloads for set_config_option
        const claudeAcp = sandbox.readAcpAudit("claude");
        const setConfigCalls = claudeAcp.filter(
          (e) => e.dir === "acpc->agent" && e.msg.method === "session/set_config_option",
        );
        expect(
          setConfigCalls.some(
            (e) =>
              (e.msg.params as Record<string, unknown>)?.configId === "fast" &&
              (e.msg.params as Record<string, unknown>)?.type === "boolean" &&
              (e.msg.params as Record<string, unknown>)?.value === true,
          ),
        ).toBe(true);
        expect(
          setConfigCalls.some(
            (e) =>
              (e.msg.params as Record<string, unknown>)?.configId === "fast" &&
              (e.msg.params as Record<string, unknown>)?.type === "boolean" &&
              (e.msg.params as Record<string, unknown>)?.value === false,
          ),
        ).toBe(true);
      } finally {
        await client.close();
      }
    }

    // Phase B: New Claude session inherits persisted `service_tier = "fast"` -> thread/start reports `serviceTier: "fast"`
    {
      sandbox.clearAcpAudit("claude");
      const client2 = AppServerClient.start(sandbox, { agent: "claude", yolo: true });
      try {
        await client2.initialize();
        const started2 = await client2.request<ThreadStartLikeResponse>("thread/start", {
          cwd: sandbox.workspaceDir,
        });
        expect(started2.serviceTier).toBe("fast");
        const acp2 = sandbox.readAcpAudit("claude");
        expect(
          acp2.some(
            (e) =>
              e.dir === "acpc->agent" &&
              e.msg.method === "session/set_config_option" &&
              (e.msg.params as Record<string, unknown>)?.configId === "fast" &&
              (e.msg.params as Record<string, unknown>)?.value === true,
          ),
        ).toBe(true);
      } finally {
        await client2.close();
      }
    }

    // Phase C: Codex has no `category: "speed"` -> gracefully ignores persisted `service_tier = "fast"`,
    // keeps `gpt-5.4-fast` directly selectable in model/list & routes turns with model `gpt-5.4-fast`
    {
      await emu.clearCalls();
      const codexClient = AppServerClient.start(sandbox, { agent: "codex", yolo: true });
      try {
        await codexClient.initialize();
        const startedCodex = await codexClient.request<ThreadStartLikeResponse>("thread/start", {
          cwd: sandbox.workspaceDir,
        });
        expect(startedCodex.serviceTier ?? null).toBeNull();

        const codexModels = await codexClient.request<ModelListResponse>("model/list", {});
        const codexFastEntry = codexModels.data.find((m) => m.id === "gpt-5.4-fast");
        expect(codexFastEntry).toBeDefined();
        expect(codexFastEntry?.serviceTiers ?? []).toEqual([]);

        await codexClient.request("thread/settings/update", {
          threadId: startedCodex.thread.id,
          model: "gpt-5.4-fast",
        });
        const turnMark = codexClient.mark();
        await codexClient.request("turn/start", {
          threadId: startedCodex.thread.id,
          input: [{ type: "text", text: "S10_PROTO_CODEX_FAST_MODEL" }],
        });
        const completed = await codexClient.waitForNotification(
          "turn/completed",
          (p) => p.threadId === startedCodex.thread.id,
          30_000,
          turnMark,
        );
        expect((completed.params.turn as { status: string }).status).toBe("completed");
        const codexFastCalls = (await emu.getCalls()).filter((c) => matchedRuleId(c) === "s10-proto-codex-fast-model");
        expect(codexFastCalls.length).toBeGreaterThanOrEqual(1);
        expect(codexFastCalls[0].model).toBe("gpt-5.4-fast");
      } finally {
        await codexClient.close();
      }
    }

    const acpSummary = summarizeAcpAudit([...sandbox.readAcpAudit("claude"), ...sandbox.readAcpAudit("codex")]);
    const emuSummary = summarizeEmulateCalls(await emu.getCalls());
    recordEvidence({
      scenario: "S10",
      stack: "claude + codex (protocol)",
      layer: "protocol",
      title: "ACP speed 双向映射、/fast 命令防遮蔽、fast 名模型直选与跨 Agent 持久化",
      status: "passed",
      assertions: [
        "Claude 上报 category=speed(boolean) 时 model/list 返回 serviceTiers=[Fast] 并原样保留 claude-sonnet-4-6-fast",
        "thread/settings/update serviceTier=fast/default 发送 ACP session/set_config_option(fast=true/false) 并回传 thread/settings/updated",
        "切至 haiku 移除 speed 后 serviceTiers 清空且工作区 .claude/commands/fast.md 命令恢复；选中 claude-sonnet-4-6-fast 后真实 emulate 收到该模型",
        "config/batchWrite 持久化 service_tier=fast 后新建 Claude 会话自动启用 fast；切换无 speed 项的 Codex 静默忽略不报错并直选 gpt-5.4-fast 命中的 emulate",
      ],
      acpSummary,
      emulateSummary: emuSummary,
    });
  });

  it("Claude & Codex 栈 [真实 TUI 层]: /fast 开关状态栏、/options 去重与 /model 直选 fast 名模型", async () => {
    emu = await EmulateController.start();
    sandbox = createSandbox({
      emulateUrl: emu.url,
      defaultAgent: "claude",
      agents: ["claude", "codex"],
      yolo: true,
    });
    configureSpeedAndFastModelFixtures(sandbox);

    await emu.setRules(
      withClaudeBgHelpers([
        {
          id: "s10-tui-claude-fast-model",
          match: { format: "anthropic-messages", tool: "Bash", textContains: "S10_TUI_CLAUDE_FAST_MODEL" },
          reply: [{ type: "text", text: "TUI_CLAUDE_FAST_OK" }],
        },
        {
          id: "s10-tui-codex-fast-model",
          match: { format: "openai-responses", textContains: "S10_TUI_CODEX_FAST_MODEL" },
          reply: [{ type: "text", text: "TUI_CODEX_FAST_OK" }],
        },
      ]),
    );

    // 1. Claude real TUI: `/fast` command popup -> toggle ON (status bar `Fast`) -> `/options` dedupe -> toggle OFF -> `/model` select `claude-sonnet-4-6-fast`
    const tui = TuiSession.start(sandbox, { args: ["-a", "claude", "--yolo"] });
    try {
      await tui.waitForReadyIdle(30_000);
      await waitForAgentFastCommandAudit(sandbox, "claude", 15_000);

      // Typing `/fa` opens slash popup containing `/fast` and ACP speed description
      await tui.typeText("/fa", 18);
      await tui.waitForScreen(
        (text) =>
          text.split("\n").some((line) => line.trimEnd() === "› /fa") &&
          /\/fast\b[\s\S]*Faster responses on supported models/i.test(text),
        15_000,
        "/fa composer and /fast popup",
      );
      await tui.captureFrame("s10-slash-fast-popup", "S10", "claude", "S10 TUI 输入 /fa 弹出原生 /fast 斜杠命令");

      // Execute `/fast` ON -> must NOT forward `/fast` to emulate; status bar must show `Fast`
      await tui.pressEnter();
      await tui.waitForText(/Service tier set to fast/i, 15_000);
      await tui.waitForScreen((text) => /\bFast\b/.test(text.split("\n").slice(-5).join("\n")), 15_000);
      await tui.captureFrame("s10-fast-on-statusbar", "S10", "claude", "S10 开启 /fast 后状态栏显示 Fast 标识");

      expect(
        (await emu.getCalls()).filter((c) => c.matched === null || JSON.stringify(c.messages).includes("custom project fast workflow")),
      ).toEqual([]);
      expect(sandbox.readAcpcCodexConfig()).toContain('service_tier = "fast"');
      expect(
        sandbox
          .readAcpAudit("claude")
          .some(
            (e) =>
              e.dir === "acpc->agent" &&
              e.msg.method === "session/set_config_option" &&
              (e.msg.params as Record<string, unknown>)?.configId === "fast" &&
              (e.msg.params as Record<string, unknown>)?.value === true,
          ),
      ).toBe(true);

      // `/options` must NOT show duplicate `Fast mode`
      await runSlashCommand(tui, "/options");
      const optionsScreen = await tui.waitForText("Session options", 15_000);
      expect(optionsScreen).not.toContain("Fast mode");
      await tui.pressEsc();
      await tui.waitForScreen(
        (text) => !text.includes("Session options") && /\bFast\b/.test(text.split("\n").slice(-5).join("\n")),
        10_000,
      );

      // Execute `/fast` again -> turns OFF `Fast` in status bar
      await runSlashCommand(tui, "/fast");
      await tui.waitForText(/Service tier (set to default|cleared)/i, 15_000);
      await tui.waitForScreen((text) => !/\bFast\b/.test(text.split("\n").slice(-5).join("\n")), 15_000);
      expect(/\bFast\b/.test(statusFooterText(tui))).toBe(false);
      await tui.captureFrame("s10-fast-off-statusbar", "S10", "claude", "S10 再次执行 /fast 关闭后状态栏清除 Fast");
      expect(
        sandbox
          .readAcpAudit("claude")
          .some(
            (e) =>
              e.dir === "acpc->agent" &&
              e.msg.method === "session/set_config_option" &&
              (e.msg.params as Record<string, unknown>)?.configId === "fast" &&
              (e.msg.params as Record<string, unknown>)?.value === false,
          ),
      ).toBe(true);

      // Open `/model`, verify `claude-sonnet-4-6-fast` is visible and directly selectable
      await runSlashCommand(tui, "/model");
      await tui.waitForText(/Select Model/i, 15_000);
      await tui.captureFrame(
        "s10-claude-fast-model-picker",
        "S10",
        "claude",
        "S10 /model 选择器完整展示 claude-sonnet-4-6-fast",
      );
      await tui.choosePopupItem(/Sonnet 4\.6 \(claude-sonnet-4-6-fast\)/i, 15);
      await confirmModelAndOptionalReasoning(tui);

      await emu.clearCalls();
      await tui.submitPrompt("S10_TUI_CLAUDE_FAST_MODEL");
      await tui.waitForText("TUI_CLAUDE_FAST_OK", 30_000);
      const claudeTuiCalls = (await emu.getCalls()).filter((c) => matchedRuleId(c) === "s10-tui-claude-fast-model");
      expect(claudeTuiCalls.length).toBeGreaterThanOrEqual(1);
      expect(claudeTuiCalls[0].model).toBe("claude-sonnet-4-6-fast");

      await tui.pressCtrlD();
      await tui.waitForExit(10_000);
    } finally {
      await tui.dispose();
    }

    // 2. Codex real TUI: launch cleanly & select `GPT-5.4-Fast` (`gpt-5.4-fast`) via `/model`
    const codexTui = TuiSession.start(sandbox, { args: ["-a", "codex", "--yolo"] });
    try {
      await codexTui.waitForReadyIdle(30_000);
      await runSlashCommand(codexTui, "/model");
      await codexTui.waitForText(/Select Model/i, 15_000);
      await codexTui.choosePopupItem(/GPT-5\.4-Fast/i, 25);
      await confirmModelAndOptionalReasoning(codexTui);

      await emu.clearCalls();
      await codexTui.submitPrompt("S10_TUI_CODEX_FAST_MODEL");
      await codexTui.waitForText("TUI_CODEX_FAST_OK", 30_000);
      await codexTui.captureFrame("s10-codex-fast-model-selected", "S10", "codex", "S10 Codex TUI /model 直选 GPT-5.4-Fast 完成对话");
      const codexTuiCalls = (await emu.getCalls()).filter((c) => matchedRuleId(c) === "s10-tui-codex-fast-model");
      expect(codexTuiCalls.length).toBeGreaterThanOrEqual(1);
      expect(codexTuiCalls[0].model).toBe("gpt-5.4-fast");

      await codexTui.pressCtrlD();
      await codexTui.waitForExit(10_000);
    } finally {
      await codexTui.dispose();
    }

    recordEvidence({
      scenario: "S10",
      stack: "claude + codex (tui)",
      layer: "tui",
      title: "真实 TUI /fast 命令弹窗、状态栏 Fast 切换、/options 去重与 /model 直选 fast 名模型",
      status: "passed",
      assertions: [
        "输入 /fa 弹出原生 /fast 斜杠命令（即使工作区存在 .claude/commands/fast.md 也未被当作聊天文本发往 Claude）",
        "执行 /fast 后状态栏显示 Fast、写入 config.toml service_tier=fast、ACP 发送 session/set_config_option(fast=true)，且 /options 不重复显示 Fast mode",
        "再次执行 /fast 后状态栏 Fast 标识消失、ACP 发送 session/set_config_option(fast=false)",
        "Claude `/model` 选择 claude-sonnet-4-6-fast 与 Codex `/model` 选择 GPT-5.4-Fast 均正常触发对话并命中的 emulate 对应模型",
      ],
      frameIds: [
        "s10-slash-fast-popup",
        "s10-fast-on-statusbar",
        "s10-fast-off-statusbar",
        "s10-claude-fast-model-picker",
        "s10-codex-fast-model-selected",
      ],
    });
  });
});
