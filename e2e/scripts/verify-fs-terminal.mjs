#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const E2E_DIR = resolve(import.meta.dirname, "..");
const ROOT_DIR = resolve(E2E_DIR, "..");
const BIN_PATH = process.env.ACPC_BIN ?? join(ROOT_DIR, "target", "debug", "acpc");
const EVIDENCE_FILE = join(E2E_DIR, "results", "evidence.jsonl");

if (!existsSync(BIN_PATH)) {
  console.error(`Missing acpc binary at ${BIN_PATH}. Run \`just build\` first.`);
  process.exit(1);
}

mkdirSync(dirname(EVIDENCE_FILE), { recursive: true });

console.log("=== Task #962 Bilateral Verification: acpc fs/* & terminal/* (OFF vs ON) ===");
console.log(`Binary: ${BIN_PATH}`);
console.log("Agents: @agentclientprotocol/claude-agent-acp & @zed-industries/codex-acp + acp-rpc-probe\n");

const res = spawnSync("npx", ["vitest", "run", "tests/11-fs-terminal-capabilities.e2e.test.ts"], {
  cwd: E2E_DIR,
  stdio: "inherit",
  env: {
    ...process.env,
    ACPC_BIN: BIN_PATH,
  },
});

if (existsSync(EVIDENCE_FILE)) {
  const lines = readFileSync(EVIDENCE_FILE, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .filter((entry) => entry.scenario === "S11");

  console.log("\n=== S11 Evidence Summary ===");
  for (const ev of lines.slice(-10)) {
    console.log(`[${ev.status}] (${ev.layer}) ${ev.stack}: ${ev.title}`);
  }
}

process.exit(res.status ?? 1);
