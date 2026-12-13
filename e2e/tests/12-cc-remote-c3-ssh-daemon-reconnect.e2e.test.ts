import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertComposerUnlocked,
  assertDiffCountsStyled,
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
import { EmulateController, type AiRule } from "../src/harness/emulate-controller.js";
import { recordEvidence } from "../src/harness/evidence.js";
import { AppServerClient } from "../src/harness/protocol-harness.js";
import { withClaudeBgHelpers } from "../src/harness/rules.js";
import { TuiSession } from "../src/harness/tui-harness.js";

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let idx = haystack.indexOf(needle);
  while (idx !== -1) {
    count++;
    idx = haystack.indexOf(needle, idx + needle.length);
  }
  return count;
}

async function waitForNewAttachPid(sandbox: CcRemoteSandbox, seenCount: number, timeoutMs = 15_000): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const pids = sandbox.readSshAttachPids();
    if (pids.length > seenCount) {
      return pids[pids.length - 1];
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Timed out waiting for attach SSH pid #${seenCount + 1}; seen=${JSON.stringify(sandbox.readSshAttachPids())}`);
}

function seedC3Workspace(wsDir: string) {
  const srcDir = join(wsDir, "src");
  mkdirSync(srcDir, { recursive: true });
  const targetPath = join(srcDir, "daemon-target.ts");
  writeFileSync(targetPath, "export const STATE = 'BEFORE';\nexport const COUNT = 1;\n", "utf8");
  const readPath = join(srcDir, "daemon-read.txt");
  writeFileSync(readPath, "READ_PAYLOAD_966\n", "utf8");
  return { targetPath, readPath };
}

function buildC3Rules(prefix: string, files: { targetPath: string; readPath: string }, slowBashMs = 1400): AiRule[] {
  const T = (name: string) => trackTool("cc-remote", name);
  const M = { format: "anthropic-messages" as const, tool: T("Bash") };
  return [
    {
      id: `${prefix}-concurrent-tools`,
      match: { ...M, textContains: prefix, hasToolResult: false },
      times: 1,
      reply: [
        { type: "tool_call", name: T("Read"), arguments: { file_path: files.readPath } },
        {
          type: "tool_call",
          name: T("Edit"),
          arguments: { file_path: files.targetPath, old_string: "STATE = 'BEFORE'", new_string: "STATE = 'AFTER'" },
        },
        {
          type: "tool_call",
          name: T("Bash"),
          arguments: {
            command: `node -e 'setTimeout(() => console.log("${prefix}_BASH_OK"), ${slowBashMs})'`,
            description: "Concurrent remote bash",
          },
        },
      ],
    },
    {
      id: `${prefix}-slow-stream`,
      match: { ...M, textContains: prefix, hasToolResult: true },
      timing: { ttftMs: 80, chunkDelayMs: 260 },
      reply: [
        { type: "text", text: `${prefix}_SEG_1 ` },
        { type: "text", text: `${prefix}_SEG_2 ` },
        { type: "text", text: `${prefix}_SEG_3 ` },
        { type: "text", text: `${prefix}_SEG_4 ` },
        { type: "text", text: `${prefix}_SEG_5 ` },
        { type: "text", text: `${prefix}_SEG_6 ` },
        { type: "text", text: `${prefix}_SEG_7 ` },
        { type: "text", text: `${prefix}_SEG_8` },
      ],
    },
  ];
}

