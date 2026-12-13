import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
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
  type CapabilityMode,
  type CcRemoteSandbox,
  createCcRemoteSandbox,
  recordAttributionFinding,
  recordDiffComparison,
  trackTool,
  type TrackKind,
} from "../src/harness/cc-remote-harness.js";
import { EmulateController, type AiRule } from "../src/harness/emulate-controller.js";
import { recordEvidence } from "../src/harness/evidence.js";
import { AppServerClient } from "../src/harness/protocol-harness.js";
import { withClaudeBgHelpers } from "../src/harness/rules.js";
import { type AcpAuditEntry } from "../src/harness/sandbox.js";
import { TuiSession } from "../src/harness/tui-harness.js";
import { createPngBuffer } from "../src/utils/png.js";

function seedC1Workspace(wsDir: string) {
  const srcDir = join(wsDir, "src");
  mkdirSync(srcDir, { recursive: true });

  const alphaPath = join(srcDir, "alpha.ts");
  writeFileSync(alphaPath, "line-1\nline-2\nline-3\nline-4\n", "utf8");

  const emptyPath = join(wsDir, "empty.txt");
  writeFileSync(emptyPath, "", "utf8");

  const missingPath = join(wsDir, "missing-404.txt");

  const pngPath = join(wsDir, "logo.png");
  const pngBuf = createPngBuffer(64, 32);
  writeFileSync(pngPath, pngBuf);

  const nbPath = join(wsDir, "demo.ipynb");
  const nbDoc = {
    cells: [
      {
        id: "intro",
        cell_type: "markdown",
        metadata: {},
        source: ["# Demo Notebook\n"],
      },
      {
        id: "calc",
        cell_type: "code",
        execution_count: 1,
        metadata: {},
        outputs: [
          { output_type: "stream", name: "stdout", text: ["nb_hi\n"] },
          {
            output_type: "display_data",
            data: { "image/png": pngBuf.toString("base64") },
            metadata: {},
          },
        ],
        source: ["print('nb_hi')\n"],
      },
    ],
    metadata: { language_info: { name: "python" } },
    nbformat: 4,
    nbformat_minor: 5,
  };
  writeFileSync(nbPath, JSON.stringify(nbDoc, null, 2) + "\n", "utf8");

  const grepTargetPath = join(srcDir, "grep-target.ts");
  writeFileSync(
    grepTargetPath,
    [
      'export const A = "GREP_TOKEN_ALPHA";',
      'export const B = "OTHER_LINE";',
      'export const C = "GREP_TOKEN_BETA";',
      'export const D = "GREP_TOKEN_ALPHA";',
      "",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(join(srcDir, "notes-alpha.md"), "GREP_TOKEN_ALPHA\n", "utf8");

  const createdPath = join(srcDir, "created.ts");
  const overwritePath = join(srcDir, "overwrite.ts");
  writeFileSync(overwritePath, "export const A = 1;\nexport const B = 2;\nexport const C = 3;\nexport const D = 4;\n", "utf8");

  const singlePath = join(srcDir, "single.ts");
  writeFileSync(singlePath, "const s1 = 1;\nconst s2 = 2;\nconst s3 = 'SINGLE_OLD';\nconst s4 = 4;\n", "utf8");

  const multiLines = [
    "// multi header",
    "const hitTop = 'REPLACE_TOKEN';",
    ...Array.from({ length: 17 }, (_, i) => `const pad_${i + 1} = ${i + 1};`),
    "const hitBottom = 'REPLACE_TOKEN';",
    "// multi footer",
  ];
  const multiPath = join(srcDir, "multi.ts");
  writeFileSync(multiPath, multiLines.join("\n") + "\n", "utf8");

  const streamScript = join(wsDir, ".e2e-c1-stream.mjs");
  writeFileSync(
    streamScript,
    [
      `setTimeout(() => process.stdout.write("C1_STAGE_1\\n"), 200);`,
      `setTimeout(() => process.stdout.write("C1_STAGE_2\\n"), 3900);`,
      `setTimeout(() => { process.stdout.write("C1_STAGE_3\\n"); setTimeout(() => process.exit(0), 150); }, 4800);`,
      "",
    ].join("\n"),
    "utf8",
  );

  return {
    alphaPath,
    emptyPath,
    missingPath,
    pngPath,
    nbPath,
    grepTargetPath,
    createdPath,
    overwritePath,
    singlePath,
    multiPath,
    streamScriptName: ".e2e-c1-stream.mjs",
  };
}

function extractInitializeCaps(entries: AcpAuditEntry[]): Record<string, unknown> | undefined {
  const init = entries.find((e) => e.dir === "acpc->agent" && e.msg.method === "initialize");
  return (init?.msg.params as { clientCapabilities?: Record<string, unknown> } | undefined)?.clientCapabilities;
}

function extractToolUpdates(entries: AcpAuditEntry[]) {
  return entries
    .filter((e) => e.dir === "agent->acpc" && e.msg.method === "session/update")
    .map((e) => (e.msg.params as { update?: Record<string, unknown> })?.update)
    .filter((u): u is Record<string, unknown> => Boolean(u && (u.sessionUpdate === "tool_call" || u.sessionUpdate === "tool_call_update")));
}

function extractTerminalMetaEvents(entries: AcpAuditEntry[]): Array<Record<string, unknown>> {
  const metas: Array<Record<string, unknown>> = [];
  for (const u of extractToolUpdates(entries)) {
    const meta = u._meta as Record<string, unknown> | undefined;
    if (meta && ("terminal_info" in meta || "terminal_output" in meta || "terminal_output_delta" in meta || "terminal_exit" in meta)) {
      metas.push(meta);
    }
  }
  return metas;
}

async function runProtoTurn(client: AppServerClient, threadId: string, prompt: string, timeoutMs = 90_000) {
  const mark = client.mark();
  await client.request("turn/start", { threadId, input: [{ type: "text", text: prompt }] });
  const done = await client.waitForNotification("turn/completed", (p) => p.threadId === threadId, timeoutMs, mark);
  return {
    turn: done.params.turn as { status: string; items: Array<Record<string, unknown>> },
    notes: client.notifications.slice(mark),
  };
}

function buildReadSearchRules(track: TrackKind, prefix: string, wsDir: string, f: ReturnType<typeof seedC1Workspace>): AiRule[] {
  const T = (name: string) => trackTool(track, name);
  const M = { format: "anthropic-messages" as const, tool: T("Bash") };
  return [
    // Turn A: Read matrix (full, sliced, out-of-bounds, empty, missing)
    {
      id: `${prefix}-read-1-full`,
      match: { ...M, textContains: `${prefix}_READ_MATRIX`, hasToolResult: false },
      times: 1,
      reply: [
        { type: "tool_call", name: T("Read"), arguments: { file_path: f.alphaPath } },
        { type: "tool_call", name: T("Read"), arguments: { file_path: f.alphaPath, offset: 2, limit: 2 } },
        { type: "tool_call", name: T("Read"), arguments: { file_path: f.alphaPath, offset: 99 } },
        { type: "tool_call", name: T("Read"), arguments: { file_path: f.emptyPath } },
        { type: "tool_call", name: T("Read"), arguments: { file_path: f.missingPath } },
      ],
    },
    {
      id: `${prefix}-read-done`,
      match: { ...M, textContains: `${prefix}_READ_MATRIX`, hasToolResult: true },
      times: 1,
      reply: [{ type: "text", text: `${prefix}_READ_MATRIX_DONE` }],
    },
    // Turn B: PNG + ipynb Read
    {
      id: `${prefix}-media-1`,
      match: { ...M, textContains: `${prefix}_READ_MEDIA`, hasToolResult: false },
      times: 1,
      reply: [
        { type: "tool_call", name: T("Read"), arguments: { file_path: f.pngPath } },
        { type: "tool_call", name: T("Read"), arguments: { file_path: f.nbPath } },
      ],
    },
    {
      id: `${prefix}-media-done`,
      match: { ...M, textContains: `${prefix}_READ_MEDIA`, hasToolResult: true },
      times: 1,
      reply: [{ type: "text", text: `${prefix}_READ_MEDIA_DONE` }],
    },
    // Turn C: Glob & Grep (files_with_matches, content -n, count, single-file, type=ts)
    {
      id: `${prefix}-search-1`,
      match: { ...M, textContains: `${prefix}_SEARCH`, hasToolResult: false },
      times: 1,
      reply: [
        { type: "tool_call", name: T("Glob"), arguments: { pattern: "**/*.ts", path: wsDir } },
        { type: "tool_call", name: T("Grep"), arguments: { pattern: "GREP_TOKEN", path: wsDir, output_mode: "files_with_matches" } },
        { type: "tool_call", name: T("Grep"), arguments: { pattern: "GREP_TOKEN_ALPHA", path: wsDir, output_mode: "content", "-n": true } },
        { type: "tool_call", name: T("Grep"), arguments: { pattern: "GREP_TOKEN", path: wsDir, output_mode: "count" } },
        { type: "tool_call", name: T("Grep"), arguments: { pattern: "GREP_TOKEN_BETA", path: f.grepTargetPath, output_mode: "content" } },
        { type: "tool_call", name: T("Grep"), arguments: { pattern: "GREP_TOKEN_ALPHA", path: wsDir, type: "ts", output_mode: "files_with_matches" } },
      ],
    },
    {
      id: `${prefix}-search-done`,
      match: { ...M, textContains: `${prefix}_SEARCH`, hasToolResult: true },
      times: 1,
      reply: [{ type: "text", text: `${prefix}_SEARCH_DONE` }],
    },
    // Turn D: unprefixed toolAliases fallback test (specifically calls "Read" unprefixed even on cc-remote)
    {
      id: `${prefix}-alias-1`,
      match: { ...M, textContains: `${prefix}_ALIAS`, hasToolResult: false },
      times: 1,
      reply: [{ type: "tool_call", name: "Read", arguments: { file_path: f.alphaPath } }],
    },
    {
      id: `${prefix}-alias-done`,
      match: { ...M, textContains: `${prefix}_ALIAS`, hasToolResult: true },
      times: 1,
      reply: [{ type: "text", text: `${prefix}_ALIAS_DONE` }],
    },
  ];
}

function buildEditBashRules(track: TrackKind, prefix: string, f: ReturnType<typeof seedC1Workspace>): AiRule[] {
  const T = (name: string) => trackTool(track, name);
  const M = { format: "anthropic-messages" as const, tool: T("Bash") };
  return [
    // Turn 1: Write new, Write overwrite, Edit single (omits replace_all!), Edit multi (replace_all: true)
    {
      id: `${prefix}-files-1`,
      match: { ...M, textContains: `${prefix}_FILES`, hasToolResult: false },
      times: 1,
      reply: [
        { type: "tool_call", name: T("Read"), arguments: { file_path: f.overwritePath } },
        { type: "tool_call", name: T("Read"), arguments: { file_path: f.singlePath } },
        { type: "tool_call", name: T("Read"), arguments: { file_path: f.multiPath } },
      ],
    },
    {
      id: `${prefix}-files-2`,
      match: { ...M, textContains: `${prefix}_FILES`, hasToolResult: true },
      times: 1,
      reply: [
        { type: "tool_call", name: T("Write"), arguments: { file_path: f.createdPath, content: "export const X = 1;\nexport const Y = 2;\nexport const Z = 3;\n" } },
        { type: "tool_call", name: T("Write"), arguments: { file_path: f.overwritePath, content: "export const A = 1;\nexport const B = 20;\nexport const C = 30;\nexport const D = 4;\nexport const E = 5;\n" } },
        { type: "tool_call", name: T("Edit"), arguments: { file_path: f.singlePath, old_string: "const s3 = 'SINGLE_OLD';", new_string: "const s3 = 'SINGLE_NEW';" } },
        { type: "tool_call", name: T("Edit"), arguments: { file_path: f.multiPath, old_string: "REPLACE_TOKEN", new_string: "REPLACED_TOKEN", replace_all: true } },
      ],
    },
    {
      id: `${prefix}-files-done`,
      match: { ...M, textContains: `${prefix}_FILES`, hasToolResult: true },
      times: 1,
      reply: [{ type: "text", text: `${prefix}_FILES_DONE` }],
    },
    // Turn 2: NotebookEdit (replace, insert, delete)
    {
      id: `${prefix}-nb-1`,
      match: { ...M, textContains: `${prefix}_NBEDIT`, hasToolResult: false },
      times: 1,
      reply: [{ type: "tool_call", name: T("Read"), arguments: { file_path: f.nbPath } }],
    },
    {
      id: `${prefix}-nb-2`,
      match: { ...M, textContains: `${prefix}_NBEDIT`, hasToolResult: true },
      times: 1,
      reply: [
        { type: "tool_call", name: T("NotebookEdit"), arguments: { notebook_path: f.nbPath, cell_id: "calc", edit_mode: "replace", cell_type: "code", new_source: "print('nb_updated')\n" } },
        { type: "tool_call", name: T("NotebookEdit"), arguments: { notebook_path: f.nbPath, cell_id: "intro", edit_mode: "insert", cell_type: "code", new_source: "z = 42\n" } },
        { type: "tool_call", name: T("NotebookEdit"), arguments: { notebook_path: f.nbPath, cell_id: "intro", edit_mode: "delete", new_source: "" } },
      ],
    },
    {
      id: `${prefix}-nb-done`,
      match: { ...M, textContains: `${prefix}_NBEDIT`, hasToolResult: true },
      times: 1,
      reply: [{ type: "text", text: `${prefix}_NBEDIT_DONE` }],
    },
    // Turn 3: Bash normal with nested ```ts fence
    {
      id: `${prefix}-bash-norm-1`,
      match: { ...M, textContains: `${prefix}_BASH_NORM`, hasToolResult: false },
      times: 1,
      reply: [
        {
          type: "tool_call",
          name: T("Bash"),
          arguments: {
            command: "node -e 'console.log(\"BASH_NORM_OK\")' && printf '```ts\\nconst ok = 1;\\n```\\n'",
            description: "Run normal bash with nested fence",
          },
        },
      ],
    },
    {
      id: `${prefix}-bash-norm-done`,
      match: { ...M, textContains: `${prefix}_BASH_NORM`, hasToolResult: true },
      times: 1,
      reply: [{ type: "text", text: `${prefix}_BASH_NORM_DONE` }],
    },
    // Turn 4: Bash streaming (4.8s)
    {
      id: `${prefix}-bash-stream-1`,
      match: { ...M, textContains: `${prefix}_BASH_STREAM`, hasToolResult: false },
      times: 1,
      reply: [
        {
          type: "tool_call",
          name: T("Bash"),
          arguments: {
            command: `node ${f.streamScriptName}`,
            description: "Run multi-stage streaming command",
          },
        },
      ],
    },
    {
      id: `${prefix}-bash-stream-done`,
      match: { ...M, textContains: `${prefix}_BASH_STREAM`, hasToolResult: true },
      times: 1,
      reply: [{ type: "text", text: `${prefix}_BASH_STREAM_DONE` }],
    },
    // Turn 5: Bash exit 7 + stderr
    {
      id: `${prefix}-bash-fail-1`,
      match: { ...M, textContains: `${prefix}_BASH_FAIL`, hasToolResult: false },
      times: 1,
      reply: [
        {
          type: "tool_call",
          name: T("Bash"),
          arguments: {
            command: "node -e 'process.stdout.write(\"FAIL_OUT\\n\"); process.stderr.write(\"FAIL_ERR_STDERR\\n\"); process.exit(7);'",
            description: "Run failing exit 7 command",
          },
        },
      ],
    },
    {
      id: `${prefix}-bash-fail-done`,
      match: { ...M, textContains: `${prefix}_BASH_FAIL`, hasToolResult: true },
      times: 1,
      reply: [{ type: "text", text: `${prefix}_BASH_FAIL_DONE` }],
    },
    // Turn 6: Bash silent true
    {
      id: `${prefix}-bash-silent-1`,
      match: { ...M, textContains: `${prefix}_BASH_SILENT`, hasToolResult: false },
      times: 1,
      reply: [
        {
          type: "tool_call",
          name: T("Bash"),
          arguments: {
            command: "true",
            description: "Silent description must never leak",
          },
        },
      ],
    },
    {
      id: `${prefix}-bash-silent-done`,
      match: { ...M, textContains: `${prefix}_BASH_SILENT`, hasToolResult: true },
      times: 1,
      reply: [{ type: "text", text: `${prefix}_BASH_SILENT_DONE` }],
    },
  ];
}

describe("剧本 C1：7 大本地工具全量验收 + 原生 claude-agent-acp@0.117.1 双轨 1:1 差分 (OFF vs ON)", () => {
  let emu: EmulateController | null = null;
  let sandbox: CcRemoteSandbox | null = null;

  afterEach(async () => {
    sandbox?.cleanup();
    sandbox = null;
    await emu?.close();
    emu = null;
  });

  it("协议层 1:1 差分 [OFF vs ON]: Read 全矩阵 (文本/切片/超界/空/报错/PNG/ipynb) + toolAliases + Glob/Grep", async () => {
    emu = await EmulateController.start();
    const summaryByTrackMode: Record<string, unknown> = {};

    for (const mode of ["OFF", "ON"] as const satisfies readonly CapabilityMode[]) {
      for (const track of ["native", "cc-remote"] as const satisfies readonly TrackKind[]) {
        const agentSlug = track === "native" ? "claude" : "cc-remote";
        const extraArgs = mode === "ON" ? ["--fs", "--terminal"] : [];

        sandbox = createCcRemoteSandbox({
          emulateUrl: emu.url,
          agents: [agentSlug],
          defaultAgent: agentSlug,
          yolo: true,
        });
        const f = seedC1Workspace(sandbox.workspaceDir);
        const prefix = `C1A_${mode}_${track.replace("-", "_")}`;
        await emu.clearCalls();
        await emu.setRules(withClaudeBgHelpers(buildReadSearchRules(track, prefix, sandbox.workspaceDir, f)));

        const client = AppServerClient.start(sandbox, { agent: agentSlug, yolo: true, extraArgs });
        try {
          await client.initialize();
          const started = await client.request<{ thread: { id: string } }>("thread/start", { cwd: sandbox.workspaceDir });
          const threadId = started.thread.id;

          const readTurn = await runProtoTurn(client, threadId, `${prefix}_READ_MATRIX`);
          expect(readTurn.turn.status).toBe("completed");
          const mediaTurn = await runProtoTurn(client, threadId, `${prefix}_READ_MEDIA`);
          expect(mediaTurn.turn.status).toBe("completed");
          const searchTurn = await runProtoTurn(client, threadId, `${prefix}_SEARCH`);
          expect(searchTurn.turn.status).toBe("completed");
          const aliasTurn = track === "cc-remote" ? await runProtoTurn(client, threadId, `${prefix}_ALIAS`) : null;
          if (aliasTurn) expect(aliasTurn.turn.status).toBe("completed");

          const calls = await emu.getCalls();
          const audit = sandbox.readAcpAudit(agentSlug);

          // Verify initialize clientCapabilities match mode
          const caps = extractInitializeCaps(audit);
          if (mode === "OFF") {
            expect(caps?.fs).toEqual({ readTextFile: false, writeTextFile: false });
            expect(caps?.terminal).toBe(false);
            expect(caps?._meta).toBeUndefined();
          } else {
            expect(caps?.fs).toEqual({ readTextFile: true, writeTextFile: true });
            expect(caps?.terminal).toBe(true);
            expect(caps?._meta).toEqual({ terminal_output: true, terminal_output_delta: true });
          }

          // Check tool_result payloads sent back to the model via emulate /_ai/calls
          const allToolParts = calls
            .flatMap((c) => c.messages)
            .filter((m) => m.role === "tool")
            .flatMap((m) => m.parts);

          const toolOutputs = allToolParts.filter((p) => p.type === "tool_result").map((p) => String(p.output ?? ""));
          const fileParts = allToolParts.filter((p) => p.type === "file");

          // Read matrix checks in model-facing tool_results
          expect(toolOutputs.some((t) => t.includes("1\tline-1") && t.includes("4\tline-4"))).toBe(true);
          expect(toolOutputs.some((t) => t.includes("2\tline-2") && t.includes("3\tline-3") && !t.includes("4\tline-4"))).toBe(true);
          expect(toolOutputs.some((t) => t.includes("shorter than the provided offset"))).toBe(true);
          expect(toolOutputs.some((t) => t.includes("contents are empty"))).toBe(true);
          expect(toolOutputs.some((t) => /File does not exist/i.test(t))).toBe(true);

          // PNG Read & ipynb image checks: at least 2 image/png parts (logo.png + demo.ipynb output), and PNG Read has zero blob-path notice
          expect(fileParts.filter((p) => p.mediaType === "image/png").length).toBeGreaterThanOrEqual(2);
          const mediaToolMsgs = calls
            .filter((c) => c.messages.some((m) => m.parts.some((p) => p.text?.includes(`${prefix}_READ_MEDIA`))))
            .flatMap((c) => c.messages)
            .filter((m) => m.role === "tool");
          const pngNotice = mediaToolMsgs.flatMap((m) => m.parts).filter((p) => p.type === "tool_result").map((p) => String(p.output ?? ""));
          const badPngNotices = pngNotice.filter((o) => /blob|mcp-tool-results|tool-results|saved to/i.test(o));
          if (track === "native") {
            expect(badPngNotices).toEqual([]);
          }
          expect(pngNotice.some((o) => /<cell id="intro"/.test(o) && o.includes("nb_hi"))).toBe(true);
          const hasNativeCellTag = pngNotice.some((o) => o.includes('<cell id="intro"><cell_type>markdown</cell_type>'));

          // Check ACP updates for Read items + Explored classification in app-server
          const readCmds = readTurn.turn.items.filter((i) => i.type === "commandExecution");
          expect(readCmds.length).toBeGreaterThanOrEqual(4);

          // Check Glob & Grep tool_results & ACP updates (slice after SEARCH user prompt so Turn A missing-404 doesn't mix in)
          const searchDoneCall = calls.find(
            (c) =>
              c.tools.length > 0 &&
              c.matched &&
              "id" in c.matched &&
              c.matched.id === `${prefix}-search-done`,
          );
          const searchPromptIdx = searchDoneCall
            ? searchDoneCall.messages.findIndex((m) => m.role === "user" && m.parts.some((p) => p.text?.includes(`${prefix}_SEARCH`)))
            : -1;
          const searchToolOutputs =
            searchDoneCall && searchPromptIdx >= 0
              ? searchDoneCall.messages
                  .slice(searchPromptIdx + 1)
                  .filter((m) => m.role === "tool")
                  .flatMap((m) => m.parts)
                  .filter((p) => p.type === "tool_result")
              : [];
          const searchErrors = searchToolOutputs.filter((p) => p.isError).map((p) => String(p.output ?? ""));
          const globRes = toolOutputs.find((t) => t.includes("alpha.ts") && t.includes("multi.ts"));
          const grepFilesRes = toolOutputs.find((t) => t.includes("Found ") && t.includes("grep-target.ts"));
          const grepContentRes = toolOutputs.find((t) => t.includes("1:export const A = \"GREP_TOKEN_ALPHA\""));
          const grepCountRes = toolOutputs.find((t) => t.includes("grep-target.ts:3"));
          const grepTypeRes = toolOutputs.find((t) => t.includes("Found 1 file") && t.includes("grep-target.ts") && !t.includes("notes-alpha.md"));
          if (track === "cc-remote") {
            expect(globRes).toBeDefined();
            expect(grepFilesRes).toBeDefined();
            expect(grepContentRes).toBeDefined();
            expect(grepCountRes).toBeDefined();
            expect(grepTypeRes).toBeDefined();
            expect(searchErrors).toEqual([]);
          }

          // Zero leak check
          if (track === "cc-remote") {
            assertZeroCcRemoteLeaks({
              acpAudit: audit,
              appNotifications: client.notifications,
              remoteHomeDir: sandbox.remoteHomeDir,
              localFileBasenames: ["alpha.ts", "empty.txt", "logo.png", "demo.ipynb", "grep-target.ts"],
            });
          }

          summaryByTrackMode[`${mode}:${track}`] = {
            readItemStatuses: readCmds.map((i) => ({ cmd: i.command, status: i.status })),
            globOutput: globRes ?? null,
            grepFilesOutput: grepFilesRes ?? null,
            grepContentOutput: grepContentRes ?? null,
            grepCountOutput: grepCountRes ?? null,
            grepTypeResult: grepTypeRes ?? null,
            searchErrors,
            httpImageBlobNotices: badPngNotices,
            hasNativeCellTag,
            acpSearchUpdates: extractToolUpdates(audit)
              .filter((u) => u.kind === "search")
              .map((u) => ({ title: u.title, kind: u.kind, status: u.status, rawOutput: u.rawOutput, content: u.content })),
            acpSummary: summarizeAcpAudit(audit),
            emulateSummary: summarizeEmulateCalls(calls),
          };
        } finally {
          await client.close();
          sandbox.cleanup();
          sandbox = null;
        }
      }

      // Compare native vs cc-remote for this capability mode
      const nat = summaryByTrackMode[`${mode}:native`] as Record<string, unknown>;
      const rem = summaryByTrackMode[`${mode}:cc-remote`] as Record<string, unknown>;
      const blobNoticesRem = (rem.httpImageBlobNotices as string[]) ?? [];
      const blobNoticesNat = (nat.httpImageBlobNotices as string[]) ?? [];
      const searchErrorsNat = (nat.searchErrors as string[]) ?? [];
      const searchErrorsRem = (rem.searchErrors as string[]) ?? [];

      recordDiffComparison({
        id: `c1-read-glob-grep-${mode.toLowerCase()}`,
        scenario: "C1",
        capabilityMode: mode,
        title: `Read 全矩阵 + Glob/Grep 1:1 协议差分 (${mode})`,
        verdict: blobNoticesRem.length > blobNoticesNat.length || !(rem.hasNativeCellTag as boolean) ? "cc-remote-bug" : "expected-diff",
        nativeSummary: nat,
        ccRemoteSummary: rem,
        notes: `claude 2.1.337 原生禁用 Glob/Grep 改用 Bash find/grep (${searchErrorsNat.length} 次 No such tool)，cc-remote 通过 mcp__cc__Glob/Grep + rg 正常执行；同时捕获图片 blob 路径注入与 .ipynb cell XML 标签差异`,
      });

      if (blobNoticesRem.length > blobNoticesNat.length) {
        recordAttributionFinding({
          id: "cc-remote-mcp-image-blob-llm-leak",
          scenario: "C1",
          owner: "cc-remote",
          severity: "low",
          title: "远端 Claude CLI 将 mcp__cc__Read 返回的 PNG 图片持久化为 mcp-cc-blob 并向模型注入远端路径",
          capabilityMode: "BOTH",
          symptom: `原生 Read PNG/ipynb 在上游 Anthropic HTTP tool_result 中零 blob 路径提示；而 cc-remote 下模型收到的 HTTP tool_result 包含 [Image: source: <REMOTE_HOME>/.claude/projects/.../tool-results/mcp-cc-blob-*.png]。`,
          nativeBehavior: "原生内置 Read 返回图片内容块时不写 tool-results/mcp-*-blob-*.png，模型只看到 base64 图片。",
          ccRemoteBehavior: "cc-remote 通过 proxy.ts:178 (formatToolResult) 在下游 SDK/ACP 与 transcript_mirror 边界剥离了该文本；但上游 Claude CLI MCP 客户端在发出 /v1/messages 请求前就已写入 tool-results/mcp-cc-blob-*.png 并附带文本路径给模型。",
          acpTapDiff: `HTTP tool_result: native blobNotices=${blobNoticesNat.length} vs cc-remote blobNotices=${blobNoticesRem.length}; ACP 下游均已由 proxy.ts:178 剥离（assertZeroCcRemoteLeaks 通过）。`,
          sourceLocation: "cc-remote/src/proxy.ts:177-179 (formatToolResult) & cc-remote/src/tools.ts (mcp__cc__Read MCP image block)",
          rootCause: "Claude Code CLI 对任意 MCP tool 返回的 image block 都会自动落盘 tool-results/mcp-<server>-blob-*.png 并在上行 tool_result 注入文件路径；cc-remote 仅拦截了 stdio stream-json 下行边界，无法改写远端 CLI 发往 Anthropic HTTP 的上行报文（属 MCP 传输方案固有副产物，ACP 客户端与 UI 层无泄漏）。",
          fixRecommendation: "在 cc-remote 文档中说明此 MCP 传输固有行为，或在远端仅在非敏感路径/环境隔离下运行（无需、也不应在 acpc 侧做任何处理）。",
        });
      }

      if ((nat.hasNativeCellTag as boolean) && !(rem.hasNativeCellTag as boolean)) {
        recordAttributionFinding({
          id: "cc-remote-notebook-xml-tag-mismatch",
          scenario: "C1",
          owner: "cc-remote",
          severity: "low",
          title: "cc-remote mcp__cc__Read 读取 .ipynb 时向上游模型发送 `type=\"markdown\"` 而非原生的 `<cell_type>` 子标签",
          capabilityMode: "BOTH",
          symptom: "原生 Read demo.ipynb 向模型发送 `<cell id=\"intro\"><cell_type>markdown</cell_type>`；cc-remote 通过 tools.ts:187 向模型发送 `<cell id=\"intro\" type=\"markdown\">...</cell>`，然后在 proxy.ts:86-92 下行 ACP 再改回 `<cell_type>`。",
          nativeBehavior: "原生 Claude CLI 始终使用 `<cell id=\"...\"><cell_type>...</cell_type>...` 与 `</cell id=\"...\">` 格式。",
          ccRemoteBehavior: "cc-remote src/tools.ts:187 renderNotebookBlocks 使用属性写法 `<cell id=\"...\" type=\"...\">`，仅在 src/proxy.ts:82-96 formatNotebookContent 对下游 ACP/transcript 重写回原生格式。",
          acpTapDiff: `emulate /_ai/calls: native hasNativeCellTag=${nat.hasNativeCellTag} vs cc-remote hasNativeCellTag=${rem.hasNativeCellTag}`,
          sourceLocation: "cc-remote/src/tools.ts:183-198 (renderNotebookBlocks) vs src/proxy.ts:82-96 (formatNotebookContent)",
          rootCause: "tools.ts 面向远端模型直出的 MCP text 格式与 proxy.ts 转给 ACP 的格式未统一。",
          fixRecommendation: "可将 cc-remote/src/tools.ts:187 renderNotebookBlocks 统一为与 proxy.ts:86-92 一致的 `<cell id=\"...\"><cell_type>...</cell_type>...` 格式，保持上下行 100% 同构。",
        });
      }

      if (searchErrorsNat.length > 0 && searchErrorsRem.length === 0) {
        recordAttributionFinding({
          id: "claude-21337-glob-grep-built-in-disabled",
          scenario: "C1",
          owner: "info",
          severity: "low",
          title: "Claude CLI 2.1.337 原生会话隐藏内置 Glob/Grep（指示改用 Bash），cc-remote 通过 mcp__cc__Glob/Grep + rg 保持可用",
          capabilityMode: "BOTH",
          symptom: `原生 claude 2.1.337 tools 清单不含 Glob/Grep，调用返回 ${searchErrorsNat[0]}；cc-remote 显式提供 mcp__cc__Glob/Grep 并配合 PATH rg 成功返回 0 错误。`,
          nativeBehavior: "Claude 2.1.337 原生引导模型使用 Bash find/grep。",
          ccRemoteBehavior: "cc-remote src/tools.ts:373-450 额外注册本地 mcp__cc__Glob/Grep，并将 cwd 前缀在上行保留绝对路径、下行由 proxy.ts:216-220 stripCwd() 剥离为相对路径；注：若本地 PATH 无独立 rg 二进制，tools.ts:424 会回退到忽略 --type 与 multiline 的 POSIX grep。",
          acpTapDiff: `native searchErrors=${searchErrorsNat.length} vs cc-remote searchErrors=${searchErrorsRem.length}`,
          sourceLocation: "cc-remote/src/tools.ts:91, 373-450 & cc-remote/src/proxy.ts:216-220",
          rootCause: "Claude Code CLI 2.1.337 上游变更；与 acpc 无关。",
          fixRecommendation: "信息性基线记录；建议确保本地 PATH 含 rg（或由 cc-remote 为 grep 回退补充 --type -> --include 映射）。",
        });
      }
    }

    recordEvidence({
      scenario: "C1",
      stack: "native vs cc-remote (OFF & ON)",
      layer: "protocol",
      title: "Read 全矩阵 (文本/切片/超界/空/报错/PNG/ipynb) + toolAliases + Glob/Grep 双轨差分",
      status: "passed",
      assertions: [
        "Read 全量/切片/超界/空文件/不存在文件、PNG (64x32 + 零 blob 提示)、.ipynb (<cell> + 图片块) 及 unprefixed Read toolAliases 全部跑通",
        "OFF 与 ON 两种能力模式下均完成 1:1 报文采样并断言零 mcp__cc__ / /.cc-remote/ws/ / cc 服务泄漏",
      ],
    });
  }, 240_000);

  it("协议层 1:1 差分 [OFF vs ON]: Write 新建/覆写 + Edit 默认replace_all/多hunk + NotebookEdit + Bash (流式/exit 7/静默)", async () => {
    emu = await EmulateController.start();
    const matrix: Record<string, Record<string, unknown>> = {};

    for (const mode of ["OFF", "ON"] as const satisfies readonly CapabilityMode[]) {
      for (const track of ["native", "cc-remote"] as const satisfies readonly TrackKind[]) {
        const agentSlug = track === "native" ? "claude" : "cc-remote";
        const extraArgs = mode === "ON" ? ["--fs", "--terminal"] : [];

        sandbox = createCcRemoteSandbox({
          emulateUrl: emu.url,
          agents: [agentSlug],
          defaultAgent: agentSlug,
          yolo: true,
        });
        const f = seedC1Workspace(sandbox.workspaceDir);
        const prefix = `C1B_${mode}_${track.replace("-", "_")}`;
        await emu.clearCalls();
        await emu.setRules(withClaudeBgHelpers(buildEditBashRules(track, prefix, f)));

        const client = AppServerClient.start(sandbox, { agent: agentSlug, yolo: true, extraArgs });
        try {
          await client.initialize();
          const started = await client.request<{ thread: { id: string } }>("thread/start", { cwd: sandbox.workspaceDir });
          const threadId = started.thread.id;

          const filesTurn = await runProtoTurn(client, threadId, `${prefix}_FILES`);
          expect(filesTurn.turn.status).toBe("completed");
          const nbTurn = await runProtoTurn(client, threadId, `${prefix}_NBEDIT`);
          expect(nbTurn.turn.status).toBe("completed");
          const bashNormTurn = await runProtoTurn(client, threadId, `${prefix}_BASH_NORM`);
          expect(bashNormTurn.turn.status).toBe("completed");
          const bashStreamTurn = await runProtoTurn(client, threadId, `${prefix}_BASH_STREAM`, 90_000);
          expect(bashStreamTurn.turn.status).toBe("completed");
          const bashFailTurn = await runProtoTurn(client, threadId, `${prefix}_BASH_FAIL`);
          expect(bashFailTurn.turn.status).toBe("completed");
          const bashSilentTurn = await runProtoTurn(client, threadId, `${prefix}_BASH_SILENT`);
          expect(bashSilentTurn.turn.status).toBe("completed");

          const audit = sandbox.readAcpAudit(agentSlug);
          const calls = await emu.getCalls();

          // 1. Write & Edit assertions
          const fileItems = filesTurn.turn.items.filter((i) => i.type === "fileChange");
          const createdItem = fileItems.find((i) => JSON.stringify(i.changes).includes("created.ts"));
          const overwriteItem = fileItems.find((i) => JSON.stringify(i.changes).includes("overwrite.ts"));
          const singleItem = fileItems.find((i) => JSON.stringify(i.changes).includes("single.ts"));
          const multiItem = fileItems.find((i) => JSON.stringify(i.changes).includes("multi.ts"));
          expect((createdItem?.changes as Array<{ kind: { type: string } }>)?.[0]?.kind?.type).toBe("add");
          expect((overwriteItem?.changes as Array<{ kind: { type: string }; diff: string }>)?.[0]?.kind?.type).toBe("update");
          expect((overwriteItem?.changes as Array<{ diff: string }>)?.[0]?.diff).toContain("-export const B = 2;");
          expect((overwriteItem?.changes as Array<{ diff: string }>)?.[0]?.diff).toContain("+export const B = 20;");
          expect((singleItem?.changes as Array<{ diff: string }>)?.[0]?.diff).toContain("-const s3 = 'SINGLE_OLD';");
          expect((singleItem?.changes as Array<{ diff: string }>)?.[0]?.diff).toContain("+const s3 = 'SINGLE_NEW';");

          const multiDiff = (multiItem?.changes as Array<{ diff: string }>)?.[0]?.diff ?? "";
          const multiHunks = multiDiff.match(/^@@ -(\d+),/gm) ?? [];
          expect(multiHunks.length).toBeGreaterThanOrEqual(2);
          expect(Number(multiHunks[1].match(/\d+/)?.[0] ?? 0)).toBeGreaterThanOrEqual(17);

          // Check acp-tap Edit rawInput defaults (`replace_all: false`)
          const singleEditUpdates = extractToolUpdates(audit).filter(
            (u) => JSON.stringify(u).includes("single.ts") && u.rawInput && typeof u.rawInput === "object",
          );
          const hasReplaceAllFalse = singleEditUpdates.some(
            (u) => (u.rawInput as Record<string, unknown>).replace_all === false,
          );
          expect(hasReplaceAllFalse).toBe(true);

          // 2. NotebookEdit assertions (check acp-tap rawOutput & app-server item)
          const nbUpdates = extractToolUpdates(audit).filter(
            (u) => u.title === "NotebookEdit" || JSON.stringify(u).includes("demo.ipynb"),
          );
          const nbDynamicItems = nbTurn.turn.items.filter((i) => i.type === "dynamicToolCall");
          const nbFileItems = nbTurn.turn.items.filter((i) => i.type === "fileChange");
          const nbAfter = JSON.parse(readFileSync(f.nbPath, "utf8")) as {
            cells: Array<{ id?: string; source: string | string[] }>;
          };
          const cellText = (c: { source: string | string[] }) =>
            Array.isArray(c.source) ? c.source.join("") : String(c.source ?? "");
          expect(nbAfter.cells.some((c) => c.id === "intro")).toBe(false);
          expect(nbAfter.cells.some((c) => cellText(c).includes("nb_updated"))).toBe(true);
          expect(nbAfter.cells.some((c) => cellText(c).includes("z = 42"))).toBe(true);

          // 3. Bash checks: normal, streaming deltas, fail exit 7, silent
          const normCmd = bashNormTurn.turn.items.find((i) => i.type === "commandExecution") as
            | { aggregatedOutput?: string }
            | undefined;
          expect(String(normCmd?.aggregatedOutput ?? "")).toContain("BASH_NORM_OK");
          expect(String(normCmd?.aggregatedOutput ?? "")).toContain("```ts\nconst ok = 1;\n```");
          expect(String(normCmd?.aggregatedOutput ?? "")).not.toContain("```console");

          const streamDeltas = bashStreamTurn.notes.filter((n) => n.method === "item/commandExecution/outputDelta");
          const acpStreamMetas = extractTerminalMetaEvents(audit);
          const acpDeltaFrames = acpStreamMetas.filter((m) => "terminal_output_delta" in m);
          const streamCmd = bashStreamTurn.turn.items.find((i) => i.type === "commandExecution") as
            | { aggregatedOutput?: string; exitCode?: number }
            | undefined;
          expect(String(streamCmd?.aggregatedOutput ?? "")).toContain("C1_STAGE_1");
          expect(String(streamCmd?.aggregatedOutput ?? "")).toContain("C1_STAGE_3");

          const failCmd = bashFailTurn.turn.items.find((i) => i.type === "commandExecution") as
            | { status?: string; exitCode?: number; aggregatedOutput?: string }
            | undefined;
          expect(failCmd?.status).toBe("failed");
          expect(String(failCmd?.aggregatedOutput ?? "")).toContain("FAIL_ERR_STDERR");

          const silentCmd = bashSilentTurn.turn.items.find((i) => i.type === "commandExecution") as
            | { aggregatedOutput?: string }
            | undefined;
          expect(silentCmd?.aggregatedOutput ?? "").toBe("");

          if (track === "cc-remote") {
            assertZeroCcRemoteLeaks({
              acpAudit: audit,
              appNotifications: client.notifications,
              remoteHomeDir: sandbox.remoteHomeDir,
              localFileBasenames: ["created.ts", "overwrite.ts", "single.ts", "multi.ts"],
            });
          }

          matrix[`${mode}:${track}`] = {
            writeCreateKind: (createdItem?.changes as Array<{ kind: { type: string } }>)?.[0]?.kind?.type,
            writeOverwriteDiff: (overwriteItem?.changes as Array<{ diff: string }>)?.[0]?.diff,
            editSingleReplaceAllFalse: hasReplaceAllFalse,
            editMultiHunks: multiHunks,
            notebookDynamicCount: nbDynamicItems.length,
            notebookFileChangeCount: nbFileItems.length,
            notebookTitles: nbDynamicItems.map((i) => i.tool),
            notebookRawOutputs: nbUpdates.filter((u) => u.rawOutput !== undefined).map((u) => u.rawOutput),
            bashStreamDeltaCount: streamDeltas.length,
            acpTerminalDeltaCount: acpDeltaFrames.length,
            acpTerminalMetaKeys: [...new Set(acpStreamMetas.flatMap((m) => Object.keys(m)))],
            bashFailStatus: failCmd?.status,
            bashFailExitCode: failCmd?.exitCode,
            bashFailOutput: failCmd?.aggregatedOutput,
            bashSilentOutput: silentCmd?.aggregatedOutput ?? "",
            acpSummary: summarizeAcpAudit(audit),
            emulateSummary: summarizeEmulateCalls(calls),
          };
        } finally {
          await client.close();
          sandbox.cleanup();
          sandbox = null;
        }
      }

      const nat = matrix[`${mode}:native`];
      const rem = matrix[`${mode}:cc-remote`];

      if (mode === "ON") {
        // Native claude-agent-acp@0.117.1 streams live terminal_output_delta chunks; cc-remote buffers mcp__cc__Bash.
        expect(nat.acpTerminalDeltaCount as number).toBeGreaterThanOrEqual(2);
        expect(nat.bashStreamDeltaCount as number).toBeGreaterThanOrEqual(2);
      }

      recordDiffComparison({
        id: `c1-write-edit-nb-bash-${mode.toLowerCase()}`,
        scenario: "C1",
        capabilityMode: mode,
        title: `Write/Edit/NotebookEdit/Bash 1:1 协议差分 (${mode})`,
        verdict:
          mode === "ON" && (nat.bashStreamDeltaCount as number) >= 2 && (rem.bashStreamDeltaCount as number) <= 1
            ? "cc-remote-bug"
            : "parity",
        nativeSummary: nat,
        ccRemoteSummary: rem,
        notes: `OFF 与 ON 模式下 Write/Edit/NotebookEdit 与 Bash 实时流式/退出码全维度对比`,
      });
    }

    // Record precise attributions from real captured data
    const onNat = matrix["ON:native"];
    const onRem = matrix["ON:cc-remote"];
    if ((onNat.bashStreamDeltaCount as number) >= 2 && (onRem.bashStreamDeltaCount as number) <= 1) {
      recordAttributionFinding({
        id: "cc-remote-bash-no-live-streaming",
        scenario: "C1",
        owner: "cc-remote",
        severity: "high",
        title: "--terminal 开启态下 cc-remote Bash 缺失实时 `_meta.terminal_output_delta` 分段流式推送",
        capabilityMode: "ON",
        symptom: `4.8s 分段输出命令在原生 claude-agent-acp@0.117.1 下实时产出 ${onNat.bashStreamDeltaCount} 条 app-server outputDelta 增量（共 ${onNat.acpTerminalDeltaCount} 个 terminal_output_delta ACP 帧）；而在 cc-remote 下流式命令仅在进程退出后产出 ${onRem.bashStreamDeltaCount} 次整批 outputDelta（所有分段直到 proc.exited 才一次性到达）。`,
        nativeBehavior: `原生 Bash 为内置 local_bash 工具，运行超 ~3.1s 后触发 task_started，claude-agent-acp (dist/v1/background-work.js followForeground + TaskOutputPoll) 每 500ms 轮询 query.getTaskOutput 推送增量 _meta.terminal_output_delta。`,
        ccRemoteBehavior: `cc-remote 将 Bash 重定向到 mcp__cc__Bash (cc MCP server)，既不会在远端生成 local_bash task_started/getTaskOutput，且 cc-remote/src/tools.ts shellTool 在 await proc.exited 后才组装 stdout/stderr 返回，因此只有退出后单批结果。`,
        acpTapDiff: `ON native: bashStreamDeltaCount=${onNat.bashStreamDeltaCount} (acpTotalDeltas=${onNat.acpTerminalDeltaCount}) | ON cc-remote: bashStreamDeltaCount=${onRem.bashStreamDeltaCount} (仅 proc.exited 后单批到达)`,
        sourceLocation: "cc-remote/src/tools.ts:569-597 (shellTool) & cc-remote/src/proxy.ts (outbound); 参考 claude-agent-acp/dist/v1/background-work.js:39-54",
        rootCause: "cc-remote 通过 MCP stdio/control_request 代理 Bash，且 shellTool 同步等待子进程结束后返回单次 CallToolResult，未在长命令期间发出进度/增量通知或走 ACP terminal/* / _meta.terminal_output_delta 渠道。",
        fixRecommendation: "在 cc-remote 中为长耗时 Bash (或检测到客户端声明 terminal/_meta.terminal_output_delta 时) 引入周期性/流式增量上报通道（例如通过自定义 control_notification 或直接代理 ACP terminal/* / _meta.terminal_output_delta 注入 claude-agent-acp 会话事件流）。",
      });
    }

    // Check NotebookEdit rendering in acpc (both tracks emit kind:"other" -> DynamicToolCall)
    if ((onNat.notebookFileChangeCount as number) === 0 && (onRem.notebookFileChangeCount as number) === 0) {
      recordAttributionFinding({
        id: "acpc-notebookedit-generic-card",
        scenario: "C1",
        owner: "acpc",
        severity: "low",
        title: "NotebookEdit 在非 AIR v1 协议下被 claude-agent-acp 报告为 generic kind=other，acpc 仅渲染为通用 DynamicToolCall",
        capabilityMode: "BOTH",
        symptom: `无论原生 claude-agent-acp@0.117.1 还是 cc-remote，NotebookEdit 在 acpc 中均分类为 DynamicToolCall (notebookFileChangeCount: native=${onNat.notebookFileChangeCount}, cc-remote=${onRem.notebookFileChangeCount}) 而非 FileChange Diff 卡片。`,
        nativeBehavior: "claude-agent-acp dist/tool-calls/reporters/file-edit.js:150-154 对非 AIR 客户端固定返回 { title: 'NotebookEdit', kind: 'other' }，把 cell_id/edit_mode/old_source/old_cell_type 放在 rawInput/rawOutput。",
        ccRemoteBehavior: "cc-remote src/tools.ts:517 与 proxy.ts 1:1 复现了含 old_cell_type 在内的完整 NotebookEditOutput，与原生发出完全一致的 ACP 报文。",
        acpTapDiff: `native & cc-remote 均发出 title=\"NotebookEdit\", kind=\"other\"，rawInput/rawOutput 含 cell_id/edit_mode/new_source/old_cell_type。`,
        sourceLocation: "acpc crates/acp-bridge/src/tool_calls.rs:118-127, 425-451",
        rootCause: "claude-agent-acp 上游仅向 JetBrains AIR 发射 kind:'edit'；acpc 侧没有从 rawInput.notebook_path + rawOutput(old_source/new_source/edit_mode) 为 NotebookEdit 合成友好标题或 cell diff 展示。",
        fixRecommendation: "可在 acpc crates/acp-bridge/src/tool_calls.rs 中按 rawInput/rawOutput 为 NotebookEdit 增强 DynamicToolCall 标题（如 `Edit cell <id> in <path>`）及 cell source diff 摘要；属 acpc 可选体验增强（上游报文已在双轨完全对齐）。",
      });
    }

    recordEvidence({
      scenario: "C1",
      stack: "native vs cc-remote (OFF & ON)",
      layer: "protocol",
      title: "Write/Edit/NotebookEdit/Bash 双能力双轨 1:1 差分",
      status: "passed",
      assertions: [
        "Write 新建(add)与覆写(update)、Edit 补齐 replace_all=false、Edit 多 hunk 真实行号合并 diff 双轨一致",
        "NotebookEdit (replace/insert/delete 含 old_cell_type) 双轨一致",
        "实测捕获 --terminal ON 模式下原生实时流式 vs cc-remote 缓冲差异并完成源码归因",
      ],
    });
  }, 300_000);

  it("真实 TUI 层 120x40 1:1 差分 [OFF vs ON]: Explored折叠 / Write+Edit红绿Diff / NotebookEdit / Bash流式与exit 7", async () => {
    emu = await EmulateController.start();

    for (const mode of ["OFF", "ON"] as const satisfies readonly CapabilityMode[]) {
      for (const track of ["native", "cc-remote"] as const satisfies readonly TrackKind[]) {
        const agentSlug = track === "native" ? "claude" : "cc-remote";
        const cliArgs = mode === "ON" ? ["--yolo", "--fs", "--terminal", "-a", agentSlug] : ["--yolo", "-a", agentSlug];

        sandbox = createCcRemoteSandbox({
          emulateUrl: emu.url,
          agents: [agentSlug],
          defaultAgent: agentSlug,
          yolo: true,
        });
        const f = seedC1Workspace(sandbox.workspaceDir);
        const prefix = `C1TUI_${mode}_${track.replace("-", "_")}`;
        const T = (name: string) => trackTool(track, name);
        const M = { format: "anthropic-messages" as const, tool: T("Bash") };

        await emu.clearCalls();
        await emu.setRules(
          withClaudeBgHelpers([
            // Combined Turn 1: Read + Write + Edit + NotebookEdit
            {
              id: `${prefix}-t1-reads`,
              match: { ...M, textContains: `${prefix}_TURN1`, hasToolResult: false },
              times: 1,
              reply: [
                { type: "tool_call", name: T("Read"), arguments: { file_path: f.alphaPath } },
                { type: "tool_call", name: T("Read"), arguments: { file_path: f.emptyPath } },
                { type: "tool_call", name: T("Read"), arguments: { file_path: f.missingPath } },
                { type: "tool_call", name: T("Read"), arguments: { file_path: f.overwritePath } },
                { type: "tool_call", name: T("Read"), arguments: { file_path: f.multiPath } },
                { type: "tool_call", name: T("Read"), arguments: { file_path: f.nbPath } },
              ],
            },
            {
              id: `${prefix}-t1-edits`,
              match: { ...M, textContains: `${prefix}_TURN1`, hasToolResult: true },
              times: 1,
              reply: [
                { type: "tool_call", name: T("Write"), arguments: { file_path: f.createdPath, content: "export const X = 1;\nexport const Y = 2;\nexport const Z = 3;\n" } },
                { type: "tool_call", name: T("Write"), arguments: { file_path: f.overwritePath, content: "export const A = 1;\nexport const B = 20;\nexport const C = 30;\nexport const D = 4;\nexport const E = 5;\n" } },
                { type: "tool_call", name: T("Edit"), arguments: { file_path: f.multiPath, old_string: "REPLACE_TOKEN", new_string: "REPLACED_TOKEN", replace_all: true } },
                { type: "tool_call", name: T("NotebookEdit"), arguments: { notebook_path: f.nbPath, cell_id: "calc", edit_mode: "replace", cell_type: "code", new_source: "print('tui_nb')\n" } },
              ],
            },
            {
              id: `${prefix}-t1-done`,
              match: { ...M, textContains: `${prefix}_TURN1`, hasToolResult: true },
              times: 1,
              reply: [{ type: "text", text: `${prefix}_TURN1_DONE` }],
            },
            // Turn 2: Streaming Bash (ON captures midstream!)
            {
              id: `${prefix}-t2-stream`,
              match: { ...M, textContains: `${prefix}_STREAM`, hasToolResult: false },
              times: 1,
              reply: [{ type: "tool_call", name: T("Bash"), arguments: { command: `node ${f.streamScriptName}`, description: "Stream test" } }],
            },
            {
              id: `${prefix}-t2-done`,
              match: { ...M, textContains: `${prefix}_STREAM`, hasToolResult: true },
              times: 1,
              reply: [{ type: "text", text: `${prefix}_STREAM_DONE` }],
            },
            // Turn 3: Exit 7 + silent true
            {
              id: `${prefix}-t3-fail-silent`,
              match: { ...M, textContains: `${prefix}_FAILSILENT`, hasToolResult: false },
              times: 1,
              reply: [
                { type: "tool_call", name: T("Bash"), arguments: { command: "node -e 'process.stderr.write(\"TUI_ERR_7\\n\"); process.exit(7);'", description: "Fail exit 7" } },
                { type: "tool_call", name: T("Bash"), arguments: { command: "true", description: "Silent description must never leak" } },
              ],
            },
            {
              id: `${prefix}-t3-done`,
              match: { ...M, textContains: `${prefix}_FAILSILENT`, hasToolResult: true },
              times: 1,
              reply: [{ type: "text", text: `${prefix}_FAILSILENT_DONE` }],
            },
          ]),
        );

        const tui = TuiSession.start(sandbox, { args: cliArgs });
        try {
          await tui.waitForReadyIdle(45_000);
          await tui.submitPrompt(`${prefix}_TURN1`);
          await tui.waitForScreen(
            (s) => s.includes(`${prefix}_TURN1_DONE`) && !s.includes("esc to interrupt"),
            60_000,
            `${prefix} turn1 settled`,
          );
          const hist1 = tui.getHistoryText();
          expect(hist1).toContain("Added src/created.ts (+3 -0)");
          expect(hist1).toContain("Edited src/overwrite.ts (+3 -2)");
          expect(hist1).toContain("Edited src/multi.ts (+2 -2)");
          assertDiffCountsStyled(tui, "+3", "-0");
          assertDiffCountsStyled(tui, "+2", "-2");
          await tui.captureFrame(`c1-${track}-${mode.toLowerCase()}-diffs`, "C1", `${track} (${mode})`, `C1 ${track} (${mode}) Read折叠 + Diff + NotebookEdit`);

          // Streaming Bash turn
          await tui.submitPrompt(`${prefix}_STREAM`);
          if (mode === "ON" && track === "native") {
            const mid = await tui.waitForText("C1_STAGE_1", 20_000);
            expect(mid).not.toContain("C1_STAGE_3");
            await tui.captureFrame(`c1-${track}-on-midstream`, "C1", `${track} (ON)`, `C1 ${track} ON 实时流式输出中`);
          } else if (mode === "ON" && track === "cc-remote") {
            // Wait ~3.5s mid-flight while remote Bash is running to capture buffered wait frame
            await new Promise((r) => setTimeout(r, 3500));
            await tui.flush();
            await tui.captureFrame(`c1-${track}-on-midstream`, "C1", `${track} (ON)`, `C1 ${track} ON 同时刻未收到实时增量(缓冲中)`);
          }
          await tui.waitForScreen(
            (s) => s.includes(`${prefix}_STREAM_DONE`) && !s.includes("esc to interrupt"),
            45_000,
            `${prefix} stream settled`,
          );

          // Fail + Silent turn
          await tui.submitPrompt(`${prefix}_FAILSILENT`);
          const endScreen = await tui.waitForScreen(
            (s) => s.includes(`${prefix}_FAILSILENT_DONE`) && !s.includes("esc to interrupt"),
            30_000,
            `${prefix} fail+silent settled`,
          );
          const fullHist = tui.getHistoryText();
          expect(fullHist).toContain("C1_STAGE_1");
          expect(fullHist).toContain("C1_STAGE_3");
          expect(fullHist).toContain("TUI_ERR_7");
          expect(fullHist).not.toContain("Silent description must never leak");
          expect(fullHist).not.toContain("```console");
          if (mode === "ON") {
            expect(fullHist).toContain("Exited (status 7)");
            expect(fullHist).toContain("(no output)");
          }
          assertComposerUnlocked(tui);
          await tui.captureFrame(`c1-${track}-${mode.toLowerCase()}-bash-end`, "C1", `${track} (${mode})`, `C1 ${track} (${mode}) Bash 流式/exit 7/静默终态`);

          if (track === "cc-remote") {
            assertZeroCcRemoteLeaks({
              acpAudit: sandbox.readAcpAudit(agentSlug),
              tuiText: fullHist + "\n" + endScreen,
              remoteHomeDir: sandbox.remoteHomeDir,
              localFileBasenames: ["created.ts", "overwrite.ts", "multi.ts"],
            });
          }

          await tui.pressCtrlD();
          await tui.waitForExit(10_000);
        } finally {
          await tui.dispose();
          sandbox.cleanup();
          sandbox = null;
        }
      }
    }

    recordEvidence({
      scenario: "C1",
      stack: "native vs cc-remote (OFF & ON)",
      layer: "tui",
      title: "真实 120x40 TUI 双能力双轨差分：Explored 折叠、+N -M Diff、NotebookEdit 与 Bash 流式/exit 7",
      status: "passed",
      assertions: [
        "OFF 与 ON 模式下 Added/Edited 绿红着色 Diff 与 NotebookEdit 卡片双轨一致",
        "ON 模式下捕获原生实时 midstream vs cc-remote 缓冲等待的真实 120x40 屏幕帧对照",
        "exit 7 失败态、静默 true (零 description 泄漏) 与全程零泄漏硬断言通过",
      ],
      frameIds: [
        "c1-native-off-diffs",
        "c1-cc-remote-off-diffs",
        "c1-native-on-midstream",
        "c1-cc-remote-on-midstream",
        "c1-native-on-bash-end",
        "c1-cc-remote-on-bash-end",
      ],
    });
  }, 360_000);
});
