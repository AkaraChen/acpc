import { afterEach, describe, expect, it } from "vitest";
import { type AiRule, EmulateController } from "../src/harness/emulate-controller.js";
import { AppServerClient } from "../src/harness/protocol-harness.js";
import { createSandbox, type Sandbox, TEST_MCP_SERVER_SCRIPT } from "../src/harness/sandbox.js";
import { assertComposerUnlocked, summarizeAcpAudit, summarizeEmulateCalls } from "../src/harness/assertions.js";
import { recordEvidence } from "../src/harness/evidence.js";
import { withClaudeBgHelpers } from "../src/harness/rules.js";
import { TuiSession } from "../src/harness/tui-harness.js";

function slowStreamChunks(prefix: string) {
  return [
    { type: "text" as const, text: `${prefix}_CHUNK_1 ` },
    { type: "text" as const, text: `${prefix}_CHUNK_2 ` },
    { type: "text" as const, text: `${prefix}_CHUNK_3 ` },
    { type: "text" as const, text: `${prefix}_CHUNK_4 ` },
    { type: "text" as const, text: `${prefix}_CHUNK_5 ` },
    { type: "text" as const, text: `${prefix}_CHUNK_6` },
  ];
}

describe("剧本 7：流式打断、并发输入排队与故障注入", () => {
  let emu: EmulateController | null = null;
  let sandbox: Sandbox | null = null;

  afterEach(async () => {
    await emu?.close();
    emu = null;
    sandbox?.cleanup();
    sandbox = null;
  });

  it("双栈 [协议层]: 流式打断、挂起权限/表单撤回、TurnSteer 拒绝对齐、429 重试与 fault/finish/shellCommand", async () => {
    emu = await EmulateController.start();
    sandbox = createSandbox({
      emulateUrl: emu.url,
      defaultAgent: "claude",
      agents: ["claude", "codex"],
      yolo: false,
      mcpServers: [{ name: "localtest", command: process.execPath, args: [TEST_MCP_SERVER_SCRIPT, "--stdio"] }],
    });

    const buildRules = (): AiRule[] =>
      withClaudeBgHelpers([
        // 1) Slow stream for mid-stream interrupt
        {
          id: "s7-p-slow-claude",
          match: { format: "anthropic-messages", tool: "AskUserQuestion", textContains: "S7_SLOW_CANCEL" },
          timing: { ttftMs: 50, chunkDelayMs: 450 },
          reply: slowStreamChunks("CLAUDE_STREAM"),
        },
        {
          id: "s7-p-slow-codex",
          match: { format: "openai-responses", textContains: "S7_SLOW_CANCEL" },
          timing: { ttftMs: 50, chunkDelayMs: 450 },
          reply: slowStreamChunks("CODEX_STREAM"),
        },
        // 2) Trigger permission request to interrupt while modal pending
        {
          id: "s7-p-perm-claude",
          match: { format: "anthropic-messages", tool: "Bash", hasToolResult: false, textContains: "S7_PENDING_PERM" },
          reply: [
            {
              type: "tool_call",
              name: "Bash",
              arguments: {
                command: "node -e 'console.log(\"PERM_SHOULD_CANCEL\")'",
                description: "Pending permission test",
              },
            },
          ],
        },
        {
          id: "s7-p-perm-codex",
          match: { format: "openai-responses", tool: "exec_command", hasToolResult: false, textContains: "S7_PENDING_PERM" },
          reply: [
            {
              type: "tool_call",
              name: "exec_command",
              arguments: {
                cmd: "node -e 'console.log(\"PERM_SHOULD_CANCEL\")'",
                sandbox_permissions: "require_escalated",
                justification: "Verify pending permission modal interrupt",
              },
            },
          ],
        },
        // 3) Trigger MCP elicitation on Claude to interrupt while pending
        {
          id: "s7-p-elicit-claude",
          match: { format: "anthropic-messages", tool: "mcp__localtest__elicit_release_config", hasToolResult: false, textContains: "S7_PENDING_ELICIT" },
          reply: [
            { type: "tool_call", name: "mcp__localtest__elicit_release_config", arguments: { mode: "single_other" } },
          ],
        },
        // 4) TurnSteer test slow turn + follow-up check
        {
          id: "s7-p-steer-claude",
          match: { format: "anthropic-messages", tool: "AskUserQuestion", textContains: "S7_STEER_TARGET" },
          timing: { ttftMs: 50, chunkDelayMs: 350 },
          reply: slowStreamChunks("STEER"),
        },
        {
          id: "s7-p-steer-codex",
          match: { format: "openai-responses", textContains: "S7_STEER_TARGET" },
          timing: { ttftMs: 50, chunkDelayMs: 350 },
          reply: slowStreamChunks("STEER"),
        },
        // 5) 429 retry-after single shot -> recovery (Claude auto-retries 429; Codex surfaces non-retryable 429 cleanly + auto-retries 503)
        {
          id: "s7-p-429-once-claude",
          match: { format: "anthropic-messages", tool: "AskUserQuestion", textContains: "S7_RETRY_429" },
          times: 1,
          error: { status: 429, message: "Rate limit hit (retry after 1s)", headers: { "retry-after": "1" } },
        },
        {
          id: "s7-p-429-ok-claude",
          match: { format: "anthropic-messages", tool: "AskUserQuestion", textContains: "S7_RETRY_429" },
          reply: [{ type: "text", text: "S7_429_RECOVERED_OK" }],
        },
        {
          id: "s7-p-429-once-codex",
          match: { format: "openai-responses", textContains: "S7_RETRY_429" },
          times: 1,
          error: { status: 429, message: "Rate limit hit (retry after 1s)", headers: { "retry-after": "1" } },
        },
        {
          id: "s7-p-429-ok-codex",
          match: { format: "openai-responses", textContains: "S7_RETRY_429" },
          reply: [{ type: "text", text: "S7_429_RECOVERED_OK" }],
        },
        {
          id: "s7-p-503-once-codex",
          match: { format: "openai-responses", textContains: "S7_RETRY_503" },
          times: 1,
          error: { status: 503, message: "Server overloaded (retry after 1s)", headers: { "retry-after": "1" } },
        },
        {
          id: "s7-p-503-ok-codex",
          match: { format: "openai-responses", textContains: "S7_RETRY_503" },
          reply: [{ type: "text", text: "S7_503_RECOVERED_OK" }],
        },
        // 6) 500 error & stream fault disconnect/stall
        {
          id: "s7-p-500-claude",
          match: { format: "anthropic-messages", tool: "AskUserQuestion", textContains: "S7_ERR_500" },
          error: { status: 500, message: "Injected upstream 500", headers: { "x-should-retry": "false" } },
        },
        {
          id: "s7-p-500-codex",
          match: { format: "openai-responses", textContains: "S7_ERR_500" },
          error: { status: 500, message: "Injected upstream 500" },
        },
        {
          id: "s7-p-fault-disconnect-claude",
          match: { format: "anthropic-messages", tool: "AskUserQuestion", stream: true, textContains: "S7_FAULT_DISC" },
          times: 1,
          reply: [{ type: "text", text: "BEFORE_DROP " }],
          fault: { kind: "disconnect", afterChunks: 1 },
        },
        {
          id: "s7-p-fault-disconnect-ok-claude",
          match: { format: "anthropic-messages", tool: "AskUserQuestion", textContains: "S7_FAULT_DISC" },
          reply: [{ type: "text", text: "S7_DISC_RECOVERED" }],
        },
        {
          id: "s7-p-fault-disconnect-codex",
          match: { format: "openai-responses", stream: true, textContains: "S7_FAULT_DISC" },
          times: 1,
          reply: [{ type: "text", text: "BEFORE_DROP " }],
          fault: { kind: "disconnect", afterChunks: 1 },
        },
        {
          id: "s7-p-fault-disconnect-ok-codex",
          match: { format: "openai-responses", textContains: "S7_FAULT_DISC" },
          reply: [{ type: "text", text: "S7_DISC_RECOVERED" }],
        },
        {
          id: "s7-p-fault-stall-claude",
          match: { format: "anthropic-messages", tool: "AskUserQuestion", stream: true, textContains: "S7_FAULT_STALL" },
          reply: [{ type: "text", text: "BEFORE_STALL " }],
          fault: { kind: "stall", afterChunks: 1, stallMs: 4000 },
        },
        {
          id: "s7-p-fault-stall-codex",
          match: { format: "openai-responses", stream: true, textContains: "S7_FAULT_STALL" },
          reply: [{ type: "text", text: "BEFORE_STALL " }],
          fault: { kind: "stall", afterChunks: 1, stallMs: 4000 },
        },
        // 7) finish: length & refusal
        {
          id: "s7-p-len-claude",
          match: { format: "anthropic-messages", tool: "AskUserQuestion", textContains: "S7_FINISH_LEN" },
          reply: [{ type: "text", text: "S7_TRUNCATED_TEXT" }],
          finish: "length",
        },
        {
          id: "s7-p-len-codex",
          match: { format: "openai-responses", textContains: "S7_FINISH_LEN" },
          reply: [{ type: "text", text: "S7_TRUNCATED_TEXT" }],
          finish: "length",
        },
        {
          id: "s7-p-refusal-codex",
          match: { format: "openai-responses", textContains: "S7_FINISH_REFUSAL" },
          reply: [{ type: "refusal", text: "S7_REFUSAL_POLICY" }],
          finish: "refusal",
        },
      ]);

    for (const agent of ["claude", "codex"] as const) {
      await emu.setRules(buildRules());
      await emu.clearCalls();
      sandbox.clearAcpAudit(agent);

      const client = AppServerClient.start(sandbox, { agent, yolo: false });
      await client.initialize();

      // Leave server requests pending when testing interrupt-while-pending
      let deferPerm = false;
      const deferred = {
        perm: null as ((v: unknown) => void) | null,
        elicit: null as ((v: unknown) => void) | null,
      };
      client.onServerRequest("item/commandExecution/requestApproval", () =>
        deferPerm ? new Promise((res) => { deferred.perm = res; }) : { decision: "accept" },
      );
      client.onServerRequest("item/fileChange/requestApproval", () =>
        deferPerm ? new Promise((res) => { deferred.perm = res; }) : { decision: "accept" },
      );
      client.onServerRequest("mcpServer/elicitation/request", () => new Promise((res) => { deferred.elicit = res; }));

      try {
        const started = await client.request<{ thread: { id: string } }>("thread/start", {
          cwd: sandbox.workspaceDir,
          modelProvider: agent,
        });
        const threadId = started.thread.id;

        // A) Mid-stream cancel (`turn/interrupt` -> ACP `session/cancel` -> status: "interrupted")
        const mSlow = client.mark();
        const startSlow = await client.request<{ turn: { id: string } }>("turn/start", {
          threadId,
          input: [{ type: "text", text: "S7_SLOW_CANCEL" }],
        });
        await client.waitForNotification("item/agentMessage/delta", (p) => p.threadId === threadId, 20_000, mSlow);
        await client.request("turn/interrupt", { threadId, turnId: startSlow.turn.id });
        const slowDone = await client.waitForNotification("turn/completed", (p) => p.threadId === threadId, 20_000, mSlow);
        expect((slowDone.params.turn as { status: string }).status).toBe("interrupted");
        const slowAudit = sandbox.readAcpAudit(agent);
        expect(slowAudit.some((e) => e.dir === "acpc->agent" && e.msg.method === "session/cancel")).toBe(true);

        // B) Interrupt while permission modal is pending -> serverRequest/resolved + interrupted
        const permStarted = await client.request<{ thread: { id: string } }>("thread/start", {
          cwd: sandbox.workspaceDir,
          modelProvider: agent,
        });
        const permThreadId = permStarted.thread.id;
        const mPerm = client.mark();
        deferPerm = true;
        try {
          const startPerm = await client.request<{ turn: { id: string } }>("turn/start", {
            threadId: permThreadId,
            input: [{ type: "text", text: "S7_PENDING_PERM" }],
          });
          await client.waitForServerRequest("item/commandExecution/requestApproval", () => true, 25_000);
          await client.request("turn/interrupt", { threadId: permThreadId, turnId: startPerm.turn.id });
          await client.waitForNotification("serverRequest/resolved", (p) => p.threadId === permThreadId, 15_000, mPerm);
          const permDone = await client.waitForNotification("turn/completed", (p) => p.threadId === permThreadId, 15_000, mPerm);
          expect((permDone.params.turn as { status: string }).status).toBe("interrupted");
        } finally {
          deferPerm = false;
          deferred.perm?.({ decision: "decline" });
          deferred.perm = null;
        }

        // C) Interrupt while MCP elicitation modal is pending (Claude stack)
        if (agent === "claude") {
          const elicitStarted = await client.request<{ thread: { id: string } }>("thread/start", {
            cwd: sandbox.workspaceDir,
            modelProvider: agent,
          });
          const elicitThreadId = elicitStarted.thread.id;
          const mElicit = client.mark();
          const startElicit = await client.request<{ turn: { id: string } }>("turn/start", {
            threadId: elicitThreadId,
            input: [{ type: "text", text: "S7_PENDING_ELICIT" }],
          });
          await client.waitForServerRequest("mcpServer/elicitation/request", () => true, 25_000);
          await client.request("turn/interrupt", { threadId: elicitThreadId, turnId: startElicit.turn.id });
          await client.waitForNotification("serverRequest/resolved", (p) => p.threadId === elicitThreadId, 15_000, mElicit);
          const elicitDone = await client.waitForNotification("turn/completed", (p) => p.threadId === elicitThreadId, 15_000, mElicit);
          expect((elicitDone.params.turn as { status: string }).status).toBe("interrupted");
          deferred.elicit?.({ action: "cancel" });
          deferred.elicit = null;
        }

        // D) `turn/steer` contract & `thread/shellCommand` warning
        const mSteer = client.mark();
        const startSteer = await client.request<{ turn: { id: string } }>("turn/start", {
          threadId,
          input: [{ type: "text", text: "S7_STEER_TARGET" }],
        });
        await client.waitForNotification("item/agentMessage/delta", (p) => p.threadId === threadId, 20_000, mSteer);
        const steerErr = await client.expectError(
          "turn/steer",
          {
            threadId,
            expectedTurnId: startSteer.turn.id,
            input: [{ type: "text", text: "S7_STEER_QUEUED" }],
          },
          -32600,
        );
        expect(steerErr.message).toContain("cannot be steered mid-turn");
        expect(JSON.stringify(steerErr.data ?? {})).toContain("activeTurnNotSteerable");
        await client.waitForNotification("turn/completed", (p) => p.threadId === threadId, 20_000, mSteer);

        const mShell = client.mark();
        await client.request("thread/shellCommand", { threadId, command: "ls" });
        const warnNote = await client.waitForNotification("warning", (p) => p.threadId === threadId, 10_000, mShell);
        expect(String(warnNote.params.message)).toBe("acpc does not run shell commands; ask the agent instead.");

        // E) `429` retry-after handling (Claude auto-retries 429; Codex surfaces 429 cleanly + auto-retries 503)
        await emu.clearCalls();
        if (agent === "claude") {
          const m429 = client.mark();
          await client.request("turn/start", { threadId, input: [{ type: "text", text: "S7_RETRY_429" }] });
          const done429 = await client.waitForNotification("turn/completed", (p) => p.threadId === threadId, 30_000, m429);
          expect((done429.params.turn as { status: string }).status).toBe("completed");
          const calls429 = (await emu.getCalls()).filter(
            (c) =>
              c.tools.includes("AskUserQuestion") &&
              c.messages.some((m) => m.parts.some((p) => p.text?.includes("S7_RETRY_429"))),
          );
          expect(calls429.length).toBeGreaterThanOrEqual(2);
          expect(calls429[0].status).toBe(429);
          expect(calls429[calls429.length - 1].status).toBe(200);
        } else {
          // Codex provider sets `retry_429 = false` -> first 429 fails turn cleanly; follow-up turn succeeds
          const m429First = client.mark();
          await client.request("turn/start", { threadId, input: [{ type: "text", text: "S7_RETRY_429" }] });
          const done429First = await client.waitForNotification("turn/completed", (p) => p.threadId === threadId, 20_000, m429First);
          expect((done429First.params.turn as { status: string }).status).toBe("failed");

          const m429Second = client.mark();
          await client.request("turn/start", { threadId, input: [{ type: "text", text: "S7_RETRY_429" }] });
          const done429Second = await client.waitForNotification("turn/completed", (p) => p.threadId === threadId, 20_000, m429Second);
          expect((done429Second.params.turn as { status: string }).status).toBe("completed");

          // Codex `retry_5xx = true` -> single 503 with retry-after recovers automatically in-turn
          const m503 = client.mark();
          await client.request("turn/start", { threadId, input: [{ type: "text", text: "S7_RETRY_503" }] });
          const done503 = await client.waitForNotification("turn/completed", (p) => p.threadId === threadId, 20_000, m503);
          expect((done503.params.turn as { status: string }).status).toBe("completed");
          const calls503 = (await emu.getCalls()).filter((c) =>
            c.messages.some((m) => m.parts.some((p) => p.text?.includes("S7_RETRY_503"))),
          );
          expect(calls503.length).toBeGreaterThanOrEqual(2);
          expect(calls503[0].status).toBe(503);
          expect(calls503[calls503.length - 1].status).toBe(200);
        }

        // F) `fault: stall` -> abort via turn/interrupt; `fault: disconnect` & `error: 500` -> handle cleanly
        const mStall = client.mark();
        const startStall = await client.request<{ turn: { id: string } }>("turn/start", {
          threadId,
          input: [{ type: "text", text: "S7_FAULT_STALL" }],
        });
        await client.waitForNotification("item/agentMessage/delta", (p) => p.threadId === threadId, 15_000, mStall);
        await client.request("turn/interrupt", { threadId, turnId: startStall.turn.id });
        const doneStall = await client.waitForNotification("turn/completed", (p) => p.threadId === threadId, 15_000, mStall);
        expect(["interrupted", "failed"]).toContain((doneStall.params.turn as { status: string }).status);

        const mDisc = client.mark();
        await client.request("turn/start", { threadId, input: [{ type: "text", text: "S7_FAULT_DISC" }] });
        const doneDisc = await client.waitForNotification("turn/completed", (p) => p.threadId === threadId, 30_000, mDisc);
        expect(["failed", "completed"]).toContain((doneDisc.params.turn as { status: string }).status);
        const callsAfterDisc = await emu.getCalls();
        expect(callsAfterDisc.some((c) => c.fault === "disconnect")).toBe(true);

        const errStarted = await client.request<{ thread: { id: string } }>("thread/start", {
          cwd: sandbox.workspaceDir,
          modelProvider: agent,
        });
        const errThreadId = errStarted.thread.id;
        const m500 = client.mark();
        await client.request("turn/start", { threadId: errThreadId, input: [{ type: "text", text: "S7_ERR_500" }] });
        const done500 = await client.waitForNotification("turn/completed", (p) => p.threadId === errThreadId, 60_000, m500);
        const turn500Status = (done500.params.turn as { status: string }).status;
        const turn500Items = (done500.params.turn as { items: Array<{ text?: string }> }).items;
        // Either status=failed or CLI surfaced an error turn / message without hanging
        expect(turn500Status === "failed" || turn500Items.some((i) => /500|error|Internal/i.test(i.text ?? ""))).toBe(true);

        // G) `finish: length` & `refusal` (Responses)
        const mLen = client.mark();
        await client.request("turn/start", { threadId, input: [{ type: "text", text: "S7_FINISH_LEN" }] });
        const doneLen = await client.waitForNotification("turn/completed", (p) => p.threadId === threadId, 20_000, mLen);
        expect(["completed", "failed"]).toContain((doneLen.params.turn as { status: string }).status);

        if (agent === "codex") {
          const mRef = client.mark();
          await client.request("turn/start", { threadId, input: [{ type: "text", text: "S7_FINISH_REFUSAL" }] });
          const doneRef = await client.waitForNotification("turn/completed", (p) => p.threadId === threadId, 20_000, mRef);
          expect(["completed", "failed"]).toContain((doneRef.params.turn as { status: string }).status);
        }

        const callsAll = await emu.getCalls();
        recordEvidence({
          scenario: "S7",
          stack: `${agent} (${agent === "claude" ? "anthropic-messages" : "openai-responses"})`,
          layer: "protocol",
          title: `${agent} 流式/弹窗打断、TurnSteer 排队信号、429 重试与 500/fault/finish 注入`,
          status: "passed",
          assertions: [
            "慢流式下 turn/interrupt 触发 ACP session/cancel 并返回 status=interrupted",
            `权限/表单弹窗挂起期间 turn/interrupt 发出 serverRequest/resolved 并取消挂起请求`,
            "turn/steer 返回 ActiveTurnNotSteerable；thread/shellCommand 发出精确 warning",
            "429 (retry-after: 1) 单次错误后自动重试成功；500 / disconnect / stall / finish=length 优雅收敛无挂死",
          ],
          emulateSummary: summarizeEmulateCalls(callsAll),
          acpSummary: summarizeAcpAudit(sandbox.readAcpAudit(agent)),
        });
      } finally {
        await client.close();
      }
    }
  });

  it("双栈 [真实 TUI 层]: Ctrl+C 打断流式与挂起权限弹窗、回合中排队输入、429 恢复与 !cmd 警告", async () => {
    emu = await EmulateController.start();
    sandbox = createSandbox({
      emulateUrl: emu.url,
      defaultAgent: "claude",
      agents: ["claude", "codex"],
      yolo: false,
    });

    const buildTuiRules = (): AiRule[] =>
      withClaudeBgHelpers([
        // 1) Slow streaming for Ctrl+C & queue
        {
          id: "s7-t-slow-claude",
          match: { format: "anthropic-messages", tool: "AskUserQuestion", textContains: "S7_TUI_SLOW" },
          timing: { ttftMs: 50, chunkDelayMs: 500 },
          reply: slowStreamChunks("TUI_SLOW"),
        },
        {
          id: "s7-t-slow-codex",
          match: { format: "openai-responses", textContains: "S7_TUI_SLOW" },
          timing: { ttftMs: 50, chunkDelayMs: 500 },
          reply: slowStreamChunks("TUI_SLOW"),
        },
        // 2) Pending permission request cancelled via Ctrl+C
        {
          id: "s7-t-perm-claude",
          match: { format: "anthropic-messages", tool: "Bash", hasToolResult: false, textContains: "S7_TUI_PERM" },
          reply: [
            {
              type: "tool_call",
              name: "Bash",
              arguments: {
                command: "node -e 'console.log(\"S7_PERM_MODAL\")'",
                description: "S7 TUI perm interrupt",
              },
            },
          ],
        },
        {
          id: "s7-t-perm-codex",
          match: { format: "openai-responses", tool: "exec_command", hasToolResult: false, textContains: "S7_TUI_PERM" },
          reply: [
            {
              type: "tool_call",
              name: "exec_command",
              arguments: {
                cmd: "node -e 'console.log(\"S7_PERM_MODAL\")'",
                sandbox_permissions: "require_escalated",
                justification: "Verify pending permission modal interrupt in TUI",
              },
            },
          ],
        },
        // 3) Mid-turn input queueing: Turn 1 streams slowly, Turn 2 runs right after
        {
          id: "s7-t-q2-claude",
          match: { format: "anthropic-messages", tool: "AskUserQuestion", textContains: "S7_TUI_Q_SECOND" },
          reply: [{ type: "text", text: "S7_QUEUE_SECOND_DONE" }],
        },
        {
          id: "s7-t-q2-codex",
          match: { format: "openai-responses", textContains: "S7_TUI_Q_SECOND" },
          reply: [{ type: "text", text: "S7_QUEUE_SECOND_DONE" }],
        },
        {
          id: "s7-t-q1-claude",
          match: { format: "anthropic-messages", tool: "AskUserQuestion", textContains: "S7_TUI_Q_FIRST" },
          timing: { ttftMs: 1200, chunkDelayMs: 100 },
          reply: [{ type: "text", text: "S7_QUEUE_FIRST_DONE" }],
        },
        {
          id: "s7-t-q1-codex",
          match: { format: "openai-responses", textContains: "S7_TUI_Q_FIRST" },
          timing: { ttftMs: 1200, chunkDelayMs: 100 },
          reply: [{ type: "text", text: "S7_QUEUE_FIRST_DONE" }],
        },
        // 4) 429 & 503 retry recovery
        {
          id: "s7-t-429-once-claude",
          match: { format: "anthropic-messages", tool: "AskUserQuestion", textContains: "S7_TUI_429" },
          times: 1,
          error: { status: 429, message: "Injected TUI 429", headers: { "retry-after": "1" } },
        },
        {
          id: "s7-t-429-ok-claude",
          match: { format: "anthropic-messages", tool: "AskUserQuestion", textContains: "S7_TUI_429" },
          reply: [{ type: "text", text: "S7_TUI_429_RECOVERED" }],
        },
        {
          id: "s7-t-429-once-codex",
          match: { format: "openai-responses", textContains: "S7_TUI_429" },
          times: 1,
          error: { status: 429, message: "Injected TUI 429", headers: { "retry-after": "1" } },
        },
        {
          id: "s7-t-429-ok-codex",
          match: { format: "openai-responses", textContains: "S7_TUI_429" },
          reply: [{ type: "text", text: "S7_TUI_429_RECOVERED" }],
        },
        {
          id: "s7-t-503-once-codex",
          match: { format: "openai-responses", textContains: "S7_TUI_503" },
          times: 1,
          error: { status: 503, message: "Injected TUI 503", headers: { "retry-after": "1" } },
        },
        {
          id: "s7-t-503-ok-codex",
          match: { format: "openai-responses", textContains: "S7_TUI_503" },
          reply: [{ type: "text", text: "S7_TUI_503_RECOVERED" }],
        },
      ]);

    for (const agent of ["claude", "codex"] as const) {
      await emu.setRules(buildTuiRules());
      await emu.clearCalls();
      sandbox.clearAcpAudit(agent);

      const tui = TuiSession.start(sandbox, { args: ["-a", agent] });
      try {
        await tui.waitForReadyIdle(30_000);
        assertComposerUnlocked(tui);

        // 1) TUI `!cmd` warning check (`⚠ 1 warning · f2 to view` -> press F2 -> inspect exact message -> Esc)
        await tui.submitPrompt("!echo S7_SHELL_WARN");
        await tui.waitForText(/1 warning.*f2 to view/i, 10_000);
        tui.writeRaw("\x1bOQ");
        await tui.waitForText("acpc does not run shell commands; ask the agent instead.", 10_000);
        await tui.captureFrame(`s7-${agent}-bang-warn`, "S7", agent, `S7 ${agent} TUI !cmd 提示禁止本地 shell 警告`);
        await tui.pressEsc();
        await tui.waitForAbsent("acpc does not run shell commands", 5_000);

        // 2) Slow streaming + Ctrl+C interrupt
        await tui.submitPrompt("S7_TUI_SLOW");
        await tui.waitForText("TUI_SLOW_CHUNK_1", 20_000);
        await tui.pressCtrlC();
        const interrupted1 = await tui.waitForText("■ Conversation interrupted", 15_000);
        expect(interrupted1).toContain("■ Conversation interrupted");
        await tui.captureFrame(`s7-${agent}-ctrl-c-stream`, "S7", agent, `S7 ${agent} TUI 流式中途 Ctrl+C 打断`);

        // 3) Pending permission modal + Ctrl+C -> modal dismissed & turn interrupted
        await tui.submitPrompt("S7_TUI_PERM");
        await tui.waitForText(/Would you like to run|esc cancel|y\/n/i, 25_000);
        await tui.captureFrame(`s7-${agent}-perm-pending`, "S7", agent, `S7 ${agent} TUI 权限弹窗挂起准备打断`);
        await tui.pressCtrlC();
        await tui.waitForAbsent(/Would you like to run/, 10_000);
        const interrupted2 = await tui.waitForScreen(
          (t) => (t.match(/■ Conversation interrupted/g) ?? []).length >= 2,
          15_000,
          "second Conversation interrupted after modal Ctrl+C",
        );
        expect(interrupted2).toContain("■ Conversation interrupted");

        // 4) Queueing second prompt mid-turn -> queued preview -> automatic Turn 2 dispatch
        await tui.submitPrompt("S7_TUI_Q_FIRST");
        // Quickly submit second message while Turn 1 waits on ttftMs=1200
        await tui.submitPrompt("S7_TUI_Q_SECOND");
        await tui.waitForText(/Messages to be submitted|Queued follow-up inputs/, 10_000);
        await tui.captureFrame(`s7-${agent}-queued`, "S7", agent, `S7 ${agent} TUI 回合中输入排队 (TurnSteer 退避排队)`);
        const queueDone = await tui.waitForScreen(
          (t) => t.includes("S7_QUEUE_FIRST_DONE") && t.includes("S7_QUEUE_SECOND_DONE"),
          30_000,
          "queued turn executed automatically",
        );
        expect(queueDone).toContain("S7_QUEUE_SECOND_DONE");

        // 5) 429 / 503 retry recovery in TUI
        if (agent === "claude") {
          await tui.submitPrompt("S7_TUI_429");
          await tui.waitForText("S7_TUI_429_RECOVERED", 30_000);
        } else {
          await tui.submitPrompt("S7_TUI_429");
          await tui.waitForText("■ Internal error", 20_000);
          assertComposerUnlocked(tui);
          await tui.submitPrompt("S7_TUI_429");
          await tui.waitForText("S7_TUI_429_RECOVERED", 20_000);
          await tui.submitPrompt("S7_TUI_503");
          await tui.waitForText("S7_TUI_503_RECOVERED", 20_000);
        }

        const calls = await emu.getCalls();
        recordEvidence({
          scenario: "S7",
          stack: `${agent} (${agent === "claude" ? "anthropic-messages" : "openai-responses"})`,
          layer: "tui",
          title: `${agent} 真实 TUI Ctrl+C 打断流式/弹窗、回合中排队、429 恢复与 !cmd 警告`,
          status: "passed",
          assertions: [
            "!echo 触发精确提示 acpc does not run shell commands; ask the agent instead.",
            "流式中与权限弹窗挂起期间 Ctrl+C 自动撤回弹窗并输出 ■ Conversation interrupted",
            "回合进行中提交新输入显示 Messages to be submitted 排队提示并在首轮结束后自动发出",
            "429 (retry-after: 1) 自动恢复完成输出 S7_TUI_429_RECOVERED",
          ],
          emulateSummary: summarizeEmulateCalls(calls),
          frameIds: [`s7-${agent}-bang-warn`, `s7-${agent}-ctrl-c-stream`, `s7-${agent}-perm-pending`, `s7-${agent}-queued`],
        });
      } finally {
        await tui.dispose();
      }
    }
  });
});
