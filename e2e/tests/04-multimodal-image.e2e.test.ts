import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertComposerUnlocked,
  assertDefaultHeader,
  summarizeAcpAudit,
  summarizeEmulateCalls,
} from "../src/harness/assertions.js";
import { EmulateController } from "../src/harness/emulate-controller.js";
import { recordEvidence } from "../src/harness/evidence.js";
import { AppServerClient } from "../src/harness/protocol-harness.js";
import { withClaudeBgHelpers } from "../src/harness/rules.js";
import { createSandbox, type Sandbox } from "../src/harness/sandbox.js";
import { TuiSession } from "../src/harness/tui-harness.js";
import { createPngBuffer, readPngDimensions, sha256Hex } from "../src/utils/png.js";

describe("剧本 4：多模态图片输入与优雅降级", () => {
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

  function extractAcpImageDims(audit: ReturnType<Sandbox["readAcpAudit"]>): Array<{
    width: number;
    height: number;
    mimeType: string;
    bytes: number;
    sha256: string;
  }> {
    const out: Array<{ width: number; height: number; mimeType: string; bytes: number; sha256: string }> = [];
    for (const entry of audit) {
      if (entry.dir !== "acpc->agent" || entry.msg.method !== "session/prompt") continue;
      const prompt = ((entry.msg.params as { prompt?: Array<Record<string, unknown>> })?.prompt ?? []);
      for (const block of prompt) {
        if (block.type === "image" && typeof block.data === "string") {
          const buf = Buffer.from(block.data, "base64");
          const dims = readPngDimensions(buf);
          out.push({
            ...dims,
            mimeType: String(block.mimeType ?? ""),
            bytes: buf.length,
            sha256: sha256Hex(buf),
          });
        }
      }
    }
    return out;
  }

  it("双栈 [协议层]: 3000x1500 PNG 自动缩放到 <=2048px、match.file=image/* 实锤与损坏图片降级", async () => {
    emu = await EmulateController.start();
    sandbox = createSandbox({ emulateUrl: emu.url, defaultAgent: "claude", agents: ["claude", "codex"], yolo: true });

    const bigBuf = createPngBuffer(3000, 1500);
    expect(readPngDimensions(bigBuf)).toEqual({ width: 3000, height: 1500 });
    const bigPngPath = join(sandbox.workspaceDir, "wide-3000x1500.png");
    writeFileSync(bigPngPath, bigBuf);
    const bigDataUrl = `data:image/png;base64,${bigBuf.toString("base64")}`;

    await emu.setRules(
      withClaudeBgHelpers([
        // Claude rules
        {
          id: "s4-claude-image-rule",
          match: { format: "anthropic-messages", tool: "Bash", file: "image/*" },
          reply: [{ type: "text", text: "CLAUDE_IMAGE_SEEN_2048" }],
        },
        {
          id: "s4-claude-degrade-rule",
          match: { format: "anthropic-messages", tool: "Bash", textContains: "S4_CLAUDE_DEGRADE" },
          reply: [{ type: "text", text: "CLAUDE_DEGRADE_OK" }],
        },
        // Codex rules
        {
          id: "s4-codex-image-rule",
          match: { format: "openai-responses", file: "image/*" },
          reply: [{ type: "text", text: "CODEX_IMAGE_SEEN_2048" }],
        },
        {
          id: "s4-codex-degrade-rule",
          match: { format: "openai-responses", textContains: "S4_CODEX_DEGRADE" },
          reply: [{ type: "text", text: "CODEX_DEGRADE_OK" }],
        },
      ]),
    );

    for (const agent of ["claude", "codex"] as const) {
      await emu.clearCalls();
      sandbox.clearAcpAudit(agent);

      const client = AppServerClient.start(sandbox, { agent, yolo: true });
      await client.initialize();
      const s = await client.request<{ thread: { id: string } }>("thread/start", { cwd: sandbox.workspaceDir });
      const threadId = s.thread.id;

      // Turn 1: LocalImage + Inline Image (3000x1500) -> resized to 2048x1024 HIGH_DETAIL
      const mark1 = client.mark();
      await client.request("turn/start", {
        threadId,
        input: [
          { type: "text", text: `Inspect 3000x1500 image on ${agent}` },
          { type: "localImage", path: bigPngPath },
          { type: "image", url: bigDataUrl },
        ],
      });
      const done1 = await client.waitForNotification("turn/completed", (p) => p.threadId === threadId, 30_000, mark1);
      expect((done1.params.turn as { status: string }).status).toBe("completed");
      const text1 = (done1.params.turn as { items: Array<{ type: string; text?: string }> }).items
        .filter((i) => i.type === "agentMessage")
        .map((i) => i.text ?? "")
        .join("\n");
      expect(text1).toContain(agent === "claude" ? "CLAUDE_IMAGE_SEEN_2048" : "CODEX_IMAGE_SEEN_2048");

      const acpAudit = sandbox.readAcpAudit(agent);
      const dimsList = extractAcpImageDims(acpAudit);
      expect(dimsList.length).toBe(2);
      for (const dims of dimsList) {
        expect(dims.width).toBe(2048);
        expect(dims.height).toBe(1024);
        expect(dims.mimeType).toBe("image/png");
      }

      const calls1 = await emu.getCalls();
      const imgCall = calls1.find((c) =>
        c.messages.some((m) => m.parts.some((p) => p.type === "file" && p.mediaType?.startsWith("image/"))),
      );
      expect(imgCall).toBeDefined();
      expect(
        imgCall!.matched && "id" in imgCall!.matched ? imgCall!.matched.id : undefined,
      ).toBe(agent === "claude" ? "s4-claude-image-rule" : "s4-codex-image-rule");
      const fileParts = imgCall!.messages
        .flatMap((m) => m.parts)
        .filter((p) => p.type === "file");
      expect(fileParts.length).toBe(2);
      for (const fp of fileParts) {
        expect(fp.mediaType).toBe("image/png");
        expect(fp.bytes).toBeGreaterThan(0);
        expect(fp.sha256).toMatch(/^[a-f0-9]{64}$/i);
      }

      // Turn 2: Graceful degradation for corrupt data URL + unsupported fileId reference
      // Run on a fresh thread so Turn 1's images are not carried in conversation history.
      await emu.clearCalls();
      sandbox.clearAcpAudit(agent);
      const start2 = await client.request<{ thread: { id: string } }>("thread/start", {
        cwd: sandbox.workspaceDir,
        modelProvider: agent,
      });
      const thread2Id = start2.thread.id;
      const marker = agent === "claude" ? "S4_CLAUDE_DEGRADE" : "S4_CODEX_DEGRADE";
      const mark2 = client.mark();
      await client.request("turn/start", {
        threadId: thread2Id,
        input: [
          { type: "text", text: marker },
          { type: "image", url: "data:image/png;base64,NOT_A_VALID_PNG_957" },
          { type: "image", fileId: "file-unsupported-957" },
        ],
      });
      const done2 = await client.waitForNotification("turn/completed", (p) => p.threadId === thread2Id, 30_000, mark2);
      expect((done2.params.turn as { status: string }).status).toBe("completed");

      const degradeAudit = sandbox.readAcpAudit(agent);
      const promptBlock = degradeAudit.find((e) => e.dir === "acpc->agent" && e.msg.method === "session/prompt");
      const promptParts = ((promptBlock?.msg.params as { prompt?: Array<{ type: string; text?: string }> })?.prompt ?? []);
      expect(promptParts.some((p) => p.type === "image")).toBe(false);
      expect(promptParts.some((p) => p.type === "text" && p.text?.includes("[image omitted:"))).toBe(true);
      expect(
        promptParts.some((p) => p.type === "text" && p.text?.includes("[image omitted: file references are not supported]")),
      ).toBe(true);

      const calls2 = await emu.getCalls();
      expect(calls2.some((c) => c.messages.some((m) => m.parts.some((p) => p.type === "file")))).toBe(false);

      recordEvidence({
        scenario: "S4",
        stack: `${agent} (${agent === "claude" ? "anthropic-messages" : "openai-responses"})`,
        layer: "protocol",
        title: `${agent} 3000x1500 PNG 自动缩放到 2048x1024 与损坏图 [image omitted: …] 降级`,
        status: "passed",
        assertions: [
          `ACP prompt 携带缩放后 PNG (2048x1024, ${dimsList[0].bytes} bytes, sha256=${dimsList[0].sha256.slice(0, 12)}…)`,
          `emulate match.file="image/*" 命中且 /_ai/calls 实锤收到 ${fileParts.length} 份 image/png`,
          "损坏 PNG data URL 与 fileId 引用优雅降级为 [image omitted: …] 文本且会话不崩",
        ],
        emulateSummary: summarizeEmulateCalls(calls1),
        acpSummary: summarizeAcpAudit(acpAudit),
      });

      await client.close();
    }
  });

  it("双栈 [真实 TUI 层]: 括号粘贴 3000x1500 PNG ([Image #1]) 与缩略图实锤", async () => {
    emu = await EmulateController.start();
    sandbox = createSandbox({ emulateUrl: emu.url, defaultAgent: "claude", agents: ["claude", "codex"], yolo: false });

    const bigBuf = createPngBuffer(3000, 1500);
    const tuiPngPath = join(sandbox.workspaceDir, "tui-wide.png");
    writeFileSync(tuiPngPath, bigBuf);

    await emu.setRules(
      withClaudeBgHelpers([
        {
          id: "s4-tui-claude-img",
          match: { format: "anthropic-messages", tool: "Bash", file: "image/*" },
          reply: [{ type: "text", text: "TUI_CLAUDE_IMAGE_CONFIRMED" }],
        },
        {
          id: "s4-tui-codex-img",
          match: { format: "openai-responses", file: "image/*" },
          reply: [{ type: "text", text: "TUI_CODEX_IMAGE_CONFIRMED" }],
        },
      ]),
    );

    for (const agent of ["claude", "codex"] as const) {
      await emu.clearCalls();
      sandbox.clearAcpAudit(agent);

      const tui = TuiSession.start(sandbox, { args: ["-a", agent] });
      try {
        // Wait for StartupDraft (model: loading / plain_text composer) to hand off to live ChatWidget
        const idle = await tui.waitForReadyIdle(30_000);
        assertDefaultHeader(idle, tui);
        assertComposerUnlocked(tui);

        // Paste PNG path via bracketed paste -> TUI attaches [Image #1] pill
        await tui.pasteText(tuiPngPath);
        await tui.waitForText("[Image #1]", 10_000);
        await tui.captureFrame(`s4-${agent}-image-pill`, "S4", agent, `S4 ${agent} TUI 粘贴大图显示 [Image #1]`);

        await tui.typeText(` inspect pasted image ${agent}`);
        await tui.pressEnter();

        const expectedReply = agent === "claude" ? "TUI_CLAUDE_IMAGE_CONFIRMED" : "TUI_CODEX_IMAGE_CONFIRMED";
        const replyScreen = await tui.waitForText(expectedReply, 30_000);
        expect(replyScreen).toContain(expectedReply);
        await tui.captureFrame(`s4-${agent}-image-reply`, "S4", agent, `S4 ${agent} TUI 图片多模态回合完成`);

        const acpAudit = sandbox.readAcpAudit(agent);
        const dimsList = extractAcpImageDims(acpAudit);
        expect(dimsList.length).toBe(1);
        expect(dimsList[0].width).toBe(2048);
        expect(dimsList[0].height).toBe(1024);

        const calls = await emu.getCalls();
        expect(calls.some((c) => c.messages.some((m) => m.parts.some((p) => p.type === "file" && p.mediaType === "image/png")))).toBe(true);

        recordEvidence({
          scenario: "S4",
          stack: `${agent} (${agent === "claude" ? "anthropic-messages" : "openai-responses"})`,
          layer: "tui",
          title: `${agent} 真实 TUI 粘贴 3000x1500 PNG 渲染 [Image #1] 并缩放传至 LLM`,
          status: "passed",
          assertions: [
            "括号粘贴 3000x1500 PNG 后输入框内渲染 [Image #1] 附件标记",
            "ACP 审计实锤发送到 agent 为 2048x1024 image/png，emulate match.file=image/* 命中并返回文本",
          ],
          frameIds: [`s4-${agent}-image-pill`, `s4-${agent}-image-reply`],
        });

        await tui.pressCtrlD();
        await tui.waitForExit(10_000);
      } finally {
        await tui.dispose();
      }
    }
  });
});
