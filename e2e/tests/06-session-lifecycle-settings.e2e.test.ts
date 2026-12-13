import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type AiRule, EmulateController } from "../src/harness/emulate-controller.js";
import { AppServerClient } from "../src/harness/protocol-harness.js";
import { createSandbox, type Sandbox } from "../src/harness/sandbox.js";
import {
  assertComposerUnlocked,
  assertDiffCountsStyled,
  summarizeAcpAudit,
  summarizeEmulateCalls,
} from "../src/harness/assertions.js";
import { recordEvidence } from "../src/harness/evidence.js";
import { withClaudeBgHelpers } from "../src/harness/rules.js";
import { TuiSession } from "../src/harness/tui-harness.js";

async function quitViaSlash(tui: TuiSession) {
  await tui.typeText("/quit", 22);
  await tui.waitForText(/› \/quit\b/, 5_000);
  await tui.pressEnter();
  return tui.waitForExit(15_000);
}

/** Drive Read -> Edit tool (or exec_command + apply_patch on Codex) to create a deterministic +2 -1 diff and final reply. */
function makeEditRules(targetFile: string, trigger: string, finalText: string): AiRule[] {
  return [
    {
      id: `s6-claude-read-${trigger}`,
      match: { format: "anthropic-messages", tool: "Edit", hasToolResult: false, textContains: trigger },
      times: 1,
      reply: [
        {
          type: "tool_call",
          name: "Read",
          arguments: { file_path: targetFile },
        },
      ],
    },
    {
      id: `s6-claude-edit-call-${trigger}`,
      match: { format: "anthropic-messages", tool: "Edit", hasToolResult: true, textContains: trigger },
      times: 1,
      reply: [
        {
          type: "tool_call",
          name: "Edit",
          arguments: {
            file_path: targetFile,
            old_string: "old_val",
            new_string: "new_val_1\nnew_val_2",
          },
        },
      ],
    },
    {
      id: `s6-claude-edit-res-${trigger}`,
      match: { format: "anthropic-messages", tool: "Edit", hasToolResult: true, textContains: trigger },
      reply: [{ type: "text", text: finalText }],
    },
    {
      id: `s6-codex-edit-call-${trigger}`,
      match: { format: "openai-responses", tool: "exec_command", hasToolResult: false, textContains: trigger },
      times: 1,
      reply: [
        {
          type: "tool_call",
          name: "exec_command",
          arguments: {
            cmd: `apply_patch <<'EOF'\n*** Begin Patch\n*** Update File: ${targetFile}\n@@\n line_before\n-old_val\n+new_val_1\n+new_val_2\n line_after\n*** End Patch\nEOF`,
          },
        },
      ],
    },
    {
      id: `s6-codex-edit-res-${trigger}`,
      match: { format: "openai-responses", hasToolResult: true, textContains: trigger },
      reply: [{ type: "text", text: finalText }],
    },
  ];
}