describe("剧本 C3：双 SSH 传输模式 (CC_REMOTE_DAEMON=off 直连 vs cc-remoted) + 流式/并发中途 kill -9 ssh 无感重连", () => {
  let emu: EmulateController | null = null;
  let sandbox: CcRemoteSandbox | null = null;

  afterEach(async () => {
    sandbox?.cleanup();
    sandbox = null;
    await emu?.close();
    emu = null;
  });

  it("CC_REMOTE_DAEMON=off 直连模式 [协议层 + 120x40 TUI]: doctor 校验、并发工具执行与零泄漏", async () => {
    emu = await EmulateController.start();
    sandbox = createCcRemoteSandbox({
      emulateUrl: emu.url,
      agents: ["cc-remote"],
      defaultAgent: "cc-remote",
      useDaemon: false,
      yolo: true,
    });
    const doc = sandbox.runCcRemoteCli(["--host", "e2e-remote", "doctor"]);
    expect(doc.status).toBe(0);
    expect(doc.stdout).toContain("claude-agent-acp 0.117.1");
    expect(doc.stdout).toContain("daemon: disabled");
    expect(doc.stdout).toContain("ok");

    const files = seedC3Workspace(sandbox.workspaceDir);
    await emu.setRules(
      withClaudeBgHelpers([
        ...buildC3Rules("C3_DIRECT_PROTO", files, 200),
        ...buildC3Rules("C3_DIRECT_TUI", files, 200),
      ]),
    );

    // 1. Protocol layer (daemon=off)
    sandbox.clearSshPids();
    {
      const client = AppServerClient.start(sandbox, { agent: "cc-remote", yolo: true });
      try {
        await client.initialize();
        const started = await client.request<{ thread: { id: string } }>("thread/start", { cwd: sandbox.workspaceDir });
        const mark = client.mark();
        await client.request("turn/start", { threadId: started.thread.id, input: [{ type: "text", text: "C3_DIRECT_PROTO" }] });
        const done = await client.waitForNotification("turn/completed", (p) => p.threadId === started.thread.id, 60_000, mark);
        const turn = done.params.turn as { status: string; items: Array<Record<string, unknown>> };
        expect(turn.status).toBe("completed");
        const msg = turn.items
          .filter((i) => i.type === "agentMessage")
          .map((i) => String(i.text ?? ""))
          .join("");
        for (let k = 1; k <= 8; k++) expect(msg).toContain(`C3_DIRECT_PROTO_SEG_${k}`);
        expect(sandbox.readSshAttachPids().length).toBe(0);
        expect(sandbox.readSshAllPids().length).toBeGreaterThanOrEqual(1);
        assertZeroCcRemoteLeaks({
          acpAudit: sandbox.readAcpAudit("cc-remote"),
          appNotifications: client.notifications,
          remoteHomeDir: sandbox.remoteHomeDir,
          localFileBasenames: ["daemon-target.ts", "daemon-read.txt"],
        });
      } finally {
        await client.close();
      }
    }

    // 2. TUI layer (daemon=off, reset file)
    writeFileSync(files.targetPath, "export const STATE = 'BEFORE';\nexport const COUNT = 1;\n", "utf8");
    sandbox.clearAcpAudit("cc-remote");
    const tui = TuiSession.start(sandbox, { args: ["--yolo", "-a", "cc-remote"] });
    try {
      await tui.waitForReadyIdle(45_000);
      await tui.submitPrompt("C3_DIRECT_TUI");
      const scr = await tui.waitForScreen(
        (s) => s.includes("C3_DIRECT_TUI_SEG_8") && !s.includes("esc to interrupt"),
        45_000,
        "C3 direct TUI settled",
      );
      expect(scr).toContain("C3_DIRECT_TUI_SEG_8");
      expect(tui.getHistoryText()).toContain("Edited src/daemon-target.ts (+1 -1)");
      expect(tui.getHistoryText()).toContain("C3_DIRECT_TUI_BASH_OK");
      assertDiffCountsStyled(tui, "+1", "-1");
      assertComposerUnlocked(tui);
      await tui.captureFrame("c3-direct-ssh-tui", "C3", "cc-remote (daemon=off)", "C3 直连 SSH 模式完成并发工具与流式输出");
      await tui.pressCtrlD();
      await tui.waitForExit(10_000);
    } finally {
      await tui.dispose();
    }

    await assertZeroOrphanProcesses(sandbox.runToken);
    recordEvidence({
      scenario: "C3",
      stack: "cc-remote (CC_REMOTE_DAEMON=off)",
      layer: "protocol",
      title: "CC_REMOTE_DAEMON=off 直连 SSH 协议与 TUI 零回归验证",
      status: "passed",
      assertions: [
        "doctor 准确识别 daemon: disabled 与 claude-agent-acp 0.117.1",
        "ssh-attach.pids 为空、ssh-all.pids 记录直连调用，并发 Read/Edit/Bash 与 8 段流式全部完整到达且无泄漏",
      ],
      frameIds: ["c3-direct-ssh-tui"],
    });
  }, 180_000);

  it("cc-remoted Daemon 模式 [协议层 --fs --terminal + 真实 120x40 TUI]: 并发工具与慢流式中途双次 kill -9 ssh 无感重连", async () => {
    emu = await EmulateController.start();
    sandbox = createCcRemoteSandbox({
      emulateUrl: emu.url,
      agents: ["cc-remote"],
      defaultAgent: "cc-remote",
      useDaemon: true,
      yolo: true,
    });

    const installed = sandbox.installRemoteDaemon();
    expect(installed).toContain("installed cc-remoted");
    expect(existsSync(join(sandbox.remoteHomeDir, ".cc-remote", "daemon.pid"))).toBe(true);
    expect(existsSync(join(sandbox.remoteHomeDir, ".cc-remote", "daemon.sock"))).toBe(true);

    const doc = sandbox.runCcRemoteCli(["--host", "e2e-remote", "doctor"]);
    expect(doc.status).toBe(0);
    expect(doc.stdout).toContain("protocol 2");

    const files = seedC3Workspace(sandbox.workspaceDir);
    await emu.setRules(
      withClaudeBgHelpers([
        ...buildC3Rules("C3_DAEMON_PROTO", files, 1500),
        ...buildC3Rules("C3_DAEMON_TUI", files, 1500),
      ]),
    );

    // 1. Protocol layer (--fs --terminal) with kill -9 during concurrent tools AND during slow streaming
    sandbox.clearSshPids();
    {
      const client = AppServerClient.start(sandbox, {
        agent: "cc-remote",
        yolo: true,
        extraArgs: ["--fs", "--terminal"],
      });
      try {
        await client.initialize();
        const started = await client.request<{ thread: { id: string } }>("thread/start", { cwd: sandbox.workspaceDir });
        const mark = client.mark();
        await client.request("turn/start", { threadId: started.thread.id, input: [{ type: "text", text: "C3_DAEMON_PROTO" }] });

        // Wait for attach SSH pid1 and first tool start, then SIGKILL attach SSH while concurrent Bash is running!
        const pid1 = await waitForNewAttachPid(sandbox, 0, 20_000);
        await client.waitForNotification("item/started", (p) => p.threadId === started.thread.id, 25_000, mark);
        await new Promise((r) => setTimeout(r, 350));
        process.kill(pid1, "SIGKILL");

        // Wait for automatic reconnect pid2
        const pid2 = await waitForNewAttachPid(sandbox, 1, 15_000);
        expect(pid2).not.toBe(pid1);

        // Wait for mid-stream agentMessage delta and SIGKILL pid2 during slow streaming!
        await client.waitForNotification(
          "item/agentMessage/delta",
          (p) => p.threadId === started.thread.id && String(p.delta ?? "").includes("C3_DAEMON_PROTO_SEG_"),
          30_000,
          mark,
        );
        process.kill(pid2, "SIGKILL");
        const pid3 = await waitForNewAttachPid(sandbox, 2, 15_000);
        expect(pid3).not.toBe(pid2);

        const done = await client.waitForNotification("turn/completed", (p) => p.threadId === started.thread.id, 60_000, mark);
        const turn = done.params.turn as { status: string; items: Array<Record<string, unknown>> };
        expect(turn.status).toBe("completed");

        const notes = client.notifications.slice(mark);
        expect(notes.some((n) => n.method === "error")).toBe(false);

        const finalText = turn.items
          .filter((i) => i.type === "agentMessage")
          .map((i) => String(i.text ?? ""))
          .join("");
        for (let k = 1; k <= 8; k++) {
          expect(countOccurrences(finalText, `C3_DAEMON_PROTO_SEG_${k}`)).toBe(1);
        }

        const fileChanges = turn.items.filter((i) => i.type === "fileChange" && JSON.stringify(i.changes).includes("daemon-target.ts"));
        expect(fileChanges.length).toBe(1);
        const bashCmds = turn.items.filter((i) => i.type === "commandExecution" && String(i.aggregatedOutput ?? "").includes("C3_DAEMON_PROTO_BASH_OK"));
        expect(bashCmds.length).toBe(1);
        expect(readFileSync(files.targetPath, "utf8")).toContain("STATE = 'AFTER'");

        assertZeroCcRemoteLeaks({
          acpAudit: sandbox.readAcpAudit("cc-remote"),
          appNotifications: notes,
          remoteHomeDir: sandbox.remoteHomeDir,
          localFileBasenames: ["daemon-target.ts", "daemon-read.txt"],
        });
      } finally {
        await client.close();
      }
    }

    // 2. Real 120x40 TUI layer with kill -9 ssh mid-turn & slow stream
    writeFileSync(files.targetPath, "export const STATE = 'BEFORE';\nexport const COUNT = 1;\n", "utf8");
    sandbox.clearSshPids();
    sandbox.clearAcpAudit("cc-remote");
    const tui = TuiSession.start(sandbox, { args: ["--yolo", "--fs", "--terminal", "-a", "cc-remote"] });
    try {
      await tui.waitForReadyIdle(45_000);
      const pidA = await waitForNewAttachPid(sandbox, 0, 20_000);

      await tui.submitPrompt("C3_DAEMON_TUI");
      await tui.waitForText("Working", 20_000).catch(() => tui.waitForText("esc to interrupt", 10_000));
      await new Promise((r) => setTimeout(r, 400));
      process.kill(pidA, "SIGKILL");

      const pidB = await waitForNewAttachPid(sandbox, 1, 15_000);
      expect(pidB).not.toBe(pidA);

      await tui.waitForText("C3_DAEMON_TUI_SEG_2", 30_000);
      await tui.captureFrame("c3-daemon-tui-midstream", "C3", "cc-remote (daemon)", "C3 kill -9 ssh 重连后流式继续输出中");
      process.kill(pidB, "SIGKILL");
      const pidC = await waitForNewAttachPid(sandbox, 2, 15_000);
      expect(pidC).not.toBe(pidB);

      const finalScreen = await tui.waitForScreen(
        (s) => s.includes("C3_DAEMON_TUI_SEG_8") && !s.includes("esc to interrupt"),
        45_000,
        "C3 daemon TUI settled",
      );
      const hist = tui.getHistoryText();
      for (let k = 1; k <= 8; k++) {
        expect(countOccurrences(hist, `C3_DAEMON_TUI_SEG_${k}`)).toBe(1);
      }
      expect(countOccurrences(hist, "Edited src/daemon-target.ts (+1 -1)")).toBe(1);
      expect(countOccurrences(hist, "• Ran ")).toBe(1);
      expect(countOccurrences(hist, "└ C3_DAEMON_TUI_BASH_OK")).toBe(1);
      expect(hist).not.toMatch(/stream error|handshake failed|reconnect failed/i);
      assertComposerUnlocked(tui);
      await tui.captureFrame("c3-daemon-tui-settled", "C3", "cc-remote (daemon)", "C3 二次 kill -9 ssh 后零丢字零重复卡片终态");

      assertZeroCcRemoteLeaks({
        acpAudit: sandbox.readAcpAudit("cc-remote"),
        tuiText: hist + "\n" + finalScreen,
        remoteHomeDir: sandbox.remoteHomeDir,
      });

      await tui.pressCtrlD();
      await tui.waitForExit(10_000);
    } finally {
      await tui.dispose();
    }

    sandbox.stopRemoteDaemon();
    await assertZeroOrphanProcesses(sandbox.runToken);

    recordEvidence({
      scenario: "C3",
      stack: "cc-remote (cc-remoted + bun:sqlite spool)",
      layer: "tui",
      title: "cc-remoted Daemon 并发工具 + 慢流式中途双次 SIGKILL ssh 无感续传",
      status: "passed",
      assertions: [
        "协议层 (--fs --terminal) 并发工具阶段与慢流式阶段连续两次 kill -9 attach SSH，spool 自动续传且零 error/丢字/重复卡片",
        "真实 120x40 TUI 两次 kill -9 attach SSH 后 8 段流式全数完整上屏、Edited (+1 -1) 与 Bash 卡片仅各 1 张、零报错横幅",
        "stopRemoteDaemon 后 /proc 扫描零孤儿进程残留",
      ],
      emulateSummary: summarizeEmulateCalls(await emu.getCalls()),
      acpSummary: summarizeAcpAudit(sandbox.readAcpAudit("cc-remote")),
      frameIds: ["c3-daemon-tui-midstream", "c3-daemon-tui-settled"],
    });
  }, 240_000);
});
