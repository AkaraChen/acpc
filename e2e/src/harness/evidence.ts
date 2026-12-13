import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export const RESULTS_DIR = resolve(import.meta.dirname, "../../results");
export const FRAMES_DIR = join(RESULTS_DIR, "frames");
export const EVIDENCE_FILE = join(RESULTS_DIR, "evidence.jsonl");

export interface TuiCellRun {
  text: string;
  fg?: string;
  bg?: string;
  bold?: boolean;
  dim?: boolean;
  italic?: boolean;
  underline?: boolean;
}

export interface CapturedTuiFrame {
  id: string;
  scenario: string;
  stack: string;
  title: string;
  timestamp: string;
  cols: number;
  rows: number;
  cursorX: number;
  cursorY: number;
  cursorVisible: boolean;
  plainLines: string[];
  styledRows: TuiCellRun[][];
}

export interface ScenarioEvidence {
  scenario: string;
  stack: string;
  layer: "protocol" | "tui" | "cli";
  title: string;
  status: "passed" | "failed";
  assertions: string[];
  emulateSummary?: {
    totalCalls: number;
    formats: string[];
    models: string[];
    matchedRules: string[];
  };
  acpSummary?: {
    totalFrames: number;
    methods: string[];
    updates: string[];
  };
  frameIds?: string[];
  notes?: string;
}

export function ensureResultsDirs(): void {
  mkdirSync(FRAMES_DIR, { recursive: true });
}

export function saveCapturedFrame(frame: CapturedTuiFrame): string {
  ensureResultsDirs();
  const safeId = frame.id.replace(/[^a-zA-Z0-9._-]+/g, "_");
  const path = join(FRAMES_DIR, `${safeId}.json`);
  writeFileSync(path, JSON.stringify(frame, null, 2), "utf8");
  return path;
}

export function recordEvidence(ev: ScenarioEvidence): void {
  ensureResultsDirs();
  mkdirSync(dirname(EVIDENCE_FILE), { recursive: true });
  appendFileSync(EVIDENCE_FILE, JSON.stringify({ ts: new Date().toISOString(), ...ev }) + "\n", "utf8");
}