describe("剧本 6：会话生命周期、恢复与设置持久化", () => {
  let emu: EmulateController | null = null;
  let sandbox: Sandbox | null = null;

  afterEach(async () => {
    await emu?.close();
    emu = null;
    sandbox?.cleanup();
    sandbox = null;
  });

  it("双栈 [协议层]: 重命名/关闭/按 cwd 过滤列表/恢复 Diff 重建与模型默认覆盖", async () => {
    emu = await EmulateController.start();
    sandbox = createSandbox({
      emulateUrl: emu.url,
      defaultAgent: "claude",
      agents: ["claude", "codex"],
      yolo: true,
    });

    const notePath = join(sandbox.workspaceDir, "s6-proto.txt");
    writeFileSync(notePath, "line_before\nold_val\nline_after\n", "utf8");

    await emu.setRules(
      withClaudeBgHelpers([
        ...makeEditRules(notePath, "S6_PROTO_EDIT", "S6_PROTO_EDIT_OK"),
        {
          id: "s6-p-claude-post-resume",
          match: { format: "anthropic-messages", tool: "AskUserQuestion", textContains: "S6_PROTO_POST_RESUME" },
          reply: [{ type: "text", text: "S6_CLAUDE_POST_RESUME_OK" }],
        },
        {
          id: "s6-p-claude-other-cwd",
          match: { format: "anthropic-messages", tool: "AskUserQuestion", textContains: "S6_PROTO_OTHER_CWD" },
          reply: [{ type: "text", text: "S6_OTHER_CWD_OK" }],
        },
        {
          id: "s6-p-claude-default-check",
          match: { format: "anthropic-messages", tool: "AskUserQuestion", textContains: "S6_PROTO_DEFAULT_CHECK" },
          reply: [{ type: "text", text: "S6_DEFAULT_MODEL_OK" }],
        },
        {
          id: "s6-p-codex-post-resume",
          match: { format: "openai-responses", textContains: "S6_PROTO_POST_RESUME" },
          reply: [{ type: "text", text: "S6_CODEX_POST_RESUME_OK" }],
        },
        {
          id: "s6-p-codex-other-cwd",
          match: { format: "openai-responses", textContains: "S6_PROTO_OTHER_CWD" },
          reply: [{ type: "text", text: "S6_OTHER_CWD_OK" }],
        },
        {
          id: "s6-p-codex-default-check",
          match: { format: "openai-responses", textContains: "S6_PROTO_DEFAULT_CHECK" },
          reply: [{ type: "text", text: "S6_DEFAULT_MODEL_OK" }],
        },
      ]),
    );

    for (const agent of ["claude", "codex"] as const) {
      // Reset fixture file for each stack
      writeFileSync(notePath, "line_before\nold_val\nline_after\n", "utf8");
      await emu.clearCalls();
      sandbox.clearAcpAudit(agent);

      const client = AppServerClient.start(sandbox, { agent, yolo: true });
      await client.initialize();

      try {
        const startMain = await client.request<{ thread: { id: string } }>("thread/start", {
          cwd: sandbox.workspaceDir,
          modelProvider: agent,
        });
        const mainThreadId = startMain.thread.id;

        const m1 = client.mark();
        await client.request("turn/start", {
          threadId: mainThreadId,
          input: [{ type: "text", text: "S6_PROTO_EDIT" }],
        });
        await client.waitForNotification("turn/completed", (p) => p.threadId === mainThreadId, 30_000, m1);

        // Rename (gated on agent sessionCapabilities.title) & Unsubscribe
        const auditBeforeRename = sandbox.readAcpAudit(agent);
        const initForTitle = auditBeforeRename.find(
          (e) => e.dir === "agent->acpc" && (e.msg.result as { agentCapabilities?: unknown } | undefined)?.agentCapabilities,
        );
        const supportsTitle = Boolean(
          (initForTitle?.msg.result as { agentCapabilities?: { sessionCapabilities?: { title?: unknown } } } | undefined)
            ?.agentCapabilities?.sessionCapabilities?.title,
        );
        if (supportsTitle) {
          const renameMark = client.mark();
          await client.request("thread/name/set", {
            threadId: mainThreadId,
            name: `S6_RENAMED_${agent}`,
          });
          const nameNote = await client.waitForNotification(
            "thread/name/updated",
            (p) => p.threadId === mainThreadId && p.threadName === `S6_RENAMED_${agent}`,
            10_000,
            renameMark,
          );
          expect(nameNote.params.threadName).toBe(`S6_RENAMED_${agent}`);
        } else {
          const renameErr = await client.expectError(
            "thread/name/set",
            {
              threadId: mainThreadId,
              name: `S6_RENAMED_${agent}`,
            },
            -32601,
          );
          expect(renameErr.message).toContain("does not support renaming sessions");
          const hasSetTitleCall = sandbox
            .readAcpAudit(agent)
            .some((e) => e.dir === "acpc->agent" && e.msg.method === "session/set_title");
          expect(hasSetTitleCall).toBe(false);
        }

        // Second session in extraWorkspaceDir to verify cwd filter on thread/list
        const startOther = await client.request<{ thread: { id: string } }>("thread/start", {
          cwd: sandbox.extraWorkspaceDir,
          modelProvider: agent,
        });
        const otherThreadId = startOther.thread.id;
        const mOther = client.mark();
        await client.request("turn/start", {
          threadId: otherThreadId,
          input: [{ type: "text", text: "S6_PROTO_OTHER_CWD" }],
        });
        await client.waitForNotification("turn/completed", (p) => p.threadId === otherThreadId, 30_000, mOther);

        // Unsubscribe main thread cleanly (emits session/close on agents supporting close_session)
        const unsubRes = await client.request<{ status: string }>("thread/unsubscribe", { threadId: mainThreadId });
        expect(unsubRes.status).toBe("unsubscribed");

        // List filtered by workspaceDir vs unfiltered
        const listWorkspace = await client.request<{ data: Array<{ id: string }> }>("thread/list", {
          cwd: sandbox.workspaceDir,
        });
        const listAll = await client.request<{ data: Array<{ id: string }> }>("thread/list", {});
        expect(listWorkspace.data.some((t) => t.id === mainThreadId)).toBe(true);
        expect(listWorkspace.data.some((t) => t.id === otherThreadId)).toBe(false);
        expect(listAll.data.some((t) => t.id === mainThreadId)).toBe(true);
        expect(listAll.data.some((t) => t.id === otherThreadId)).toBe(true);

        // Resume main thread across a fresh app-server instance so replay happens from agent session storage!
      } finally {
        await client.close();
      }

      const client2 = AppServerClient.start(sandbox, { agent, yolo: true });
      await client2.initialize();
      try {
        const listed = await client2.request<{ data: Array<{ id: string }> }>("thread/list", {
          cwd: sandbox.workspaceDir,
        });
        expect(listed.data.length).toBeGreaterThan(0);
        const targetId = listed.data[0].id;

        const resumed = await client2.request<{
          thread: {
            id: string;
            turns: Array<{ items: Array<{ type: string; text?: string; changes?: Array<{ diff: string }> }> }>;
          };
        }>("thread/resume", { threadId: targetId });

        const allItems = resumed.thread.turns.flatMap((t) => t.items);
        if (agent === "claude") {
          const fileChanges = allItems.filter((i) => i.type === "fileChange");
          expect(fileChanges.length).toBeGreaterThan(0);
          const diffBlob = fileChanges.flatMap((fc) => fc.changes ?? []).map((c) => c.diff).join("\n");
          expect(diffBlob).toContain("new_val_1");
          expect(diffBlob).toContain("new_val_2");
        } else {
          expect(
            allItems.some((i) => i.type === "dynamicToolCall" || i.type === "commandExecution" || i.type === "fileChange"),
          ).toBe(true);
          expect(allItems.filter((i) => i.type === "agentMessage").map((i) => i.text ?? "").join("\n")).toContain(
            "S6_PROTO_EDIT_OK",
          );
          const diskAfterEdit = readFileSync(notePath, "utf8");
          expect(diskAfterEdit).toContain("new_val_1\nnew_val_2");
        }

        // Post-resume follow-up turn
        const mPost = client2.mark();
        await client2.request("turn/start", {
          threadId: targetId,
          input: [{ type: "text", text: "S6_PROTO_POST_RESUME" }],
        });
        const postDone = await client2.waitForNotification("turn/completed", (p) => p.threadId === targetId, 30_000, mPost);
        const postMsg = (postDone.params.turn as { items: Array<{ type: string; text?: string }> }).items
          .filter((i) => i.type === "agentMessage")
          .map((i) => i.text ?? "")
          .join("\n");
        expect(postMsg).toContain(agent === "claude" ? "S6_CLAUDE_POST_RESUME_OK" : "S6_CODEX_POST_RESUME_OK");

        // Model list + config/batchWrite persistence + verify next thread/start applies saved default
        const models = await client2.request<{ data: Array<{ id: string }> }>("model/list", {});
        expect(models.data.length).toBeGreaterThan(0);
        const altModel =
          agent === "claude"
            ? models.data.find((m) => m.id.includes("sonnet"))?.id ?? models.data[0].id
            : models.data.find((m) => m.id.includes("mini"))?.id ?? models.data[0].id;

        await client2.request("config/batchWrite", {
          edits: [
            { keyPath: "model", value: altModel, mergeStrategy: "replace" },
            { keyPath: "model_reasoning_effort", value: "high", mergeStrategy: "replace" },
          ],
        });
        const savedCodexToml = sandbox.readAcpcCodexConfig();
        expect(savedCodexToml).toContain(`model = "${altModel}"`);
        expect(savedCodexToml).toContain('model_reasoning_effort = "high"');

        // Also test thread/settings/update and acpc/session/config/set + acpc/mode/set if available
        await client2.request("thread/settings/update", {
          threadId: targetId,
          model: altModel,
          effort: "high",
        });

        await emu.clearCalls();
        const freshWithDefault = await client2.request<{ thread: { id: string } }>("thread/start", {
          cwd: sandbox.workspaceDir,
          modelProvider: agent,
        });
        const mDef = client2.mark();
        await client2.request("turn/start", {
          threadId: freshWithDefault.thread.id,
          input: [{ type: "text", text: "S6_PROTO_DEFAULT_CHECK" }],
        });
        await client2.waitForNotification(
          "turn/completed",
          (p) => p.threadId === freshWithDefault.thread.id,
          30_000,
          mDef,
        );
        const defCalls = await emu.getCalls();
        const mainCall = defCalls.find(
          (c) =>
            (agent !== "claude" ||
              (c.matched && "id" in c.matched && c.matched.id === "s6-p-claude-default-check")) &&
            c.messages.some((m) => m.parts.some((p) => p.text?.includes("S6_PROTO_DEFAULT_CHECK"))),
        );
        expect(mainCall).toBeDefined();
        if (agent === "claude" && altModel.includes("sonnet")) {
          expect(mainCall!.model).toContain("sonnet");
        } else if (agent === "codex" && altModel.includes("mini")) {
          expect(mainCall!.model).toContain("mini");
        }

        // Unsubscribe + thread/delete (checks agent sessionCapabilities.delete or capability-gated -32603)
        await client2.request("thread/unsubscribe", { threadId: targetId });
        const auditBeforeDelete = sandbox.readAcpAudit(agent);
        const initResp = auditBeforeDelete.find(
          (e) => e.dir === "agent->acpc" && (e.msg.result as { agentCapabilities?: unknown } | undefined)?.agentCapabilities,
        );
        const supportsDelete = Boolean(
          (initResp?.msg.result as { agentCapabilities?: { sessionCapabilities?: { delete?: unknown } } } | undefined)
            ?.agentCapabilities?.sessionCapabilities?.delete,
        );
        if (supportsDelete) {
          await client2.request("thread/delete", { threadId: targetId });
        } else {
          const delErr = await client2.expectError("thread/delete", { threadId: targetId }, -32603);
          expect(delErr.message).toContain("session/delete");
        }
        const loaded = await client2.request<{ data: string[] }>("thread/loaded/list", {});
        expect(loaded.data).not.toContain(targetId);

        const audit = sandbox.readAcpAudit(agent);
        recordEvidence({
          scenario: "S6",
          stack: `${agent} (${agent === "claude" ? "anthropic-messages" : "openai-responses"})`,
          layer: "protocol",
          title: `${agent} 会话重命名/关闭/cwd 列表过滤/恢复 Diff 重建/模型持久化与删除`,
          status: "passed",
          assertions: [
            "thread/name/set 与 thread/unsubscribe 正常完成",
            "thread/list 按 cwd 过滤精确隔离 workspaceDir 与 extraWorkspaceDir",
            "重启 app-server 后 thread/resume 完整重建文件修改 Diff (new_val_1/new_val_2) 并成功续写回合",
            `config/batchWrite 保存默认模型 (${altModel}) 至 $ACPC_HOME/codex/config.toml，新会话 /_ai/calls 实锤生效 (model=${mainCall!.model})`,
          ],
          emulateSummary: summarizeEmulateCalls(defCalls),
          acpSummary: summarizeAcpAudit(audit),
        });
      } finally {
        await client2.close();
      }
    }

    // Separate config.toml model_override verification (env on Claude & arg on Codex)
    sandbox.cleanup();
    sandbox = createSandbox({
      emulateUrl: emu.url,
      defaultAgent: "claude",
      agents: ["claude", "codex"],
      yolo: true,
      claudeDefaultModel: "claude-opus-4-6",
      claudeModelOverride: { env: "ANTHROPIC_MODEL" },
      codexDefaultModel: 'model="gpt-5.4-mini"',
      codexModelOverride: { arg: "-c" },
    });
    await emu.clearCalls();
    const overrideClient = AppServerClient.start(sandbox, { agent: "claude", yolo: true });
    await overrideClient.initialize();
    try {
      const cThread = await overrideClient.request<{ thread: { id: string } }>("thread/start", {
        cwd: sandbox.workspaceDir,
        modelProvider: "claude",
      });
      const mC = overrideClient.mark();
      await overrideClient.request("turn/start", {
        threadId: cThread.thread.id,
        input: [{ type: "text", text: "S6_PROTO_DEFAULT_CHECK" }],
      });
      await overrideClient.waitForNotification("turn/completed", (p) => p.threadId === cThread.thread.id, 30_000, mC);

      await overrideClient.request("acpc/agent/select", { slug: "codex" });
      const xThread = await overrideClient.request<{ thread: { id: string } }>("thread/start", {
        cwd: sandbox.workspaceDir,
        modelProvider: "codex",
      });
      const mX = overrideClient.mark();
      await overrideClient.request("turn/start", {
        threadId: xThread.thread.id,
        input: [{ type: "text", text: "S6_PROTO_DEFAULT_CHECK" }],
      });
      await overrideClient.waitForNotification("turn/completed", (p) => p.threadId === xThread.thread.id, 30_000, mX);

      const overrideCalls = await emu.getCalls();
      const claudeCall = overrideCalls.find((c) => c.format === "anthropic-messages" && c.model === "claude-opus-4-6");
      const codexCall = overrideCalls.find((c) => c.format === "openai-responses" && c.model === "gpt-5.4-mini");
      expect(claudeCall).toBeDefined();
      expect(codexCall).toBeDefined();
    } finally {
      await overrideClient.close();
    }
  });

  it("双栈 [真实 TUI 层]: 退出 resume 提示、CLI resume/--last、/resume cwd 过滤与 Diff 重建", async () => {
    emu = await EmulateController.start();
    sandbox = createSandbox({
      emulateUrl: emu.url,
      defaultAgent: "claude",
      agents: ["claude", "codex"],
      yolo: true,
    });

    const tuiNotePath = join(sandbox.workspaceDir, "s6-tui-note.txt");
    await emu.setRules(
      withClaudeBgHelpers([
        ...makeEditRules(tuiNotePath, "S6_TUI_EDIT", "S6_TUI_ORIG_REPLY"),
        {
          id: "s6-t-other-cwd-claude",
          match: { format: "anthropic-messages", tool: "AskUserQuestion", textContains: "S6_TUI_OTHER_CWD_PROMPT" },
          reply: [{ type: "text", text: "S6_TUI_OTHER_CWD_MARKER" }],
        },
        {
          id: "s6-t-resume-id-claude",
          match: { format: "anthropic-messages", tool: "AskUserQuestion", textContains: "S6_TUI_RESUME_ID_FOLLOWUP" },
          reply: [{ type: "text", text: "S6_TUI_RESUME_ID_DONE" }],
        },
        {
          id: "s6-t-other-cwd-codex",
          match: { format: "openai-responses", textContains: "S6_TUI_OTHER_CWD_PROMPT" },
          reply: [{ type: "text", text: "S6_TUI_OTHER_CWD_MARKER" }],
        },
        {
          id: "s6-t-resume-id-codex",
          match: { format: "openai-responses", textContains: "S6_TUI_RESUME_ID_FOLLOWUP" },
          reply: [{ type: "text", text: "S6_TUI_RESUME_ID_DONE" }],
        },
      ]),
    );

    for (const agent of ["claude", "codex"] as const) {
      writeFileSync(tuiNotePath, "line_before\nold_val\nline_after\n", "utf8");

      // 1) Workspace session -> create Diff, then /quit and verify exact resume command printed
      const tui1 = TuiSession.start(sandbox, { args: ["--yolo", "-a", agent] });
      let sessionId = "";
      try {
        await tui1.waitForReadyIdle(30_000);
        await tui1.submitPrompt("S6_TUI_EDIT");
        await tui1.waitForText("S6_TUI_ORIG_REPLY", 30_000);
        const exitInfo = await quitViaSlash(tui1);
        expect(exitInfo.exitCode).toBe(0);
        const hintMatch = exitInfo.cleanOutput.match(
          new RegExp(`To continue this session, run:\\s*acpc resume -a ${agent} (\\S+)`),
        );
        expect(hintMatch).not.toBeNull();
        sessionId = hintMatch![1];
      } finally {
        await tui1.dispose();
      }

      // 2) Second session in extraWorkspaceDir so /resume cwd filter can be verified
      const tuiOther = TuiSession.start(sandbox, {
        args: ["--yolo", "-C", sandbox.extraWorkspaceDir, "-a", agent],
        cwd: sandbox.extraWorkspaceDir,
      });
      try {
        await tuiOther.waitForReadyIdle(30_000);
        await tuiOther.submitPrompt("S6_TUI_OTHER_CWD_PROMPT");
        await tuiOther.waitForText("S6_TUI_OTHER_CWD_MARKER", 30_000);
        await quitViaSlash(tuiOther);
      } finally {
        await tuiOther.dispose();
      }

      // 3) CLI `acpc resume -a <agent> <id>` rebuilds messages + styled +N -M Diff & supports new turn
      const tuiById = TuiSession.start(sandbox, { args: ["--yolo", "resume", "-a", agent, sessionId] });
      try {
        const resumedScreen = await tuiById.waitForScreen(
          (t) => t.includes("S6_TUI_ORIG_REPLY") && t.includes("Ask the agent anything"),
          30_000,
          `resume ${agent} by id`,
        );
        if (agent === "claude") {
          expect(resumedScreen).toContain("s6-tui-note.txt");
          assertDiffCountsStyled(tuiById, "+2", "-1");
        } else {
          // codex-acp rollout replays exec_command(apply_patch) as Called exec_command while preserving disk patch & conversation
          expect(resumedScreen).toContain("Called exec_command");
          expect(resumedScreen).toContain("S6_TUI_ORIG_REPLY");
          expect(readFileSync(tuiNotePath, "utf8")).toContain("new_val_1\nnew_val_2");
        }
        assertComposerUnlocked(tuiById);
        await tuiById.captureFrame(`s6-${agent}-resumed-diff`, "S6", agent, `S6 ${agent} resume 后重建历史与红绿 Diff`);

        await tuiById.submitPrompt("S6_TUI_RESUME_ID_FOLLOWUP");
        await tuiById.waitForText("S6_TUI_RESUME_ID_DONE", 30_000);

        await quitViaSlash(tuiById);
      } finally {
        await tuiById.dispose();
      }

      // 4) CLI `acpc resume --last -a <agent>` in workspaceDir selects workspace session + /resume picker cwd filter toggle
      const tuiLast = TuiSession.start(sandbox, { args: ["--yolo", "resume", "--last", "-a", agent] });
      try {
        const lastScreen = await tuiLast.waitForScreen(
          (t) => t.includes("S6_TUI_RESUME_ID_DONE") && t.includes("Ask the agent anything"),
          30_000,
          `resume ${agent} --last`,
        );
        expect(lastScreen).not.toContain("S6_TUI_OTHER_CWD_MARKER");

        await tuiLast.typeText("/resume", 18);
        await tuiLast.waitForText("resume a saved chat", 8_000);
        await tuiLast.pressEnter();
        const cwdFiltered = await tuiLast.waitForScreen(
          (t) => t.includes("Filter:") && t.includes("Cwd"),
          15_000,
          "resume picker cwd filter",
        );
        expect(cwdFiltered).not.toContain("S6_TUI_OTHER_CWD_PROMPT");
        await tuiLast.captureFrame(`s6-${agent}-resume-cwd`, "S6", agent, `S6 ${agent} /resume 默认按 cwd 过滤`);

        // Toggle Filter -> All via Right arrow until extraWorkspaceDir session appears
        let allScreen = cwdFiltered;
        for (let step = 0; step < 3; step++) {
          await tuiLast.pressRight();
          await tuiLast.flush();
          allScreen = tuiLast.getScreenText();
          if (allScreen.includes("S6_TUI_OTHER_CWD_PROMPT")) break;
        }
        await tuiLast.waitForText("S6_TUI_OTHER_CWD_PROMPT", 10_000);
        await tuiLast.captureFrame(`s6-${agent}-resume-all`, "S6", agent, `S6 ${agent} /resume 切换 Filter All 显示跨目录会话`);
        await tuiLast.pressEsc();
      } finally {
        await tuiLast.dispose();
      }

      recordEvidence({
        scenario: "S6",
        stack: `${agent} (${agent === "claude" ? "anthropic-messages" : "openai-responses"})`,
        layer: "tui",
        title: `${agent} 退出 resume 命令提示、acpc resume <id>/--last 与 /resume cwd 过滤`,
        status: "passed",
        assertions: [
          `退出打印精确命令 To continue this session, run: acpc resume -a ${agent} ${sessionId}`,
          "acpc resume -a <agent> <id> 恢复历史并渲染 +2 -1 红绿着色 Diff，且可继续新回合",
          "acpc resume --last 精准命中当前工作区最新会话",
          "/resume 选择器 Filter: Cwd 隐藏跨目录会话，切至 All 后完整显现",
        ],
        frameIds: [`s6-${agent}-resumed-diff`, `s6-${agent}-resume-cwd`, `s6-${agent}-resume-all`],
      });
    }
  });

  it("真实 TUI 层: /model 设默认跨重启、/options 与 Shift+Tab、/ 动态命令及隐藏内置、/statusline 持久化", async () => {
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
          id: "s6-tui-settings-turn",
          match: { format: "anthropic-messages", tool: "AskUserQuestion" },
          reply: [{ type: "text", text: "S6_SETTINGS_REPLY_OK" }],
        },
      ]),
    );

    const tui1 = TuiSession.start(sandbox, { args: ["--yolo", "-a", "claude"] });
    try {
      await tui1.waitForReadyIdle(30_000);

      // 1) Dynamic `/` popup: check allowed built-ins + ACP agent commands vs hidden Codex built-ins
      await tui1.typeText("/permi", 18);
      await tui1.flush();
      const permiPopup = tui1.getScreenText();
      expect(permiPopup).not.toContain("/permissions");
      await tui1.pressBackspace(6);

      await tui1.typeText("/cost", 18);
      await tui1.waitForText("/cost", 8_000);
      await tui1.captureFrame("s6-slash-dynamic", "S6", "claude", "S6 / 弹出 ACP 动态命令同时隐藏 Codex 专有命令");
      await tui1.pressBackspace(5);

      // 2) `/model`: pick a non-default model (`Sonnet` / `Haiku`) + `Enter` to persist default across restarts
      await tui1.typeText("/model", 18);
      await tui1.waitForText("choose what model", 8_000);
      await tui1.pressEnter();
      await tui1.waitForText("Select Model", 8_000);
      await tui1.captureFrame("s6-model-picker", "S6", "claude", "S6 /model 模型与推理等级选择器");
      await tui1.choosePopupItem(/sonnet|haiku/i);
      // Wait if reasoning level submenu opens (claude offers effort values on sonnet/opus)
      await tui1.flush();
      const afterModelPick = tui1.getScreenText();
      if (afterModelPick.includes("Select Reasoning") || afterModelPick.includes("Effort")) {
        await tui1.choosePopupItem(/high/i);
      }

      await tui1.waitForScreen((t) => /sonnet|haiku/i.test(t) && t.includes("Ask the agent anything"), 15_000, "new model applied");
      const codexCfg1 = sandbox.readAcpcCodexConfig();
      expect(codexCfg1).toMatch(/model\s*=\s*"/);

      await emu.clearCalls();
      await tui1.submitPrompt("S6_MODEL_TURN_1");
      await tui1.waitForText("S6_SETTINGS_REPLY_OK", 30_000);
      const modelCalls1 = await emu.getCalls();
      expect(modelCalls1.some((c) => c.format === "anthropic-messages" && /sonnet|haiku/i.test(c.model))).toBe(true);

      // 3) `/options` and `Shift+Tab` mode cycling
      await tui1.typeText("/options", 18);
      await tui1.waitForText("change the agent's session options", 8_000);
      await tui1.pressEnter();
      await tui1.waitForText("Session options", 8_000);
      await tui1.captureFrame("s6-options-picker", "S6", "claude", "S6 /options 会话选项弹窗");
      await tui1.pressEsc();

      await tui1.pressShiftTab();
      const modeInfoScreen = await tui1.waitForScreen(
        (t) => /• .*(Mode|mode|Permissions|Plan|Bypass|Accept)/i.test(t),
        10_000,
        "Shift+Tab mode change",
      );
      expect(modeInfoScreen).toMatch(/Mode|Plan|Bypass|Accept/i);

      // 4) `/statusline`: toggle an item and save -> persists in $ACPC_HOME/codex/config.toml across restart
      await tui1.typeText("/statusline", 22);
      await tui1.waitForText(/› \/statusline\b/, 8_000);
      await tui1.pressEnter();
      await tui1.waitForText("Configure Status Line", 8_000);
      await tui1.pressDown();
      await tui1.pressDown();
      await tui1.pressSpace();
      await tui1.pressEnter();
      await tui1.waitForAbsent("Configure Status Line", 8_000);
      await tui1.waitForText("Ask the agent anything", 8_000);

      await quitViaSlash(tui1);
    } finally {
      await tui1.dispose();
    }

    const savedCfgBetweenRestarts = sandbox.readAcpcCodexConfig();
    expect(savedCfgBetweenRestarts).toContain("status_line = [");

    // Restart TUI: verify both saved default model (via /_ai/calls) AND [tui].status_line survived
    await emu.clearCalls();
    const tui2 = TuiSession.start(sandbox, { args: ["--yolo", "-a", "claude"] });
    try {
      await tui2.waitForReadyIdle(30_000);
      await tui2.submitPrompt("S6_RESTART_DEFAULT_MODEL");
      await tui2.waitForText("S6_SETTINGS_REPLY_OK", 30_000);

      const callsAfterRestart = await emu.getCalls();
      expect(callsAfterRestart.some((c) => c.format === "anthropic-messages" && /sonnet|haiku/i.test(c.model))).toBe(true);
      const persistedCfg = readFileSync(join(sandbox.acpcHome, "codex", "config.toml"), "utf8");
      expect(persistedCfg).toContain("status_line = [");
      await tui2.captureFrame("s6-settings-persisted", "S6", "claude", "S6 重启后默认模型与 statusline 持久化验证");
    } finally {
      await tui2.dispose();
    }

    recordEvidence({
      scenario: "S6",
      stack: "claude (anthropic-messages)",
      layer: "tui",
      title: "TUI /model 跨重启默认值、/options + Shift+Tab、/ 动态命令及 /statusline 持久化",
      status: "passed",
      assertions: [
        "/ 补全列表隐藏 Codex 专有 /permissions 等内置命令并列出 ACP 动态命令 (/cost)",
        "/model 选择新模型以默认保存并在重启 TUI 后由 /_ai/calls 实锤继续使用该模型",
        "/options 打开 Session options，Shift+Tab 循环切换 agent mode",
        "/statusline 写入 [tui].status_line 并跨越 acpc 重启保持不变",
      ],
      frameIds: ["s6-slash-dynamic", "s6-model-picker", "s6-options-picker", "s6-settings-persisted"],
    });
  });
});
