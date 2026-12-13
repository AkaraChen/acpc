import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertComposerUnlocked,
  assertDiffCountsStyled,
  summarizeAcpAudit,
  summarizeEmulateCalls,
} from "../src/harness/assertions.js";
import { EmulateController, type AiRule } from "../src/harness/emulate-controller.js";
import { recordEvidence } from "../src/harness/evidence.js";
import { AppServerClient } from "../src/harness/protocol-harness.js";
import { withClaudeBgHelpers } from "../src/harness/rules.js";
import { createSandbox, type AcpAuditEntry, type Sandbox } from "../src/harness/sandbox.js";
import { TuiSession } from "../src/harness/tui-harness.js";

const ACP_TAP_SCRIPT = resolve(import.meta.dirname, "../src/harness/acp-tap.mjs");
const PROBE_AGENT_SCRIPT = resolve(import.meta.dirname, "../src/fixtures/acp-rpc-probe-agent.mjs");

function seedCapTargetWorkspace(wsDir: string): { targetPath: string; readSeedPath: string } {
  const srcDir = join(wsDir, "src");
  mkdirSync(srcDir, { recursive: true });
  const targetPath = join(srcDir, "target.ts");
  writeFileSync(
    targetPath,
    [
      "export const FEATURE_NAME = \"caps-v1\";",
      "export const VALUE = 1;",
      "export const STABLE = true;",
      "",
    ].join("\n"),
    "utf8",
  );
  const readSeedPath = join(wsDir, "seed-read.txt");
  writeFileSync(readSeedPath, "line-one\nline-two\nline-three\n", "utf8");
  return { targetPath, readSeedPath };
}

function writeStreamingScript(wsDir: string, prefix: string, delaysMs: [number, number, number]): string {
  const scriptName = `.e2e-stream-${prefix.toLowerCase()}.mjs`;
  const scriptPath = join(wsDir, scriptName);
  const [d1, d2, d3] = delaysMs;
  writeFileSync(
    scriptPath,
    [
      `setTimeout(() => process.stdout.write(${JSON.stringify(`${prefix}_STAGE_1\n`)}), ${d1});`,
      `setTimeout(() => process.stdout.write(${JSON.stringify(`${prefix}_STAGE_2\n`)}), ${d2});`,
      `setTimeout(() => { process.stdout.write(${JSON.stringify(`${prefix}_STAGE_3\n`)}); setTimeout(() => process.exit(0), 150); }, ${d3});`,
      "",
    ].join("\n"),
    "utf8",
  );
  return scriptName;
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let idx = haystack.indexOf(needle);
  while (idx !== -1) {
    count++;
    idx = haystack.indexOf(needle, idx + needle.length);
  }
  return count;
}

function isPidAlive(pid: number): boolean {
  const procStat = `/proc/${pid}/stat`;
  if (!existsSync(procStat)) return false;
  try {
    const stat = readFileSync(procStat, "utf8");
    const rparen = stat.lastIndexOf(")");
    const state = rparen !== -1 ? stat.slice(rparen + 2, rparen + 3) : "";
    return state !== "Z" && state !== "X";
  } catch {
    return false;
  }
}

async function waitForPidGone(pid: number, timeoutMs = 4000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 40));
  }
  return !isPidAlive(pid);
}

function extractInitializeCaps(entries: AcpAuditEntry[]): Record<string, unknown> | undefined {
  const init = entries.find((e) => e.dir === "acpc->agent" && e.msg.method === "initialize");
  const params = init?.msg.params as { clientCapabilities?: Record<string, unknown> } | undefined;
  return params?.clientCapabilities;
}

function extractTerminalMetaEvents(entries: AcpAuditEntry[]): Array<Record<string, unknown>> {
  const metas: Array<Record<string, unknown>> = [];
  for (const e of entries) {
    if (e.dir !== "agent->acpc" || e.msg.method !== "session/update") continue;
    const params = e.msg.params as { update?: { _meta?: Record<string, unknown> } } | undefined;
    const meta = params?.update?._meta;
    if (
      meta &&
      ("terminal_info" in meta ||
        "terminal_output" in meta ||
        "terminal_output_delta" in meta ||
        "terminal_exit" in meta)
    ) {
      metas.push(meta);
    }
  }
  return metas;
}

function claudeSuiteRules(prefix: string, targetPath: string, scriptName: string): AiRule[] {
  const oldContent = 'export const VALUE = 1;';
  const newContent = 'export const VALUE = 2;';

  return [
    {
      id: `${prefix}-stream-done`,
      match: { format: "anthropic-messages", textContains: `${prefix}_STREAM`, tool: "Bash", hasToolResult: true },
      times: 1,
      reply: [{ type: "text", text: `${prefix}_STREAM_DONE` }],
    },
    {
      id: `${prefix}-stream-cmd`,
      match: { format: "anthropic-messages", textContains: `${prefix}_STREAM`, tool: "Bash", hasToolResult: false },
      times: 1,
      reply: [
        {
          type: "tool_call",
          name: "Bash",
          arguments: {
            command: `node ${scriptName}`,
            description: "Run multi-stage streaming command",
          },
        },
      ],
    },
    {
      id: `${prefix}-fail-done`,
      match: { format: "anthropic-messages", textContains: `${prefix}_FAIL`, tool: "Bash", hasToolResult: true },
      times: 1,
      reply: [{ type: "text", text: `${prefix}_FAIL_DONE` }],
    },
    {
      id: `${prefix}-fail-cmd`,
      match: { format: "anthropic-messages", textContains: `${prefix}_FAIL`, tool: "Bash", hasToolResult: false },
      times: 1,
      reply: [
        {
          type: "tool_call",
          name: "Bash",
          arguments: {
            command: `node -e 'process.stderr.write("${prefix}_ERR_STDERR\\n"); process.exit(7);'`,
            description: "Run failing command exit 7",
          },
        },
      ],
    },
    {
      id: `${prefix}-silent-done`,
      match: { format: "anthropic-messages", textContains: `${prefix}_SILENT`, tool: "Bash", hasToolResult: true },
      times: 1,
      reply: [{ type: "text", text: `${prefix}_SILENT_DONE` }],
    },
    {
      id: `${prefix}-silent-cmd`,
      match: { format: "anthropic-messages", textContains: `${prefix}_SILENT`, tool: "Bash", hasToolResult: false },
      times: 1,
      reply: [
        {
          type: "tool_call",
          name: "Bash",
          arguments: {
            command: "true",
            description: "Silent description must never leak",
          },
        },
      ],
    },
    {
      id: `${prefix}-edit-read`,
      match: { format: "anthropic-messages", textContains: `${prefix}_EDIT`, tool: "Edit", hasToolResult: false },
      times: 1,
      reply: [{ type: "tool_call", name: "Read", arguments: { file_path: targetPath } }],
    },
    {
      id: `${prefix}-edit-apply`,
      match: { format: "anthropic-messages", textContains: `${prefix}_EDIT`, tool: "Bash", hasToolResult: true },
      times: 1,
      reply: [
        {
          type: "tool_call",
          name: "Edit",
          arguments: {
            file_path: targetPath,
            old_string: oldContent,
            new_string: newContent,
          },
        },
      ],
    },
    {
      id: `${prefix}-edit-done`,
      match: { format: "anthropic-messages", textContains: `${prefix}_EDIT`, tool: "Edit", hasToolResult: true },
      times: 1,
      reply: [{ type: "text", text: `${prefix}_EDIT_DONE` }],
    },
  ];
}

