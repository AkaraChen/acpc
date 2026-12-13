#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const encoder = new TextEncoder();
let nextRpcId = 1;
let clientCapabilities = null;
const pending = new Map();

function sendMessage(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

function sendResult(id, result) {
  sendMessage({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message) {
  sendMessage({ jsonrpc: "2.0", id, error: { code, message } });
}

function sendNotification(method, params) {
  sendMessage({ jsonrpc: "2.0", method, params });
}

function callClient(method, params) {
  const id = `probe_${nextRpcId++}`;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject, method });
    sendMessage({ jsonrpc: "2.0", id, method, params });
  });
}

async function callClientRaw(method, params) {
  try {
    const result = await callClient(method, params);
    return { ok: true, result };
  } catch (err) {
    return {
      ok: false,
      code: err?.code ?? null,
      message: err?.message ?? String(err),
      data: err?.data ?? null,
    };
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sendText(sessionId, text) {
  sendNotification("session/update", {
    sessionId,
    update: {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text },
    },
  });
}

function extractPromptText(prompt) {
  if (!Array.isArray(prompt)) return "";
  return prompt
    .filter((block) => block && block.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("\n")
    .trim();
}

function assert(cond, msg) {
  if (!cond) {
    throw new Error(`probe assertion failed: ${msg}`);
  }
}

async function runProbeDisabled(sessionId, absPath, cwd) {
  assert(clientCapabilities?.fs?.readTextFile === false, "expected fs.readTextFile === false");
  assert(clientCapabilities?.fs?.writeTextFile === false, "expected fs.writeTextFile === false");
  assert(clientCapabilities?.terminal === false, "expected terminal === false");
  assert(!clientCapabilities?._meta?.terminal_output, "expected _meta.terminal_output unset");
  assert(
    !clientCapabilities?._meta?.terminal_output_delta,
    "expected _meta.terminal_output_delta unset",
  );

  const calls = {
    readTextFile: await callClientRaw("fs/read_text_file", { sessionId, path: absPath }),
    writeTextFile: await callClientRaw("fs/write_text_file", {
      sessionId,
      path: absPath,
      content: "blocked",
    }),
    terminalCreate: await callClientRaw("terminal/create", {
      sessionId,
      command: "echo",
      args: ["blocked"],
      cwd,
    }),
    terminalOutput: await callClientRaw("terminal/output", {
      sessionId,
      terminalId: "term_missing",
    }),
    terminalWaitForExit: await callClientRaw("terminal/wait_for_exit", {
      sessionId,
      terminalId: "term_missing",
    }),
    terminalKill: await callClientRaw("terminal/kill", {
      sessionId,
      terminalId: "term_missing",
    }),
    terminalRelease: await callClientRaw("terminal/release", {
      sessionId,
      terminalId: "term_missing",
    }),
  };

  for (const [name, resp] of Object.entries(calls)) {
    assert(resp.ok === false, `${name} should fail when disabled`);
    assert(resp.code === -32601, `${name} expected -32601, got ${JSON.stringify(resp)}`);
  }

  return { mode: "disabled", clientCapabilities, calls };
}

async function runProbeGranular(sessionId, mode, firstPath, secondPath) {
  if (mode === "read_only") {
    assert(clientCapabilities?.fs?.readTextFile === true, "expected fs.readTextFile === true");
    assert(clientCapabilities?.fs?.writeTextFile === false, "expected fs.writeTextFile === false");
    const readRes = await callClientRaw("fs/read_text_file", { sessionId, path: firstPath });
    assert(readRes.ok === true, `expected read_text_file ok, got ${JSON.stringify(readRes)}`);
    const writeRes = await callClientRaw("fs/write_text_file", {
      sessionId,
      path: secondPath,
      content: "denied",
    });
    assert(writeRes.ok === false && writeRes.code === -32601, `expected write -32601, got ${JSON.stringify(writeRes)}`);
    const termRes = await callClientRaw("terminal/create", {
      sessionId,
      command: "echo",
      args: ["denied"],
    });
    assert(termRes.ok === false && termRes.code === -32601, `expected terminal -32601, got ${JSON.stringify(termRes)}`);
    return { mode, readContent: readRes.result.content, writeCode: writeRes.code, termCode: termRes.code };
  }

  assert(clientCapabilities?.fs?.readTextFile === false, "expected fs.readTextFile === false");
  assert(clientCapabilities?.fs?.writeTextFile === true, "expected fs.writeTextFile === true");
  const writeRes = await callClientRaw("fs/write_text_file", {
    sessionId,
    path: firstPath,
    content: "written-only\n",
  });
  assert(writeRes.ok === true, `expected write ok, got ${JSON.stringify(writeRes)}`);
  const readRes = await callClientRaw("fs/read_text_file", { sessionId, path: secondPath });
  assert(readRes.ok === false && readRes.code === -32601, `expected read -32601, got ${JSON.stringify(readRes)}`);
  return { mode, readCode: readRes.code, wroteFile: firstPath };
}

async function runProbeFullRpc(sessionId, workspaceDir) {
  assert(clientCapabilities?.fs?.readTextFile === true, "expected fs.readTextFile === true");
  assert(clientCapabilities?.fs?.writeTextFile === true, "expected fs.writeTextFile === true");
  assert(clientCapabilities?.terminal === true, "expected terminal === true");
  assert(clientCapabilities?._meta?.terminal_output === true, "expected _meta.terminal_output === true");
  assert(
    clientCapabilities?._meta?.terminal_output_delta === true,
    "expected _meta.terminal_output_delta === true",
  );

  // 1. fs/write_text_file (auto create missing parents) + fs/read_text_file (line/limit + errors)
  const targetFile = join(workspaceDir, "nested", "probe", "utf8-sample.txt");
  const sampleText = "第1行 alpha\n第2行 beta\n第3行 gamma\n第4行 delta\n";
  await callClient("fs/write_text_file", {
    sessionId,
    path: targetFile,
    content: sampleText,
  });

  const sliced = await callClient("fs/read_text_file", {
    sessionId,
    path: targetFile,
    line: 2,
    limit: 2,
  });
  assert(
    sliced.content === "第2行 beta\n第3行 gamma\n",
    `unexpected slice: ${JSON.stringify(sliced.content)}`,
  );

  const lineZeroErr = await callClientRaw("fs/read_text_file", {
    sessionId,
    path: targetFile,
    line: 0,
  });
  assert(lineZeroErr.ok === false && lineZeroErr.code === -32602, `expected -32602 for line=0, got ${JSON.stringify(lineZeroErr)}`);

  const missingFileErr = await callClientRaw("fs/read_text_file", {
    sessionId,
    path: join(workspaceDir, "nested", "probe", "does-not-exist.txt"),
  });
  assert(missingFileErr.ok === false && missingFileErr.code === -32002, `expected -32002 for missing file, got ${JSON.stringify(missingFileErr)}`);

  // 2. terminal/create with UTF-8 outputByteLimit head truncation
  const truncCreated = await callClient("terminal/create", {
    sessionId,
    command: process.execPath,
    args: ["-e", 'process.stdout.write("你好世界ABC")'],
    cwd: workspaceDir,
    outputByteLimit: 7,
  });
  const truncWait = await callClient("terminal/wait_for_exit", {
    sessionId,
    terminalId: truncCreated.terminalId,
  });
  assert(truncWait.exitCode === 0, `expected exitCode 0, got ${JSON.stringify(truncWait)}`);
  const truncOut = await callClient("terminal/output", {
    sessionId,
    terminalId: truncCreated.terminalId,
  });
  const truncBytes = encoder.encode(truncOut.output).length;
  assert(truncOut.truncated === true, `expected truncated=true, got ${JSON.stringify(truncOut)}`);
  assert(truncBytes <= 7, `expected UTF-8 byte length <= 7, got ${truncBytes}`);
  assert(!truncOut.output.includes("\uFFFD"), `UTF-8 boundary corrupted: ${JSON.stringify(truncOut.output)}`);
  assert(truncOut.output === "界ABC", `expected "界ABC", got ${JSON.stringify(truncOut.output)}`);
  await callClient("terminal/release", { sessionId, terminalId: truncCreated.terminalId });

  // 3. ToolCallContent::Terminal live streaming tool_call -> outputDelta -> completed
  const streamCreated = await callClient("terminal/create", {
    sessionId,
    command: process.execPath,
    args: [
      "-e",
      'process.stdout.write("PROBE_STAGE_1\\n"); setTimeout(() => { process.stdout.write("PROBE_STAGE_2\\n"); process.stderr.write("PROBE_ERR_9\\n"); process.exit(9); }, 180);',
    ],
    cwd: workspaceDir,
  });
  const toolCallId = "probe-terminal-call-1";
  sendNotification("session/update", {
    sessionId,
    update: {
      sessionUpdate: "tool_call",
      toolCallId,
      title: "Run probe streaming script",
      kind: "execute",
      status: "in_progress",
      content: [{ type: "terminal", terminalId: streamCreated.terminalId }],
    },
  });
  const streamExit = await callClient("terminal/wait_for_exit", {
    sessionId,
    terminalId: streamCreated.terminalId,
  });
  assert(streamExit.exitCode === 9, `expected exitCode 9, got ${JSON.stringify(streamExit)}`);
  const streamFinalOut = await callClient("terminal/output", {
    sessionId,
    terminalId: streamCreated.terminalId,
  });
  assert(
    streamFinalOut.output.includes("PROBE_STAGE_1") &&
      streamFinalOut.output.includes("PROBE_STAGE_2") &&
      streamFinalOut.output.includes("PROBE_ERR_9"),
    `missing streamed output: ${JSON.stringify(streamFinalOut)}`,
  );
  sendNotification("session/update", {
    sessionId,
    update: {
      sessionUpdate: "tool_call_update",
      toolCallId,
      status: "failed",
    },
  });
  await callClient("terminal/release", { sessionId, terminalId: streamCreated.terminalId });

  // 4. terminal/kill preserves entry until terminal/release; release returns -32002 afterwards
  const killCreated = await callClient("terminal/create", {
    sessionId,
    command: process.execPath,
    args: [
      "-e",
      'process.stdout.write("BEFORE_KILL\\n"); setInterval(() => {}, 1000);',
    ],
    cwd: workspaceDir,
  });
  await sleep(150);
  await callClient("terminal/kill", {
    sessionId,
    terminalId: killCreated.terminalId,
  });
  const killWait = await callClient("terminal/wait_for_exit", {
    sessionId,
    terminalId: killCreated.terminalId,
  });
  assert(
    killWait.exitCode !== null || killWait.signal !== null,
    `expected exit status after kill, got ${JSON.stringify(killWait)}`,
  );
  const killOut = await callClient("terminal/output", {
    sessionId,
    terminalId: killCreated.terminalId,
  });
  assert(killOut.output.includes("BEFORE_KILL"), `expected retained output after kill: ${JSON.stringify(killOut)}`);
  await callClient("terminal/release", {
    sessionId,
    terminalId: killCreated.terminalId,
  });
  const afterRelease = await callClientRaw("terminal/output", {
    sessionId,
    terminalId: killCreated.terminalId,
  });
  assert(
    afterRelease.ok === false && afterRelease.code === -32002,
    `expected -32002 after release, got ${JSON.stringify(afterRelease)}`,
  );

  return {
    mode: "full_rpc",
    clientCapabilities,
    fsSliced: sliced.content,
    lineZeroCode: lineZeroErr.code,
    missingFileCode: missingFileErr.code,
    truncOut,
    streamExit,
    killWait,
    afterReleaseCode: afterRelease.code,
  };
}

async function runProbeOrphanSpawn(sessionId, pidFile, workspaceDir) {
  assert(clientCapabilities?.terminal === true, "expected terminal === true");
  const created = await callClient("terminal/create", {
    sessionId,
    command: process.execPath,
    args: [
      "-e",
      'const fs = require("node:fs"); const { spawn } = require("node:child_process"); const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]); child.unref(); fs.writeFileSync(process.argv[1], JSON.stringify({ pid: process.pid, childPid: child.pid })); setInterval(() => {}, 1000);',
      pidFile,
    ],
    cwd: workspaceDir,
  });

  const deadline = Date.now() + 5000;
  let pids = null;
  while (Date.now() < deadline) {
    if (existsSync(pidFile)) {
      try {
        const raw = readFileSync(pidFile, "utf8").trim();
        const parsed = JSON.parse(raw);
        if (
          Number.isInteger(parsed?.pid) &&
          parsed.pid > 0 &&
          Number.isInteger(parsed?.childPid) &&
          parsed.childPid > 0
        ) {
          pids = parsed;
          break;
        }
      } catch {
        // retry until atomic write settles
      }
    }
    await sleep(30);
  }
  assert(pids !== null, `orphan probe child did not write pidFile ${pidFile}`);
  // Intentionally do NOT kill or release `created.terminalId`.
  return { mode: "orphan_spawn", terminalId: created.terminalId, pid: pids.pid, childPid: pids.childPid };
}

async function handleRequest(msg) {
  const { id, method, params } = msg;
  try {
    if (method === "initialize") {
      clientCapabilities = params?.clientCapabilities ?? null;
      sendResult(id, {
        protocolVersion: params?.protocolVersion ?? 1,
        agentInfo: { name: "acp-rpc-probe", version: "1.0.0" },
        agentCapabilities: { loadSession: false },
      });
      return;
    }

    if (method === "session/new") {
      sendResult(id, { sessionId: `probe_sess_${Date.now()}` });
      return;
    }

    if (method === "session/cancel") {
      sendResult(id, {});
      return;
    }

    if (method === "session/prompt") {
      const sessionId = params?.sessionId ?? "probe_sess";
      const promptText = extractPromptText(params?.prompt);
      const parts = promptText.split(/\s+/);
      const cmd = parts[0];

      let report;
      if (cmd === "PROBE_DISABLED") {
        report = await runProbeDisabled(sessionId, parts[1], parts[2]);
      } else if (cmd === "PROBE_READ_ONLY_FS") {
        report = await runProbeGranular(sessionId, "read_only", parts[1], parts[2]);
      } else if (cmd === "PROBE_WRITE_ONLY_FS") {
        report = await runProbeGranular(sessionId, "write_only", parts[1], parts[2]);
      } else if (cmd === "PROBE_FULL_RPC") {
        report = await runProbeFullRpc(sessionId, parts[1]);
      } else if (cmd === "PROBE_ORPHAN_SPAWN") {
        report = await runProbeOrphanSpawn(sessionId, parts[1], parts[2]);
      } else {
        throw new Error(`unknown probe command: ${promptText}`);
      }

      sendText(sessionId, `<probe-result>${JSON.stringify(report)}</probe-result>`);
      sendResult(id, { stopReason: "end_turn" });
      return;
    }

    sendError(id, -32601, `Method not found: ${method}`);
  } catch (err) {
    if (id !== undefined && id !== null) {
      sendError(id, -32000, err instanceof Error ? err.message : String(err));
    }
  }
}

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let nl = buf.indexOf("\n");
  while (nl !== -1) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (line) {
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        msg = null;
      }
      if (msg) {
        if (msg.method) {
          void handleRequest(msg);
        } else if (msg.id !== undefined && pending.has(msg.id)) {
          const waiter = pending.get(msg.id);
          pending.delete(msg.id);
          if (msg.error) {
            waiter.reject(msg.error);
          } else {
            waiter.resolve(msg.result);
          }
        }
      }
    }
    nl = buf.indexOf("\n");
  }
});

process.stdin.on("end", () => {
  process.exit(0);
});
