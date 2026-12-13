#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_BUILD_DIR = join(tmpdir(), "cc-remote-build-966");
const LOCAL_CC_REMOTE_REPO = "/home/akrc/Developer/cc-remote";
const REMOTE_REPO_URL = "https://github.com/AkaraChen/cc-remote.git";
const REQUIRED_ANCESTOR = "95f5d79";

function checkBinary(binPath) {
  if (!existsSync(binPath)) return null;
  try {
    const out = execFileSync(binPath, ["--version"], { encoding: "utf8", timeout: 5_000 }).trim();
    return out.includes("claude-agent-acp 0.117.1") ? out : null;
  } catch {
    return null;
  }
}

export function ensureCcRemoteBinary() {
  const envBin = process.env.CC_REMOTE_BIN;
  if (envBin) {
    const ver = checkBinary(envBin);
    if (!ver) {
      throw new Error(`CC_REMOTE_BIN=${envBin} does not exist or failed --version (expected claude-agent-acp 0.117.1)`);
    }
    return { binPath: envBin, version: ver };
  }

  const defaultBin = join(DEFAULT_BUILD_DIR, "dist", "cc-remote");
  const existingVer = checkBinary(defaultBin);
  if (existingVer) {
    return { binPath: defaultBin, version: existingVer };
  }

  rmSync(DEFAULT_BUILD_DIR, { recursive: true, force: true });
  mkdirSync(DEFAULT_BUILD_DIR, { recursive: true });
  execFileSync(
    "git",
    [
      "clone",
      "--reference-if-able",
      LOCAL_CC_REMOTE_REPO,
      "--branch",
      "main",
      REMOTE_REPO_URL,
      DEFAULT_BUILD_DIR,
    ],
    { stdio: "inherit" },
  );
  execFileSync("git", ["-C", DEFAULT_BUILD_DIR, "merge-base", "--is-ancestor", REQUIRED_ANCESTOR, "HEAD"], {
    stdio: "inherit",
  });
  execFileSync("bun", ["install", "--frozen-lockfile"], { cwd: DEFAULT_BUILD_DIR, stdio: "inherit" });
  execFileSync("bun", ["run", "compile"], { cwd: DEFAULT_BUILD_DIR, stdio: "inherit" });

  const builtVer = checkBinary(defaultBin);
  if (!builtVer) {
    throw new Error(`Built ${defaultBin} but --version did not match claude-agent-acp 0.117.1`);
  }
  return { binPath: defaultBin, version: builtVer };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const res = ensureCcRemoteBinary();
  process.stdout.write(`${res.binPath}\n${res.version}\n`);
}
