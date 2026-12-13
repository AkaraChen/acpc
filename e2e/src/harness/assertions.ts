import { expect } from "vitest";
import type { AiCallRecord } from "./emulate-controller.js";
import type { AcpAuditEntry } from "./sandbox.js";
import { type CellStyleInfo, isGreenCell, isMagentaCell, isRedCell, type TuiSession } from "./tui-harness.js";

export function assertDefaultHeader(screenText: string, tui: TuiSession): void {
  expect(screenText).toContain(">_ acpc");
  expect(screenText).not.toContain("permissions: YOLO mode");
  const promptMatches = tui.findTextCells("Ask the agent anything");
  expect(promptMatches.length).toBeGreaterThan(0);
}

export function assertYoloHeader(screenText: string, tui: TuiSession): void {
  expect(screenText).toContain(">_ acpc");
  expect(screenText).toContain("permissions: YOLO mode");
  const yoloMatches = tui.findTextCells("YOLO mode");
  expect(yoloMatches.length).toBeGreaterThan(0);
  const cells = yoloMatches[0].cells;
  expect(cells.every((c) => isMagentaCell(c) && c.bold)).toBe(true);
}

export function assertComposerUnlocked(tui: TuiSession): void {
  const promptMatches = tui.findTextCells("› ");
  expect(promptMatches.length).toBeGreaterThan(0);
  const promptCell: CellStyleInfo = promptMatches[promptMatches.length - 1].cells[0];
  expect(promptCell.dim).toBe(false);
  const cursor = tui.getCursor();
  expect(cursor.visible).toBe(true);
}

export function assertDiffCountsStyled(tui: TuiSession, plusText: string, minusText: string): void {
  const plusMatches = tui.findAllBufferTextCells(plusText);
  expect(plusMatches.length).toBeGreaterThan(0);
  expect(plusMatches.some((m) => m.cells.some((c) => isGreenCell(c)))).toBe(true);

  const minusMatches = tui.findAllBufferTextCells(minusText);
  expect(minusMatches.length).toBeGreaterThan(0);
  expect(minusMatches.some((m) => m.cells.some((c) => isRedCell(c)))).toBe(true);
}

export function summarizeEmulateCalls(calls: AiCallRecord[]) {
  return {
    totalCalls: calls.length,
    formats: [...new Set(calls.map((c) => c.format))],
    models: [...new Set(calls.map((c) => c.model))],
    matchedRules: calls
      .map((c) => (c.matched && "id" in c.matched ? c.matched.id : c.matched && "default" in c.matched ? `default:${c.matched.default}` : "unmatched"))
      .filter(Boolean),
  };
}

export function summarizeAcpAudit(entries: AcpAuditEntry[]) {
  const methods = new Set<string>();
  const updates = new Set<string>();
  for (const e of entries) {
    const m = e.msg.method;
    if (typeof m === "string") {
      methods.add(m);
      if (m === "session/update") {
        const params = e.msg.params as { update?: { sessionUpdate?: string } } | undefined;
        if (params?.update?.sessionUpdate) {
          updates.add(params.update.sessionUpdate);
        }
      }
    }
  }
  return {
    totalFrames: entries.length,
    methods: [...methods],
    updates: [...updates],
  };
}