function codexSuiteRules(prefix: string, scriptName: string): AiRule[] {
  const patchScript = [
    "*** Begin Patch",
    "*** Update File: src/target.ts",
    "@@",
    ' export const FEATURE_NAME = "caps-v1";',
    "-export const VALUE = 1;",
    "+export const VALUE = 2;",
    " export const STABLE = true;",
    "*** End Patch",
  ].join("\n");

  return [
    {
      id: `${prefix}-stream-done`,
      match: { format: "openai-responses", textContains: `${prefix}_STREAM`, hasToolResult: true },
      times: 1,
      timing: { ttftMs: 250 },
      reply: [{ type: "text", text: `${prefix}_STREAM_DONE` }],
    },
    {
      id: `${prefix}-stream-cmd`,
      match: { format: "openai-responses", textContains: `${prefix}_STREAM`, hasToolResult: false },
      times: 1,
      reply: [
        {
          type: "tool_call",
          name: "exec_command",
          arguments: {
            cmd: `node ${scriptName}`,
            yield_time_ms: 15_000,
          },
        },
      ],
    },
    {
      id: `${prefix}-fail-done`,
      match: { format: "openai-responses", textContains: `${prefix}_FAIL`, hasToolResult: true },
      times: 1,
      timing: { ttftMs: 250 },
      reply: [{ type: "text", text: `${prefix}_FAIL_DONE` }],
    },
    {
      id: `${prefix}-fail-cmd`,
      match: { format: "openai-responses", textContains: `${prefix}_FAIL`, hasToolResult: false },
      times: 1,
      reply: [
        {
          type: "tool_call",
          name: "exec_command",
          arguments: {
            cmd: `node -e 'setTimeout(() => { process.stderr.write("${prefix}_ERR_STDERR\\n"); setTimeout(() => process.exit(7), 50); }, 200);'`,
            yield_time_ms: 15_000,
          },
        },
      ],
    },
    {
      id: `${prefix}-silent-done`,
      match: { format: "openai-responses", textContains: `${prefix}_SILENT`, hasToolResult: true },
      times: 1,
      timing: { ttftMs: 250 },
      reply: [{ type: "text", text: `${prefix}_SILENT_DONE` }],
    },
    {
      id: `${prefix}-silent-cmd`,
      match: { format: "openai-responses", textContains: `${prefix}_SILENT`, hasToolResult: false },
      times: 1,
      reply: [
        {
          type: "tool_call",
          name: "exec_command",
          arguments: { cmd: "true" },
        },
      ],
    },
    {
      id: `${prefix}-edit-done`,
      match: { format: "openai-responses", textContains: `${prefix}_EDIT`, hasToolResult: true },
      times: 1,
      timing: { ttftMs: 250 },
      reply: [{ type: "text", text: `${prefix}_EDIT_DONE` }],
    },
    {
      id: `${prefix}-edit-patch`,
      match: { format: "openai-responses", textContains: `${prefix}_EDIT`, hasToolResult: false },
      times: 1,
      reply: [
        {
          type: "tool_call",
          name: "exec_command",
          arguments: {
            cmd: `apply_patch <<'EOF'\n${patchScript}\nEOF`,
          },
        },
      ],
    },
  ];
}

async function runProtocolTurn(client: AppServerClient, threadId: string, prompt: string) {
  const mark = client.mark();
  await client.request("turn/start", {
    threadId,
    input: [{ type: "text", text: prompt }],
  });
  const completed = await client.waitForNotification("turn/completed", (p) => p.threadId === threadId, 60_000, mark);
  const notes = client.notifications.slice(mark);
  const turn = completed.params.turn as { status: string; items: Array<Record<string, unknown>> };
  return { turn, notes };
}

async function waitForTurnSettled(tui: TuiSession, expectedText: string, timeoutMs = 45_000): Promise<string> {
  return tui.waitForScreen(
    (s) => s.includes(expectedText) && !s.includes("esc to interrupt") && s.includes("Ask the agent anything"),
    timeoutMs,
    `${expectedText} settled idle`,
  );
}

async function submitAndWaitSettled(
  tui: TuiSession,
  prompt: string,
  doneText: string,
  timeoutMs = 45_000,
): Promise<string> {
  await tui.waitForReadyIdle(timeoutMs);
  await tui.submitPrompt(prompt);
  await tui.waitForText(doneText, timeoutMs);
  return waitForTurnSettled(tui, doneText, timeoutMs);
}

