import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TestCase, TestModule } from "vitest/node";
import type { Reporter, TestRunEndReason } from "vitest/reporters";
import { EVIDENCE_FILE, FRAMES_DIR, RESULTS_DIR } from "./evidence.js";

interface TestRecord {
  id: string;
  module: string;
  fullName: string;
  name: string;
  state: string;
  durationMs: number;
  errors: string[];
}

export default class E2EReporter implements Reporter {
  private readonly tests: TestRecord[] = [];
  private startedAt = Date.now();

  onTestRunStart(): void {
    this.startedAt = Date.now();
    // Clear previous run's artifacts only on full suite runs when explicitly requested,
    // or ensure directory exists. Keeping per-file runs additive when targeted unless E2E_CLEAN_RESULTS=1.
    if (process.env.E2E_CLEAN_RESULTS === "1" && existsSync(RESULTS_DIR)) {
      rmSync(FRAMES_DIR, { recursive: true, force: true });
      rmSync(EVIDENCE_FILE, { force: true });
      rmSync(join(RESULTS_DIR, "summary.json"), { force: true });
    }
    mkdirSync(FRAMES_DIR, { recursive: true });
  }

  onTestCaseResult(testCase: TestCase): void {
    const result = testCase.result();
    const diagnostic = testCase.diagnostic();
    this.tests.push({
      id: testCase.id,
      module: testCase.module.moduleId,
      fullName: testCase.fullName,
      name: testCase.name,
      state: result.state,
      durationMs: Math.round(diagnostic?.duration ?? 0),
      errors: (result.errors ?? []).map((e: { message?: string }) => e.message || String(e)),
    });
  }

  onTestRunEnd(
    _testModules: ReadonlyArray<TestModule>,
    unhandledErrors: ReadonlyArray<unknown>,
    reason: TestRunEndReason,
  ): void {
    mkdirSync(RESULTS_DIR, { recursive: true });
    const evidence: unknown[] = existsSync(EVIDENCE_FILE)
      ? readFileSync(EVIDENCE_FILE, "utf8")
          .split("\n")
          .filter((l) => l.trim().length > 0)
          .map((l) => JSON.parse(l))
      : [];
    const frames = existsSync(FRAMES_DIR)
      ? readdirSync(FRAMES_DIR)
          .filter((f) => f.endsWith(".json"))
          .sort()
      : [];

    const passed = this.tests.filter((t) => t.state === "passed").length;
    const failed = this.tests.filter((t) => t.state === "failed").length;
    const skipped = this.tests.filter((t) => t.state === "skipped" || t.state === "pending").length;

    const summary = {
      generatedAt: new Date().toISOString(),
      durationMs: Date.now() - this.startedAt,
      reason,
      counts: {
        total: this.tests.length,
        passed,
        failed,
        skipped,
      },
      unhandledErrors: unhandledErrors.map((e) => String(e)),
      tests: this.tests,
      evidenceCount: evidence.length,
      frameFiles: frames,
    };
    writeFileSync(join(RESULTS_DIR, "summary.json"), JSON.stringify(summary, null, 2), "utf8");
  }
}
