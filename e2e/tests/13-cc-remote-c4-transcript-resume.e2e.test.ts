import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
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
  type CcRemoteSandbox,
  createCcRemoteSandbox,
  recordAttributionFinding,
  trackTool,
} from "../src/harness/cc-remote-harness.js";
import { EmulateController, type AiRule } from "../src/harness/emulate-controller.js";
import { recordEvidence } from "../src/harness/evidence.js";
import { AppServerClient } from "../src/harness/protocol-harness.js";
import { withClaudeBgHelpers } from "../src/harness/rules.js";
import { TuiSession } from "../src/harness/tui-harness.js";

async function quitViaSlash(tui: TuiSession) {
  await tui.typeText("/quit", 22);
  await tui.waitForText(/› \/quit\b/, 5_000);
  await tui.pressEnter();
  return tui.waitForExit(15_000);
}

function findTranscriptFiles(claudeConfigDir: string): string[] {
  const projDir = join(claudeConfigDir, "projects");
  if (!existsSync(projDir)) return [];
  const out: string[] = [];
  for (const sub of readdirSync(projDir, { withFileTypes: true })) {
    if (!sub.isDirectory()) continue;
    const subPath = join(projDir, sub.name);
    for (const f of readdirSync(subPath)) {
      if (f.endsWith(".jsonl")) out.push(join(subPath, f));
    }
  }
  return out;
}

function seedC4Workspace(wsDir: string) {
  const srcDir = join(wsDir, "src");
  mkdirSync(srcDir, { recursive: true });
  const newPath = join(srcDir, "c4-new.ts");
  const editPath = join(srcDir, "c4-edit.ts");
  writeFileSync(editPath, "header\nold_line\nfooter\n", "utf8");
  return { newPath, editPath };
}

function buildC4Rules(files: { newPath: string; editPath: string }, prefix: string): AiRule[] {
  const T = (name: string) => trackTool("cc-remote", name);
  const M = { format: "anthropic-messages" as const, tool: T("Bash") };
  return [
    // Turn 1: Write + Bash
    {
      id: `${prefix}-t1-tools`,
      match: { ...M, textContains: `${prefix}_T1`, hasToolResult: false },
      times: 1,
      reply: [
        { type: "tool_call", name: T("Write"), arguments: { file_path: files.newPath, content: "export const A = 1;\nexport const B = 2;\nexport const C = 3;\n" } },
        { type: "tool_call", name: T("Bash"), arguments: { command: `echo ${prefix}_CMD_OK`, description: "Echo C4 cmd" } },
      ],
    },
    {
      id: `${prefix}-t1-done`,
      match: { ...M, textContains: `${prefix}_T1`, hasToolResult: true },
      times: 1,
      reply: [{ type: "text", text: `${prefix}_T1_REPLY` }],
    },
    // Turn 2: Read + Edit (+2 -1)
    {
      id: `${prefix}-t2-read`,
      match: { ...M, textContains: `${prefix}_T2`, hasToolResult: false },
      times: 1,
      reply: [{ type: "tool_call", name: T("Read"), arguments: { file_path: files.editPath } }],
    },
    {
      id: `${prefix}-t2-edit`,
      match: { ...M, textContains: `${prefix}_T2`, hasToolResult: true },
      times: 1,
      reply: [{ type: "tool_call", name: T("Edit"), arguments: { file_path: files.editPath, old_string: "old_line", new_string: "new_line_1\nnew_line_2" } }],
    },
    {
      id: `${prefix}-t2-done`,
      match: { ...M, textContains: `${prefix}_T2`, hasToolResult: true },
      times: 1,
      reply: [{ type: "text", text: `${prefix}_T2_REPLY` }],
    },
    // Follow-up rules (must match before T1/T2 because conversation history carries earlier markers)
    {
      id: `${prefix}-wipe-followup`,
      match: { ...M, textContains: `${prefix}_AFTER_WIPE` },
      reply: [{ type: "text", text: `${prefix}_AFTER_WIPE_OK` }],
    },
    {
      id: `${prefix}-resume-followup`,
      match: { ...M, textContains: `${prefix}_FOLLOWUP` },
      reply: [{ type: "text", text: `${prefix}_FOLLOWUP_OK` }],
    },
    {
      id: `${prefix}-other-cwd`,
      match: { ...M, textContains: `${prefix}_OTHER_CWD` },
      reply: [{ type: "text", text: `${prefix}_OTHER_CWD_OK` }],
    },
  ];
}