describe("剧本 11：可开关 fs/* 与 terminal/* 客户端能力（OFF vs ON 双边验证）", () => {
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

  it("Claude 栈 [协议层]: OFF 默认关闭 vs ON (--fs --terminal) 流式增量/退出码/静默命令/Edit Diff", async () => {
    emu = await EmulateController.start();
    sandbox = createSandbox({ emulateUrl: emu.url, defaultAgent: "claude", agents: ["claude"], yolo: true });
    const { targetPath } = seedCapTargetWorkspace(sandbox.workspaceDir);
    const offScript = writeStreamingScript(sandbox.workspaceDir, "S11_CLAUDE_OFF", [100, 450, 800]);
    const onScript = writeStreamingScript(sandbox.workspaceDir, "S11_CLAUDE_ON", [200, 3900, 4800]);
    await emu.setRules(
      withClaudeBgHelpers([
        ...claudeSuiteRules("S11_CLAUDE_OFF", targetPath, offScript),
        ...claudeSuiteRules("S11_CLAUDE_ON", targetPath, onScript),
      ]),
    );

    // --- Mode A: OFF (default) ---
    {
      const client = AppServerClient.start(sandbox, { agent: "claude", yolo: true });
      try {
        await client.initialize();
        const started = await client.request<{ thread: { id: string } }>("thread/start", {
          cwd: sandbox.workspaceDir,
        });
        const threadId = started.thread.id;

        const streamTurn = await runProtocolTurn(client, threadId, "S11_CLAUDE_OFF_STREAM");
        expect(streamTurn.turn.status).toBe("completed");
        const streamCmd = streamTurn.turn.items.find((i) => i.type === "commandExecution") as
          | { aggregatedOutput?: string; status?: string; exitCode?: number }
          | undefined;
        expect(streamCmd).toBeDefined();
        expect(String(streamCmd!.aggregatedOutput)).toContain("S11_CLAUDE_OFF_STAGE_1");
        expect(String(streamCmd!.aggregatedOutput)).toContain("S11_CLAUDE_OFF_STAGE_3");
        expect(String(streamCmd!.aggregatedOutput)).not.toContain("```");

        const failTurn = await runProtocolTurn(client, threadId, "S11_CLAUDE_OFF_FAIL");
        const failCmd = failTurn.turn.items.find((i) => i.type === "commandExecution") as
          | { aggregatedOutput?: string; status?: string; exitCode?: number }
          | undefined;
        expect(failCmd?.status).toBe("failed");
        expect(String(failCmd?.aggregatedOutput)).toContain("S11_CLAUDE_OFF_ERR_STDERR");

        const silentTurn = await runProtocolTurn(client, threadId, "S11_CLAUDE_OFF_SILENT");
        const silentCmd = silentTurn.turn.items.find((i) => i.type === "commandExecution") as
          | { aggregatedOutput?: string }
          | undefined;
        expect(silentCmd?.aggregatedOutput ?? "").toBe("");

        const audit = sandbox.readAcpAudit("claude");
        const caps = extractInitializeCaps(audit);
        expect(caps?.fs).toEqual({ readTextFile: false, writeTextFile: false });
        expect(caps?.terminal).toBe(false);
        expect(caps?._meta).toBeUndefined();
        expect(extractTerminalMetaEvents(audit).length).toBe(0);
      } finally {
        await client.close();
      }
    }

    // --- Mode B: ON (--fs --terminal) ---
    sandbox.clearAcpAudit("claude");
    await emu.clearCalls();
    {
      const client = AppServerClient.start(sandbox, {
        agent: "claude",
        yolo: true,
        extraArgs: ["--fs", "--terminal"],
      });
      try {
        await client.initialize();
        const started = await client.request<{ thread: { id: string } }>("thread/start", {
          cwd: sandbox.workspaceDir,
        });
        const threadId = started.thread.id;

        const streamTurn = await runProtocolTurn(client, threadId, "S11_CLAUDE_ON_STREAM");
        expect(streamTurn.turn.status).toBe("completed");
        const streamDeltas = streamTurn.notes.filter((n) => n.method === "item/commandExecution/outputDelta");
        expect(streamDeltas.length).toBeGreaterThanOrEqual(2);
        const completedIdx = streamTurn.notes.findIndex(
          (n) => n.method === "item/completed" && (n.params.item as { type?: string } | undefined)?.type === "commandExecution",
        );
        const lastDeltaIdx = streamTurn.notes.findLastIndex((n) => n.method === "item/commandExecution/outputDelta");
        expect(lastDeltaIdx).toBeGreaterThan(-1);
        expect(lastDeltaIdx).toBeLessThan(completedIdx);

        const joinedDeltas = streamDeltas.map((d) => String(d.params.delta ?? "")).join("");
        const streamCmd = streamTurn.turn.items.find((i) => i.type === "commandExecution") as
          | { aggregatedOutput?: string; status?: string; exitCode?: number }
          | undefined;
        expect(streamCmd).toBeDefined();
        const out = String(streamCmd!.aggregatedOutput ?? "");
        for (const marker of ["S11_CLAUDE_ON_STAGE_1", "S11_CLAUDE_ON_STAGE_2", "S11_CLAUDE_ON_STAGE_3"]) {
          expect(countOccurrences(out, marker)).toBe(1);
          expect(countOccurrences(joinedDeltas, marker)).toBe(1);
        }
        expect(out).not.toContain("```");

        const failTurn = await runProtocolTurn(client, threadId, "S11_CLAUDE_ON_FAIL");
        const failCmd = failTurn.turn.items.find((i) => i.type === "commandExecution") as
          | { aggregatedOutput?: string; status?: string; exitCode?: number }
          | undefined;
        expect(failCmd?.status).toBe("failed");
        expect(failCmd?.exitCode).toBe(7);
        expect(String(failCmd?.aggregatedOutput)).toContain("S11_CLAUDE_ON_ERR_STDERR");
        expect(String(failCmd?.aggregatedOutput)).not.toContain("```");

        const silentTurn = await runProtocolTurn(client, threadId, "S11_CLAUDE_ON_SILENT");
        const silentCmd = silentTurn.turn.items.find((i) => i.type === "commandExecution") as
          | { aggregatedOutput?: string }
          | undefined;
        expect(silentCmd?.aggregatedOutput ?? "").toBe("");

        const editTurn = await runProtocolTurn(client, threadId, "S11_CLAUDE_ON_EDIT");
        const fileItem = editTurn.turn.items.find((i) => i.type === "fileChange") as
          | { status?: string; changes?: Array<{ diff: string }> }
          | undefined;
        expect(fileItem?.status).toBe("completed");
        expect(fileItem?.changes?.[0]?.diff).toContain("-export const VALUE = 1;");
        expect(fileItem?.changes?.[0]?.diff).toContain("+export const VALUE = 2;");
        expect(readFileSync(targetPath, "utf8")).toContain("export const VALUE = 2;");

        const audit = sandbox.readAcpAudit("claude");
        const caps = extractInitializeCaps(audit);
        expect(caps?.fs).toEqual({ readTextFile: true, writeTextFile: true });
        expect(caps?.terminal).toBe(true);
        expect(caps?._meta).toEqual({ terminal_output: true, terminal_output_delta: true });

        const metaEvents = extractTerminalMetaEvents(audit);
        expect(metaEvents.some((m) => "terminal_info" in m)).toBe(true);
        expect(metaEvents.some((m) => "terminal_output_delta" in m)).toBe(true);

        recordEvidence({
          scenario: "S11",
          stack: "claude (anthropic-messages)",
          layer: "protocol",
          title: "Claude ACP OFF vs ON 能力开关、_meta.terminal_output_delta 实时流式、exit 7、静默与 Edit Diff",
          status: "passed",
          assertions: [
            "OFF 模式 clientCapabilities 全 false 且无 _meta.terminal_output*，agent 不下发流式增量",
            "ON 模式声明 fs + terminal + _meta.terminal_output_delta，流式输出无重复/无围栏、exit 7 精确、Edit Diff 正常",
          ],
          emulateSummary: summarizeEmulateCalls(await emu.getCalls()),
          acpSummary: summarizeAcpAudit(audit),
        });
      } finally {
        await client.close();
      }
    }
  }, 150_000);

  it("Codex 栈 [协议层]: OFF 默认关闭 vs ON (config.toml) 流式 _meta.terminal_output/退出码 7/静默/Diff", async () => {
    emu = await EmulateController.start();
    sandbox = createSandbox({ emulateUrl: emu.url, defaultAgent: "codex", agents: ["codex"], yolo: true });
    const { targetPath } = seedCapTargetWorkspace(sandbox.workspaceDir);
    const codexOffScript = writeStreamingScript(sandbox.workspaceDir, "S11_CODEX_OFF", [250, 850, 1450]);
    const codexOnScript = writeStreamingScript(sandbox.workspaceDir, "S11_CODEX_ON", [250, 850, 1450]);
    await emu.setRules([
      ...codexSuiteRules("S11_CODEX_OFF", codexOffScript),
      ...codexSuiteRules("S11_CODEX_ON", codexOnScript),
    ]);

    // --- Mode A: OFF (default) ---
    {
      const client = AppServerClient.start(sandbox, { agent: "codex", yolo: true });
      try {
        await client.initialize();
        const started = await client.request<{ thread: { id: string } }>("thread/start", {
          cwd: sandbox.workspaceDir,
        });
        const threadId = started.thread.id;

        const streamTurn = await runProtocolTurn(client, threadId, "S11_CODEX_OFF_STREAM");
        const streamCmd = streamTurn.turn.items.find((i) => i.type === "commandExecution") as
          | { aggregatedOutput?: string }
          | undefined;
        expect(String(streamCmd?.aggregatedOutput)).toContain("S11_CODEX_OFF_STAGE_1");
        expect(String(streamCmd?.aggregatedOutput)).toContain("S11_CODEX_OFF_STAGE_3");

        const failTurn = await runProtocolTurn(client, threadId, "S11_CODEX_OFF_FAIL");
        const failCmd = failTurn.turn.items.find((i) => i.type === "commandExecution") as
          | { aggregatedOutput?: string; status?: string; exitCode?: number }
          | undefined;
        expect(failCmd?.status).toBe("failed");
        expect(String(failCmd?.aggregatedOutput)).toContain("S11_CODEX_OFF_ERR_STDERR");

        const audit = sandbox.readAcpAudit("codex");
        const caps = extractInitializeCaps(audit);
        expect(caps?.fs).toEqual({ readTextFile: false, writeTextFile: false });
        expect(caps?.terminal).toBe(false);
        expect(caps?._meta).toBeUndefined();
        expect(extractTerminalMetaEvents(audit).length).toBe(0);
      } finally {
        await client.close();
      }
    }

    // --- Mode B: ON (configured via config.toml) ---
    const emuUrl = emu.url;
    sandbox.cleanup();
    sandbox = createSandbox({
      emulateUrl: emuUrl,
      defaultAgent: "codex",
      agents: ["codex"],
      yolo: true,
      fs: true,
      terminal: true,
    });
    const onFiles = seedCapTargetWorkspace(sandbox.workspaceDir);
    writeStreamingScript(sandbox.workspaceDir, "S11_CODEX_ON", [250, 850, 1450]);
    await emu.clearCalls();
    {
      const client = AppServerClient.start(sandbox, { agent: "codex", yolo: true });
      try {
        await client.initialize();
        const started = await client.request<{ thread: { id: string } }>("thread/start", {
          cwd: sandbox.workspaceDir,
        });
        const threadId = started.thread.id;

        const streamTurn = await runProtocolTurn(client, threadId, "S11_CODEX_ON_STREAM");
        expect(streamTurn.turn.status).toBe("completed");
        const streamDeltas = streamTurn.notes.filter((n) => n.method === "item/commandExecution/outputDelta");
        expect(streamDeltas.length).toBeGreaterThanOrEqual(2);
        const completedIdx = streamTurn.notes.findIndex(
          (n) => n.method === "item/completed" && (n.params.item as { type?: string } | undefined)?.type === "commandExecution",
        );
        const lastDeltaIdx = streamTurn.notes.findLastIndex((n) => n.method === "item/commandExecution/outputDelta");
        expect(lastDeltaIdx).toBeGreaterThan(-1);
        expect(lastDeltaIdx).toBeLessThan(completedIdx);

        const streamCmd = streamTurn.turn.items.find((i) => i.type === "commandExecution") as
          | { aggregatedOutput?: string }
          | undefined;
        const out = String(streamCmd?.aggregatedOutput ?? "");
        const joinedDeltas = streamDeltas.map((d) => String(d.params.delta ?? "")).join("");
        for (const marker of ["S11_CODEX_ON_STAGE_1", "S11_CODEX_ON_STAGE_2", "S11_CODEX_ON_STAGE_3"]) {
          expect(countOccurrences(out, marker)).toBe(1);
          expect(countOccurrences(joinedDeltas, marker)).toBe(1);
        }
        expect(out).not.toContain("```");

        const failTurn = await runProtocolTurn(client, threadId, "S11_CODEX_ON_FAIL");
        const failCmd = failTurn.turn.items.find((i) => i.type === "commandExecution") as
          | { aggregatedOutput?: string; status?: string; exitCode?: number }
          | undefined;
        expect(failCmd?.status).toBe("failed");
        expect(failCmd?.exitCode).toBe(7);
        expect(String(failCmd?.aggregatedOutput)).toContain("S11_CODEX_ON_ERR_STDERR");
        expect(String(failCmd?.aggregatedOutput)).not.toContain("```");

        const silentTurn = await runProtocolTurn(client, threadId, "S11_CODEX_ON_SILENT");
        const silentCmd = silentTurn.turn.items.find((i) => i.type === "commandExecution") as
          | { aggregatedOutput?: string }
          | undefined;
        expect(silentCmd?.aggregatedOutput ?? "").toBe("");

        const editTurn = await runProtocolTurn(client, threadId, "S11_CODEX_ON_EDIT");
        const fileItem = editTurn.turn.items.find((i) => i.type === "fileChange") as
          | { status?: string; changes?: Array<{ diff: string }> }
          | undefined;
        expect(fileItem?.status).toBe("completed");
        expect(fileItem?.changes?.[0]?.diff).toContain("-export const VALUE = 1;");
        expect(fileItem?.changes?.[0]?.diff).toContain("+export const VALUE = 2;");
        expect(readFileSync(onFiles.targetPath, "utf8")).toContain("export const VALUE = 2;");

        const audit = sandbox.readAcpAudit("codex");
        const caps = extractInitializeCaps(audit);
        expect(caps?.fs).toEqual({ readTextFile: true, writeTextFile: true });
        expect(caps?.terminal).toBe(true);
        expect(caps?._meta).toEqual({ terminal_output: true, terminal_output_delta: true });

        const metaEvents = extractTerminalMetaEvents(audit);
        expect(metaEvents.some((m) => "terminal_info" in m)).toBe(true);
        expect(metaEvents.some((m) => "terminal_output" in m)).toBe(true);
        expect(metaEvents.some((m) => "terminal_exit" in m)).toBe(true);

        recordEvidence({
          scenario: "S11",
          stack: "codex (openai-responses)",
          layer: "protocol",
          title: "Codex ACP OFF vs ON config.toml 开关、_meta.terminal_output/exit 7 与 Diff",
          status: "passed",
          assertions: [
            "OFF 模式无 _meta.terminal_output 帧",
            "config.toml 开启后实时转发 _meta.terminal_output 增量（无重复、无围栏）、exit_code 7 与 Diff 准确",
          ],
          emulateSummary: summarizeEmulateCalls(await emu.getCalls()),
          acpSummary: summarizeAcpAudit(audit),
        });
      } finally {
        await client.close();
      }
    }
  }, 150_000);

  it("双边配置与 /agent 切换 [协议层]: [[agents]] 细粒度覆盖与 --no-fs/--no-terminal 优先级", async () => {
    emu = await EmulateController.start();
    sandbox = createSandbox({
      emulateUrl: emu.url,
      defaultAgent: "claude",
      agents: ["claude", "codex"],
      yolo: true,
      fs: true,
      terminal: true,
      claudeFs: false,
      claudeTerminal: false,
      codexFs: { read_text_file: true, write_text_file: false },
      codexTerminal: true,
    });

    await emu.setRules(
      withClaudeBgHelpers([
        {
          id: "s11-switch-claude",
          match: { format: "anthropic-messages", textContains: "S11_AGENT_PING" },
          reply: [{ type: "text", text: "CLAUDE_PING_OK" }],
        },
        {
          id: "s11-switch-codex",
          match: { format: "openai-responses", textContains: "S11_AGENT_PING" },
          reply: [{ type: "text", text: "CODEX_PING_OK" }],
        },
      ]),
    );

    // 1. Per-agent config across /agent switch
    {
      const client = AppServerClient.start(sandbox, { agent: "claude", yolo: true });
      try {
        await client.initialize();
        const t1 = await client.request<{ thread: { id: string } }>("thread/start", { cwd: sandbox.workspaceDir });
        await runProtocolTurn(client, t1.thread.id, "S11_AGENT_PING");
        const claudeCaps = extractInitializeCaps(sandbox.readAcpAudit("claude"));
        expect(claudeCaps?.fs).toEqual({ readTextFile: false, writeTextFile: false });
        expect(claudeCaps?.terminal).toBe(false);
        expect(claudeCaps?._meta).toBeUndefined();

        const updMark = client.mark();
        await client.request("acpc/agent/select", { slug: "codex" });
        await client.waitForNotification("acpc/agents/updated", (p) => p.current === "codex", 15_000, updMark);
        const t2 = await client.request<{ thread: { id: string } }>("thread/start", {
          cwd: sandbox.workspaceDir,
          modelProvider: "codex",
        });
        await runProtocolTurn(client, t2.thread.id, "S11_AGENT_PING");

        const codexCaps = extractInitializeCaps(sandbox.readAcpAudit("codex"));
        expect(codexCaps?.fs).toEqual({ readTextFile: true, writeTextFile: false });
        expect(codexCaps?.terminal).toBe(true);
        expect(codexCaps?._meta).toEqual({ terminal_output: true, terminal_output_delta: true });
      } finally {
        await client.close();
      }
    }

    // 2. CLI --no-fs --no-terminal overrides config.toml `fs = true, terminal = true`
    sandbox.clearAcpAudit("codex");
    {
      const client = AppServerClient.start(sandbox, {
        agent: "codex",
        yolo: true,
        extraArgs: ["--no-fs", "--no-terminal"],
      });
      try {
        await client.initialize();
        const started = await client.request<{ thread: { id: string } }>("thread/start", {
          cwd: sandbox.workspaceDir,
        });
        await runProtocolTurn(client, started.thread.id, "S11_AGENT_PING");
        const caps = extractInitializeCaps(sandbox.readAcpAudit("codex"));
        expect(caps?.fs).toEqual({ readTextFile: false, writeTextFile: false });
        expect(caps?.terminal).toBe(false);
        expect(caps?._meta).toBeUndefined();
      } finally {
        await client.close();
      }
    }
  }, 120_000);

  it("Claude 栈 [真实 TUI 层 120x40]: OFF vs ON 实时流式上屏、exit 7、静默与 +1 -1 Diff", async () => {
    emu = await EmulateController.start();
    sandbox = createSandbox({ emulateUrl: emu.url, defaultAgent: "claude", agents: ["claude"], yolo: true });
    const files = seedCapTargetWorkspace(sandbox.workspaceDir);
    const ctuiOffScript = writeStreamingScript(sandbox.workspaceDir, "S11_CTUI_OFF", [100, 450, 800]);
    const ctuiOnScript = writeStreamingScript(sandbox.workspaceDir, "S11_CTUI_ON", [200, 3900, 4800]);
    await emu.setRules(
      withClaudeBgHelpers([
        ...claudeSuiteRules("S11_CTUI_OFF", files.targetPath, ctuiOffScript),
        ...claudeSuiteRules("S11_CTUI_ON", files.targetPath, ctuiOnScript),
      ]),
    );

    // --- TUI OFF (default) ---
    {
      const tui = TuiSession.start(sandbox, { args: ["--yolo", "-a", "claude"] });
      try {
        await tui.waitForReadyIdle(45_000);
        await submitAndWaitSettled(tui, "S11_CTUI_OFF_STREAM", "S11_CTUI_OFF_STREAM_DONE");
        await submitAndWaitSettled(tui, "S11_CTUI_OFF_FAIL", "S11_CTUI_OFF_FAIL_DONE");
        await submitAndWaitSettled(tui, "S11_CTUI_OFF_SILENT", "S11_CTUI_OFF_SILENT_DONE");
        const hist = tui.getHistoryText();
        expect(hist).toContain("S11_CTUI_OFF_STAGE_1");
        expect(hist).toContain("S11_CTUI_OFF_ERR_STDERR");
        expect(hist).not.toContain("Silent description must never leak");
        expect(hist).not.toContain("```");
        const caps = extractInitializeCaps(sandbox.readAcpAudit("claude"));
        expect(caps?.terminal).toBe(false);
        await tui.captureFrame("s11-claude-tui-off", "S11", "claude", "S11 Claude TUI OFF 模式结果");
        await tui.pressCtrlD();
        await tui.waitForExit(10_000);
      } finally {
        await tui.dispose();
      }
    }

    // --- TUI ON (--fs --terminal) ---
    sandbox.clearAcpAudit("claude");
    {
      const tui = TuiSession.start(sandbox, {
        args: ["--yolo", "--fs", "--terminal", "-a", "claude"],
      });
      try {
        await tui.waitForReadyIdle(45_000);
        await tui.submitPrompt("S11_CTUI_ON_STREAM");
        // Verify mid-flight streaming updates render in 120x40 TUI before completion!
        const midScreen = await tui.waitForText("S11_CTUI_ON_STAGE_1", 30_000);
        expect(midScreen).not.toContain("S11_CTUI_ON_STAGE_3");
        expect(midScreen).not.toContain("S11_CTUI_ON_STREAM_DONE");
        await tui.captureFrame("s11-claude-tui-on-midstream", "S11", "claude", "S11 Claude TUI ON 实时流式输出中");

        const streamScreen = await waitForTurnSettled(tui, "S11_CTUI_ON_STREAM_DONE", 30_000);
        expect(countOccurrences(streamScreen, "S11_CTUI_ON_STAGE_1")).toBe(1);
        expect(countOccurrences(streamScreen, "S11_CTUI_ON_STAGE_2")).toBe(1);
        expect(countOccurrences(streamScreen, "S11_CTUI_ON_STAGE_3")).toBe(1);
        expect(streamScreen).not.toContain("```");

        const failScreen = await submitAndWaitSettled(tui, "S11_CTUI_ON_FAIL", "S11_CTUI_ON_FAIL_DONE", 30_000);
        expect(failScreen).toContain("S11_CTUI_ON_ERR_STDERR");
        expect(failScreen).toContain("Exited (status 7)");

        const silentScreen = await submitAndWaitSettled(tui, "S11_CTUI_ON_SILENT", "S11_CTUI_ON_SILENT_DONE", 30_000);
        expect(silentScreen).toContain("(no output)");
        expect(silentScreen).not.toContain("Silent description must never leak");

        await submitAndWaitSettled(tui, "S11_CTUI_ON_EDIT", "S11_CTUI_ON_EDIT_DONE", 30_000);
        expect(tui.getHistoryText()).not.toContain("```");
        assertDiffCountsStyled(tui, "+1", "-1");
        assertComposerUnlocked(tui);

        const caps = extractInitializeCaps(sandbox.readAcpAudit("claude"));
        expect(caps?.fs).toEqual({ readTextFile: true, writeTextFile: true });
        expect(caps?.terminal).toBe(true);
        expect(caps?._meta).toEqual({ terminal_output: true, terminal_output_delta: true });

        await tui.captureFrame("s11-claude-tui-on-final", "S11", "claude", "S11 Claude TUI ON 终态含失败/Diff");
        recordEvidence({
          scenario: "S11",
          stack: "claude (anthropic-messages)",
          layer: "tui",
          title: "Claude 真实 120x40 TUI OFF vs ON 实时流式/exit 7/静默/+1 -1 Diff",
          status: "passed",
          assertions: [
            "ON 模式在命令尚未结束时实时上屏 STAGE_1",
            "全历史中流式行无重复、无围栏残留、exit 7 失败态与 +1 -1 Diff 着色清晰",
          ],
          frameIds: ["s11-claude-tui-off", "s11-claude-tui-on-midstream", "s11-claude-tui-on-final"],
        });

        await tui.pressCtrlD();
        await tui.waitForExit(10_000);
      } finally {
        await tui.dispose();
      }
    }
  }, 180_000);

  it("Codex 栈 [真实 TUI 层 120x40]: OFF vs ON 实时流式上屏、exit 7、静默与 +1 -1 Diff", async () => {
    emu = await EmulateController.start();
    sandbox = createSandbox({ emulateUrl: emu.url, defaultAgent: "codex", agents: ["codex"], yolo: true });
    seedCapTargetWorkspace(sandbox.workspaceDir);
    const xtuiOffScript = writeStreamingScript(sandbox.workspaceDir, "S11_XTUI_OFF", [250, 850, 1450]);
    const xtuiOnScript = writeStreamingScript(sandbox.workspaceDir, "S11_XTUI_ON", [250, 850, 1450]);
    await emu.setRules([
      ...codexSuiteRules("S11_XTUI_OFF", xtuiOffScript),
      ...codexSuiteRules("S11_XTUI_ON", xtuiOnScript),
    ]);

    // --- TUI OFF (default) ---
    {
      const tui = TuiSession.start(sandbox, { args: ["--yolo", "-a", "codex"] });
      try {
        await tui.waitForReadyIdle(45_000);
        await submitAndWaitSettled(tui, "S11_XTUI_OFF_STREAM", "S11_XTUI_OFF_STREAM_DONE");
        await submitAndWaitSettled(tui, "S11_XTUI_OFF_FAIL", "S11_XTUI_OFF_FAIL_DONE");
        const hist = tui.getHistoryText();
        expect(hist).toContain("S11_XTUI_OFF_STAGE_1");
        expect(hist).toContain("S11_XTUI_OFF_ERR_STDERR");
        expect(hist).not.toContain("```");
        const caps = extractInitializeCaps(sandbox.readAcpAudit("codex"));
        expect(caps?.terminal).toBe(false);
        await tui.captureFrame("s11-codex-tui-off", "S11", "codex", "S11 Codex TUI OFF 模式结果");
        await tui.pressCtrlD();
        await tui.waitForExit(10_000);
      } finally {
        await tui.dispose();
      }
    }

    // --- TUI ON (--fs --terminal) ---
    sandbox.clearAcpAudit("codex");
    {
      const tui = TuiSession.start(sandbox, {
        args: ["--yolo", "--fs", "--terminal", "-a", "codex"],
      });
      try {
        await tui.waitForReadyIdle(45_000);
        await tui.submitPrompt("S11_XTUI_ON_STREAM");
        const midScreen = await tui.waitForText("S11_XTUI_ON_STAGE_1", 30_000);
        expect(midScreen).not.toContain("S11_XTUI_ON_STAGE_3");
        expect(midScreen).not.toContain("S11_XTUI_ON_STREAM_DONE");
        await tui.captureFrame("s11-codex-tui-on-midstream", "S11", "codex", "S11 Codex TUI ON 实时流式输出中");

        const streamScreen = await waitForTurnSettled(tui, "S11_XTUI_ON_STREAM_DONE", 30_000);
        expect(countOccurrences(streamScreen, "S11_XTUI_ON_STAGE_1")).toBe(1);
        expect(countOccurrences(streamScreen, "S11_XTUI_ON_STAGE_2")).toBe(1);
        expect(countOccurrences(streamScreen, "S11_XTUI_ON_STAGE_3")).toBe(1);
        expect(streamScreen).not.toContain("```");

        const failScreen = await submitAndWaitSettled(tui, "S11_XTUI_ON_FAIL", "S11_XTUI_ON_FAIL_DONE", 30_000);
        expect(failScreen).toContain("S11_XTUI_ON_ERR_STDERR");
        expect(failScreen).toContain("Exited (status 7)");

        const silentScreen = await submitAndWaitSettled(tui, "S11_XTUI_ON_SILENT", "S11_XTUI_ON_SILENT_DONE", 30_000);
        expect(silentScreen).toContain("(no output)");

        await submitAndWaitSettled(tui, "S11_XTUI_ON_EDIT", "S11_XTUI_ON_EDIT_DONE", 30_000);
        expect(tui.getHistoryText()).not.toContain("```");
        assertDiffCountsStyled(tui, "+1", "-1");
        assertComposerUnlocked(tui);

        const caps = extractInitializeCaps(sandbox.readAcpAudit("codex"));
        expect(caps?.fs).toEqual({ readTextFile: true, writeTextFile: true });
        expect(caps?.terminal).toBe(true);
        expect(caps?._meta).toEqual({ terminal_output: true, terminal_output_delta: true });

        await tui.captureFrame("s11-codex-tui-on-final", "S11", "codex", "S11 Codex TUI ON 终态含失败/Diff");
        recordEvidence({
          scenario: "S11",
          stack: "codex (openai-responses)",
          layer: "tui",
          title: "Codex 真实 120x40 TUI OFF vs ON 实时流式/exit 7/静默/+1 -1 Diff",
          status: "passed",
          assertions: [
            "ON 模式实时上屏 STAGE_1 且终态无重复输出、无围栏、exit 7 与 +1 -1 Diff 正常",
          ],
          frameIds: ["s11-codex-tui-off", "s11-codex-tui-on-midstream", "s11-codex-tui-on-final"],
        });

        await tui.pressCtrlD();
        await tui.waitForExit(10_000);
      } finally {
        await tui.dispose();
      }
    }
  }, 180_000);

  it("真实 acpc 二进制 7-RPC 直测: OFF -32601、细粒度 fs、UTF-8 字节截断、kill/release、TUI 流式与断连进程组零残留", async () => {
    chmodSync(PROBE_AGENT_SCRIPT, 0o755);
    sandbox = createSandbox({ skipConfigWrite: true });
    const { readSeedPath } = seedCapTargetWorkspace(sandbox.workspaceDir);
    const probeAudit = join(sandbox.auditDir, "acp-probe.jsonl");
    const blockedPath = join(sandbox.workspaceDir, "blocked-write.txt");
    const writeOnlyPath = join(sandbox.workspaceDir, "written-only.txt");

    function writeProbeConfig(fsCfg?: string, terminalCfg?: boolean) {
      const lines = [
        'agent = "probe"',
        "yolo = true",
        fsCfg ? `fs = ${fsCfg}` : "",
        terminalCfg !== undefined ? `terminal = ${terminalCfg}` : "",
        "",
        "[[agents]]",
        'slug = "probe"',
        'name = "Probe"',
        'command = "node"',
        `args = ${JSON.stringify([ACP_TAP_SCRIPT, "--agent", "probe", "--audit", probeAudit, "--target", PROBE_AGENT_SCRIPT])}`,
      ].filter((l) => l !== "");
      sandbox!.writeAcpcConfig(lines.join("\n") + "\n");
    }

    function parseProbeResult(turn: { status?: string; error?: unknown; items: Array<Record<string, unknown>> }) {
      const text = turn.items
        .filter((i) => i.type === "agentMessage")
        .map((i) => String(i.text ?? ""))
        .join("");
      const match = /<probe-result>([\s\S]+?)<\/probe-result>/.exec(text);
      expect(
        match,
        `missing probe-result in: ${text} (status=${turn.status}, error=${JSON.stringify(turn.error)})`,
      ).not.toBeNull();
      return JSON.parse(match![1]);
    }

    // 1. Default OFF -> all 7 RPCs rejected with -32601
    writeProbeConfig();
    {
      const client = AppServerClient.start(sandbox, { agent: "probe", yolo: true });
      try {
        await client.initialize();
        const t = await client.request<{ thread: { id: string } }>("thread/start", { cwd: sandbox.workspaceDir });
        const { turn } = await runProtocolTurn(
          client,
          t.thread.id,
          `PROBE_DISABLED ${readSeedPath} ${sandbox.workspaceDir}`,
        );
        const res = parseProbeResult(turn);
        expect(res.mode).toBe("disabled");
        for (const key of Object.keys(res.calls)) {
          expect(res.calls[key].code).toBe(-32601);
        }
      } finally {
        await client.close();
      }
    }

    // 2. Granular FsOptions ({ read_text_file = true, write_text_file = false } & inverse)
    writeProbeConfig("{ read_text_file = true, write_text_file = false }", false);
    {
      const client = AppServerClient.start(sandbox, { agent: "probe", yolo: true });
      try {
        await client.initialize();
        const t = await client.request<{ thread: { id: string } }>("thread/start", { cwd: sandbox.workspaceDir });
        const { turn } = await runProtocolTurn(
          client,
          t.thread.id,
          `PROBE_READ_ONLY_FS ${readSeedPath} ${blockedPath}`,
        );
        const res = parseProbeResult(turn);
        expect(res.readContent).toContain("line-one");
        expect(res.writeCode).toBe(-32601);
        expect(res.termCode).toBe(-32601);
        expect(existsSync(blockedPath)).toBe(false);
      } finally {
        await client.close();
      }
    }

    writeProbeConfig("{ read_text_file = false, write_text_file = true }", false);
    {
      const client = AppServerClient.start(sandbox, { agent: "probe", yolo: true });
      try {
        await client.initialize();
        const t = await client.request<{ thread: { id: string } }>("thread/start", { cwd: sandbox.workspaceDir });
        const { turn } = await runProtocolTurn(
          client,
          t.thread.id,
          `PROBE_WRITE_ONLY_FS ${writeOnlyPath} ${readSeedPath}`,
        );
        const res = parseProbeResult(turn);
        expect(res.readCode).toBe(-32601);
        expect(readFileSync(writeOnlyPath, "utf8")).toBe("written-only\n");
      } finally {
        await client.close();
      }
    }

    // 3. Full ON via CLI (--fs --terminal) -> all 7 RPCs + UTF-8 truncation + ToolCallContent::Terminal + kill/release
    writeProbeConfig("false", false);
    {
      const client = AppServerClient.start(sandbox, {
        agent: "probe",
        yolo: true,
        extraArgs: ["--fs", "--terminal"],
      });
      try {
        await client.initialize();
        const t = await client.request<{ thread: { id: string } }>("thread/start", { cwd: sandbox.workspaceDir });
        const { turn, notes } = await runProtocolTurn(client, t.thread.id, `PROBE_FULL_RPC ${sandbox.workspaceDir}`);
        const res = parseProbeResult(turn);
        expect(res.mode).toBe("full_rpc");
        expect(res.lineZeroCode).toBe(-32602);
        expect(res.missingFileCode).toBe(-32002);
        expect(res.truncOut.output).toBe("界ABC");
        expect(res.truncOut.truncated).toBe(true);
        expect(res.streamExit.exitCode).toBe(9);
        expect(res.afterReleaseCode).toBe(-32002);

        const deltas = notes.filter((n) => n.method === "item/commandExecution/outputDelta");
        const joined = deltas.map((d) => String(d.params.delta ?? "")).join("");
        expect(joined).toContain("PROBE_STAGE_1");
        expect(joined).toContain("PROBE_STAGE_2");
        expect(joined).toContain("PROBE_ERR_9");

        const cmdItem = turn.items.find((i) => i.type === "commandExecution") as
          | { exitCode?: number; status?: string; aggregatedOutput?: string }
          | undefined;
        expect(cmdItem?.status).toBe("failed");
        expect(cmdItem?.exitCode).toBe(9);
        expect(String(cmdItem?.aggregatedOutput)).toContain("PROBE_ERR_9");
      } finally {
        await client.close();
      }
    }

    // 4. Real 120x40 TUI rendering of ToolCallContent::Terminal live RPCs
    {
      const tui = TuiSession.start(sandbox, { args: ["--yolo", "--fs", "--terminal", "-a", "probe"] });
      try {
        await tui.waitForReadyIdle(30_000);
        await tui.submitPrompt(`PROBE_FULL_RPC ${sandbox.workspaceDir}`);
        await tui.waitForText("full_rpc", 30_000);
        await tui.waitForReadyIdle(10_000);
        const hist = tui.getHistoryText();
        expect(hist).toContain("PROBE_STAGE_1");
        expect(hist).toContain("PROBE_ERR_9");
        expect(hist).toContain("Exited (status 9)");
        assertComposerUnlocked(tui);
        await tui.captureFrame("s11-probe-tui-on", "S11", "probe", "S11 7-RPC Probe 真实 TUI 渲染");
        await tui.pressCtrlD();
        await tui.waitForExit(10_000);
      } finally {
        await tui.dispose();
      }
    }

    // 5. Connection close orphan cleanup: leader + grandchild must both be reaped
    const pidFile = join(sandbox.workspaceDir, "orphan-pids.json");
    {
      const client = AppServerClient.start(sandbox, {
        agent: "probe",
        yolo: true,
        extraArgs: ["--fs", "--terminal"],
      });
      await client.initialize();
      const t = await client.request<{ thread: { id: string } }>("thread/start", { cwd: sandbox.workspaceDir });
      const { turn } = await runProtocolTurn(
        client,
        t.thread.id,
        `PROBE_ORPHAN_SPAWN ${pidFile} ${sandbox.workspaceDir}`,
      );
      const res = parseProbeResult(turn);
      const pid = Number(res.pid);
      const childPid = Number(res.childPid);
      expect(isPidAlive(pid)).toBe(true);
      expect(isPidAlive(childPid)).toBe(true);

      await client.close();

      expect(await waitForPidGone(pid, 5000)).toBe(true);
      expect(await waitForPidGone(childPid, 5000)).toBe(true);
    }

    // Keep unused dirname import happy if tree-shaken by TS strictness:
    expect(dirname(PROBE_AGENT_SCRIPT).endsWith("fixtures")).toBe(true);
  }, 120_000);
});
