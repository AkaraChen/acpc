#!/usr/bin/env node
import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

function parseArgs(argv) {
  let agent = "unknown";
  let auditPath = null;
  let target = null;
  const targetArgs = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--agent" && i + 1 < argv.length) {
      agent = argv[++i];
    } else if (arg === "--audit" && i + 1 < argv.length) {
      auditPath = argv[++i];
    } else if (arg === "--target" && i + 1 < argv.length) {
      target = argv[++i];
    } else if (arg === "--") {
      targetArgs.push(...argv.slice(i + 1));
      break;
    } else {
      targetArgs.push(...argv.slice(i));
      break;
    }
  }

  if (!target) {
    process.stderr.write("acp-tap: missing --target <executable>\n");
    process.exit(2);
  }
  return { agent, auditPath, target, targetArgs };
}

const { agent, auditPath, target, targetArgs } = parseArgs(process.argv.slice(2));

if (auditPath) {
  mkdirSync(dirname(auditPath), { recursive: true });
}

// Terminal login invokes the adapter with `--cli ...` expecting direct TTY access.
const isTerminalCli = targetArgs.includes("--cli");

const child = spawn(target, targetArgs, {
  stdio: isTerminalCli ? "inherit" : ["pipe", "pipe", "pipe"],
  env: process.env,
});

function logLine(dir, line) {
  if (!auditPath) return;
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    msg = { raw: trimmed };
  }
  const entry = {
    ts: new Date().toISOString(),
    dir,
    agent,
    pid: process.pid,
    msg,
  };
  try {
    appendFileSync(auditPath, JSON.stringify(entry) + "\n", "utf8");
  } catch {
    // Ignore transient errors if test cleanup removed the directory during shutdown.
  }
}

function attachLineTap(dir, stream, forwardTo) {
  let buffer = "";
  stream.on("data", (chunk) => {
    forwardTo.write(chunk);
    buffer += chunk.toString("utf8");
    let nl = buffer.indexOf("\n");
    while (nl !== -1) {
      logLine(dir, buffer.slice(0, nl));
      buffer = buffer.slice(nl + 1);
      nl = buffer.indexOf("\n");
    }
  });
  stream.on("end", () => {
    if (buffer.length > 0) {
      logLine(dir, buffer);
      buffer = "";
    }
  });
}

if (!isTerminalCli) {
  attachLineTap("acpc->agent", process.stdin, child.stdin);
  process.stdin.on("end", () => {
    child.stdin.end();
  });
  process.stdin.on("error", () => {
    child.stdin.end();
  });

  attachLineTap("agent->acpc", child.stdout, process.stdout);
  child.stderr.pipe(process.stderr);
}

for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(sig, () => {
    if (!child.killed) {
      child.kill(sig);
    }
  });
}

child.on("error", (err) => {
  process.stderr.write(`acp-tap: failed to spawn ${target}: ${err.message}\n`);
  process.exit(1);
});

child.on("exit", (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
  } else {
    process.exit(code ?? 1);
  }
});