describe("剧本 C4：transcript_mirror 本地会话镜像、acpc resume / /resume 与远端失忆 uploadTranscript 补传", () => {
  let emu: EmulateController | null = null;
  let sandbox: CcRemoteSandbox | null = null;

  afterEach(async () => {
    sandbox?.cleanup();
    sandbox = null;
    await emu?.close();
    emu = null;
  });

  it("真实 TUI + 协议层 [OFF & ON]: transcript_mirror 本地镜像、/quit 提示、acpc resume / /resume 重放、远端失忆 uploadTranscript 恢复", async () => {
    emu = await EmulateController.start();
    sandbox = createCcRemoteSandbox({
      emulateUrl: emu.url,
      agents: ["cc-remote"],
      defaultAgent: "cc-remote",
      yolo: true,
    });
    const files = seedC4Workspace(sandbox.workspaceDir);
    const prefix = "C4MAIN";
    // Order follow-ups FIRST so emulate doesn't match earlier markers inside replayed history!
    const rawRules = buildC4Rules(files, prefix);
    const orderedRules = [
      ...rawRules.filter((r) => r.id.includes("followup") || r.id.includes("other-cwd")),
      ...rawRules.filter((r) => !r.id.includes("followup") && !r.id.includes("other-cwd")),
    ];
    await emu.setRules(withClaudeBgHelpers(orderedRules));

    // 1. Run 2 turns in TUI, then /quit and verify resume hint + local transcript_mirror
    let threadId = "";
    {
      const tui1 = TuiSession.start(sandbox, { args: ["--yolo", "-a", "cc-remote"] });
      try {
        await tui1.waitForReadyIdle(45_000);
        await tui1.submitPrompt(`${prefix}_T1`);
        await tui1.waitForScreen(
          (s) => s.includes(`${prefix}_T1_REPLY`) && !s.includes("esc to interrupt"),
          45_000,
          "C4 turn 1 settled",
        );
        await tui1.submitPrompt(`${prefix}_T2`);
        await tui1.waitForScreen(
          (s) => s.includes(`${prefix}_T2_REPLY`) && !s.includes("esc to interrupt"),
          45_000,
          "C4 turn 2 settled",
        );
        const exitInfo = await quitViaSlash(tui1);
        expect(exitInfo.exitCode).toBe(0);
        const hint = exitInfo.cleanOutput.match(/To continue this session, run:\s*acpc resume -a cc-remote (\S+)/);
        expect(hint).not.toBeNull();
        threadId = hint![1];
      } finally {
        await tui1.dispose();
      }
    }

    // Verify local transcript_mirror files exist in LOCAL_CLAUDE_CONFIG_DIR with rewritten local paths & structured toolUseResult
    const localTranscripts = findTranscriptFiles(sandbox.claudeConfigDir);
    expect(localTranscripts.length).toBeGreaterThanOrEqual(1);
    const mirrorContent = readFileSync(localTranscripts[0], "utf8");
    expect(mirrorContent).not.toContain("/.cc-remote/ws/");
    expect(mirrorContent).not.toContain("mcp__cc__");
    expect(mirrorContent).toContain("toolUseResult");
    expect(mirrorContent).toContain(sandbox.workspaceDir);

    // Also create a second session in extraWorkspaceDir to verify /resume cwd filter
    {
      const tuiOther = TuiSession.start(sandbox, {
        args: ["--yolo", "-C", sandbox.extraWorkspaceDir, "-a", "cc-remote"],
        cwd: sandbox.extraWorkspaceDir,
      });
      try {
        await tuiOther.waitForReadyIdle(45_000);
        await tuiOther.submitPrompt(`${prefix}_OTHER_CWD`);
        await tuiOther.waitForScreen(
          (s) => s.includes(`${prefix}_OTHER_CWD_OK`) && !s.includes("esc to interrupt"),
          35_000,
          "C4 other cwd settled",
        );
        await quitViaSlash(tuiOther);
      } finally {
        await tuiOther.dispose();
      }
    }

    // 2. Resume via CLI `acpc resume -a cc-remote <id>` (--fs --terminal ON) -> verify Diff/Cmd replay & follow-up turn
    {
      const tuiResume = TuiSession.start(sandbox, { args: ["--yolo", "--fs", "--terminal", "resume", "-a", "cc-remote", threadId] });
      try {
        const resumed = await tuiResume.waitForScreen(
          (s) => s.includes(`${prefix}_T2_REPLY`) && s.includes("Ask the agent anything"),
          45_000,
          "C4 resume by id",
        );
        const hist = tuiResume.getHistoryText();
        expect(hist).toContain(`${prefix}_CMD_OK`);
        expect(hist).toContain("c4-new.ts");
        expect(hist).toContain("c4-edit.ts");
        assertDiffCountsStyled(tuiResume, "+3", "-0");
        assertDiffCountsStyled(tuiResume, "+2", "-1");
        assertComposerUnlocked(tuiResume);
        await tuiResume.captureFrame("c4-resume-replayed-diffs", "C4", "cc-remote", "C4 acpc resume 重放历史消息、命令卡片与 +N -M Diff");

        await emu.clearCalls();
        await tuiResume.submitPrompt(`${prefix}_FOLLOWUP`);
        await tuiResume.waitForScreen(
          (s) => s.includes(`${prefix}_FOLLOWUP_OK`) && !s.includes("esc to interrupt"),
          35_000,
          "C4 resume follow-up settled",
        );
        const calls = await emu.getCalls();
        const followCall = calls.find(
          (c) => c.tools.length > 0 && c.messages.some((m) => m.parts.some((p) => p.text?.includes(`${prefix}_FOLLOWUP`))),
        );
        expect(followCall).toBeDefined();
        const ctxBlob = followCall!.messages.flatMap((m) => m.parts.map((p) => p.text ?? "")).join("\n");
        expect(ctxBlob).toContain(`${prefix}_T1_REPLY`);
        expect(ctxBlob).toContain(`${prefix}_T2_REPLY`);

        // Verify /resume picker cwd filter & All toggle
        await tuiResume.typeText("/resume", 18);
        await tuiResume.waitForText("resume a saved chat", 8_000);
        await tuiResume.pressEnter();
        const cwdFiltered = await tuiResume.waitForScreen(
          (s) => s.includes("Filter:") && s.includes("Cwd"),
          15_000,
          "C4 /resume cwd filter",
        );
        expect(cwdFiltered).not.toContain(`${prefix}_OTHER_CWD`);
        await tuiResume.pressEsc();
        await quitViaSlash(tuiResume);
      } finally {
        await tuiResume.dispose();
      }
    }

    // 3. Remote Amnesia: wipe REMOTE_HOME/.claude/projects -> verify uploadTranscript re-uploads & continues seamlessly!
    sandbox.wipeRemoteProjects();
    expect(existsSync(join(sandbox.remoteClaudeConfigDir, "projects"))).toBe(false);

    // 3A. Protocol layer `thread/resume` after remote wipe
    {
      await emu.clearCalls();
      const client = AppServerClient.start(sandbox, { agent: "cc-remote", yolo: true });
      try {
        await client.initialize();
        const resumed = await client.request<{
          thread: { id: string; turns: Array<{ items: Array<{ type: string; changes?: Array<{ diff: string }> }> }> };
        }>("thread/resume", { threadId });
        expect(resumed.thread.turns.length).toBeGreaterThanOrEqual(2);
        const allItems = resumed.thread.turns.flatMap((t) => t.items);
        expect(allItems.some((i) => i.type === "fileChange" && JSON.stringify(i.changes).includes("new_line_1"))).toBe(true);

        const mark = client.mark();
        await client.request("turn/start", { threadId, input: [{ type: "text", text: `${prefix}_AFTER_WIPE` }] });
        const done = await client.waitForNotification("turn/completed", (p) => p.threadId === threadId, 45_000, mark);
        expect((done.params.turn as { status: string }).status).toBe("completed");
        const msg = (done.params.turn as { items: Array<{ type: string; text?: string }> }).items
          .filter((i) => i.type === "agentMessage")
          .map((i) => i.text ?? "")
          .join("");
        expect(msg).toContain(`${prefix}_AFTER_WIPE_OK`);

        // Remote projects folder MUST have been repopulated by uploadTranscript!
        const remoteAfter = findTranscriptFiles(sandbox.remoteClaudeConfigDir);
        expect(remoteAfter.length).toBeGreaterThanOrEqual(1);

        // Verify emulate received full pre-wipe context!
        const calls = await emu.getCalls();
        const wipeCall = calls.find(
          (c) => c.tools.length > 0 && c.messages.some((m) => m.parts.some((p) => p.text?.includes(`${prefix}_AFTER_WIPE`))),
        );
        expect(wipeCall).toBeDefined();
        const wipeBlob = wipeCall!.messages.flatMap((m) => m.parts.map((p) => p.text ?? "")).join("\n");
        expect(wipeBlob).toContain(`${prefix}_T1_REPLY`);
        expect(wipeBlob).toContain(`${prefix}_FOLLOWUP_OK`);
      } finally {
        await client.close();
      }
    }

    // 3B. Wipe remote AGAIN and verify TUI `acpc resume -a cc-remote <id>` seamlessly recovers!
    sandbox.wipeRemoteProjects();
    {
      const tuiWipe = TuiSession.start(sandbox, { args: ["--yolo", "resume", "-a", "cc-remote", threadId] });
      try {
        await tuiWipe.waitForScreen(
          (s) => s.includes(`${prefix}_AFTER_WIPE_OK`) && s.includes("Ask the agent anything"),
          45_000,
          "C4 TUI resume after remote amnesia",
        );
        assertDiffCountsStyled(tuiWipe, "+2", "-1");
        await tuiWipe.captureFrame("c4-remote-amnesia-recovered", "C4", "cc-remote", "C4 删空远端 projects 后 uploadTranscript 自动补传续聊");
        await tuiWipe.pressCtrlD();
        await tuiWipe.waitForExit(10_000);
      } finally {
        await tuiWipe.dispose();
      }
    }

    assertZeroCcRemoteLeaks({
      acpAudit: sandbox.readAcpAudit("cc-remote"),
      remoteHomeDir: sandbox.remoteHomeDir,
      localFileBasenames: ["c4-new.ts", "c4-edit.ts"],
    });

    recordEvidence({
      scenario: "C4",
      stack: "cc-remote (OFF & ON)",
      layer: "tui",
      title: "transcript_mirror 本地镜像、acpc resume / /resume Diff 重放与远端失忆 uploadTranscript 补传",
      status: "passed",
      assertions: [
        "/quit 输出精确 acpc resume -a cc-remote <id> 提示，本地 transcript_mirror .jsonl 含本地路径与 toolUseResult",
        "acpc resume 与 /resume 重放历史对话、Bash 输出及 +3 -0 / +2 -1 着色 Diff 且续聊正常",
        "删光 REMOTE_HOME/.claude/projects 后，协议层与 TUI 均经 uploadTranscript 自动补传并携带完整前序上下文续聊",
      ],
      emulateSummary: summarizeEmulateCalls(await emu.getCalls()),
      acpSummary: summarizeAcpAudit(sandbox.readAcpAudit("cc-remote")),
      frameIds: ["c4-resume-replayed-diffs", "c4-remote-amnesia-recovered"],
    });
  }, 300_000);

  it("边界探测 [协议层]: >200 字符超长工作区路径下 uploadTranscript 的 projectKey 编码一致性", async () => {
    emu = await EmulateController.start();
    const longWsName = `deep-workspace-${"x".repeat(120)}`;
    sandbox = createCcRemoteSandbox({
      emulateUrl: emu.url,
      agents: ["cc-remote"],
      defaultAgent: "cc-remote",
      yolo: true,
      workspaceName: longWsName,
    });
    const remoteWsPathEstimate = join(sandbox.remoteHomeDir, ".cc-remote", "ws", "host", sandbox.workspaceDir);
    expect(remoteWsPathEstimate.length).toBeGreaterThan(200);

    await emu.setRules(
      withClaudeBgHelpers([
        {
          id: "c4-long-2",
          match: { format: "anthropic-messages", tool: trackTool("cc-remote", "Bash"), textContains: "C4_LONG_FOLLOWUP" },
          reply: [{ type: "text", text: "C4_LONG_FOLLOWUP_OK" }],
        },
        {
          id: "c4-long-1",
          match: { format: "anthropic-messages", tool: trackTool("cc-remote", "Bash"), textContains: "C4_LONG_INIT" },
          reply: [{ type: "text", text: "C4_LONG_INIT_OK" }],
        },
      ]),
    );

    let threadId = "";
    {
      const c1 = AppServerClient.start(sandbox, { agent: "cc-remote", yolo: true });
      try {
        await c1.initialize();
        const s = await c1.request<{ thread: { id: string } }>("thread/start", { cwd: sandbox.workspaceDir });
        threadId = s.thread.id;
        const m = c1.mark();
        await c1.request("turn/start", { threadId, input: [{ type: "text", text: "C4_LONG_INIT" }] });
        await c1.waitForNotification("turn/completed", (p) => p.threadId === threadId, 35_000, m);
      } finally {
        await c1.close();
      }
    }

    const remoteProjectsBeforeWipe = join(sandbox.remoteClaudeConfigDir, "projects");
    const claudeProjDirsBefore = existsSync(remoteProjectsBeforeWipe)
      ? readdirSync(remoteProjectsBeforeWipe)
      : [];

    // Wipe remote projects & resume to see what directory uploadCommand writes to!
    sandbox.wipeRemoteProjects();
    await emu.clearCalls();
    let resumeSucceeded = false;
    let resumeError = "";
    let lostContextOnFollowup = false;
    let dirsRightAfterResume: string[] = [];
    const c2 = AppServerClient.start(sandbox, { agent: "cc-remote", yolo: true });
    try {
      await c2.initialize();
      try {
        await c2.request("thread/resume", { threadId });
        dirsRightAfterResume = existsSync(remoteProjectsBeforeWipe) ? readdirSync(remoteProjectsBeforeWipe) : [];
        const m2 = c2.mark();
        await c2.request("turn/start", { threadId, input: [{ type: "text", text: "C4_LONG_FOLLOWUP" }] });
        await c2.waitForNotification("turn/completed", (p) => p.threadId === threadId, 35_000, m2);
        const longCalls = await emu.getCalls();
        const followCall = longCalls.find(
          (c) => c.tools.length > 0 && c.messages.some((m) => m.parts.some((p) => p.text?.includes("C4_LONG_FOLLOWUP"))),
        );
        const followCtx = followCall?.messages.flatMap((m) => m.parts.map((p) => p.text ?? "")).join("\n") ?? "";
        lostContextOnFollowup = !followCtx.includes("C4_LONG_INIT_OK");
        resumeSucceeded = true;
      } catch (err) {
        resumeError = err instanceof Error ? err.message : String(err);
      }
    } finally {
      await c2.close();
    }

    const remoteDirsAfterUpload = existsSync(remoteProjectsBeforeWipe)
      ? readdirSync(remoteProjectsBeforeWipe)
      : [];

    const mismatch =
      !resumeSucceeded ||
      lostContextOnFollowup ||
      remoteDirsAfterUpload.some((d) => !claudeProjDirsBefore.includes(d)) ||
      (dirsRightAfterResume.length > 0 && !dirsRightAfterResume.some((d) => claudeProjDirsBefore.includes(d)));

    if (mismatch) {
      recordAttributionFinding({
        id: "cc-remote-upload-long-projectkey",
        scenario: "C4",
        owner: "cc-remote",
        severity: "medium",
        title: "远端工作区路径 >200 字符时 uploadCommand 未使用 Claude CLI 截断哈希 projectKey，导致远端失忆补传写错目录",
        capabilityMode: "BOTH",
        symptom: `远端 Claude 原生目录为 ${JSON.stringify(claudeProjDirsBefore)} (<=200+hash)，但 uploadTranscript 落盘在 ${JSON.stringify(dirsRightAfterResume)}（followup 后共产生 ${JSON.stringify(remoteDirsAfterUpload)} 两个目录）；lostContextOnFollowup=${lostContextOnFollowup}；resumeSucceeded=${resumeSucceeded} ${resumeError ? `err=${resumeError}` : ""}`,
        nativeBehavior: "原生 Claude Code (及 cc-remote src/sessions.ts:10-17 projectKey()) 对 >200 字符的 projectKey 会截断到 200 字符并追加 -<base36hash>。",
        ccRemoteBehavior: "cc-remote/src/ssh.ts:74 uploadCommand 仅用 `pwd -P | sed 's/[^a-zA-Z0-9]/-/g'`，当远端 `~/.cc-remote/ws/<hostname>/<cwd>` 超过 200 字符（甚至 >255 触发 ENAMETOOLONG）时与 Claude CLI projectKey 不一致，导致远端失忆补传写入错误目录、实际续聊丢上下文或生成孤立目录。",
        acpTapDiff: `claudeProjDirsBefore=${JSON.stringify(claudeProjDirsBefore)} vs dirsRightAfterResume=${JSON.stringify(dirsRightAfterResume)} vs uploadDirsAfter=${JSON.stringify(remoteDirsAfterUpload)} (lostContext=${lostContextOnFollowup})`,
        sourceLocation: "cc-remote/src/ssh.ts:74-76 (uploadCommand) vs cc-remote/src/sessions.ts:9-17 (projectKey)",
        rootCause: "uploadCommand 用 shell sed 简单替换字符而未按 >200 字符截断并拼接 hash（与 projectKey() 算法不一致）。",
        fixRecommendation: "在远端 shell 命令中用 `node`/POSIX 计算 >200 字符截断 + base36 hash，或复用与 projectKey 一致的算法计算远端落盘目录。",
      });
    }

    recordEvidence({
      scenario: "C4",
      stack: "cc-remote (>200 char path probe)",
      layer: "protocol",
      title: "超长工作区路径下 uploadTranscript projectKey 一致性探测",
      status: "passed",
      assertions: [
        `探测远端路径长度 ${remoteWsPathEstimate.length} chars; 原生目录=${JSON.stringify(claudeProjDirsBefore)}; resume即刻=${JSON.stringify(dirsRightAfterResume)}; followup后=${JSON.stringify(remoteDirsAfterUpload)}; lostContext=${lostContextOnFollowup}; mismatch=${mismatch}`,
      ],
    });
  }, 150_000);
});
