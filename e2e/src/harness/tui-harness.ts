import xtermPkg from "@xterm/headless";
import * as pty from "node-pty";
import { type CapturedTuiFrame, saveCapturedFrame, type TuiCellRun } from "./evidence.js";
import { ACPC_BIN, type Sandbox } from "./sandbox.js";

const { Terminal } = xtermPkg;
type XtermTerminal = InstanceType<typeof Terminal>;
type XtermCell = NonNullable<ReturnType<NonNullable<ReturnType<XtermTerminal["buffer"]["active"]["getLine"]>>["getCell"]>>;

const ANSI_16_HEX = [
  "#1e1e2e", // 0 black
  "#f38ba8", // 1 red
  "#a6e3a1", // 2 green
  "#f9e2af", // 3 yellow
  "#89b4fa", // 4 blue
  "#f5c2e7", // 5 magenta
  "#94e2d5", // 6 cyan
  "#cdd6f4", // 7 white
  "#585b70", // 8 brightBlack
  "#ff6b8b", // 9 brightRed
  "#7ee787", // 10 brightGreen
  "#fde047", // 11 brightYellow
  "#79c0ff", // 12 brightBlue
  "#ff79c6", // 13 brightMagenta
  "#7ce8d8", // 14 brightCyan
  "#ffffff", // 15 brightWhite
];

export function paletteIndexToRgb(idx: number): [number, number, number] {
  if (idx < 16) {
    const hex = ANSI_16_HEX[idx] ?? "#cdd6f4";
    return [
      parseInt(hex.slice(1, 3), 16),
      parseInt(hex.slice(3, 5), 16),
      parseInt(hex.slice(5, 7), 16),
    ];
  }
  if (idx < 232) {
    const n = idx - 16;
    const r = Math.floor(n / 36);
    const g = Math.floor((n % 36) / 6);
    const b = n % 6;
    const map = [0, 95, 135, 175, 215, 255];
    return [map[r], map[g], map[b]];
  }
  const gray = 8 + (idx - 232) * 10;
  return [gray, gray, gray];
}

export function colorValueToHex(mode: "default" | "palette" | "rgb", color: number): string | undefined {
  if (mode === "default") return undefined;
  if (mode === "rgb") {
    return `#${color.toString(16).padStart(6, "0")}`;
  }
  const [r, g, b] = paletteIndexToRgb(color);
  return `#${((1 << 24) + (r << 16) + (g << 8) + b).toString(16).slice(1)}`;
}

export function colorValueToRgb(mode: "default" | "palette" | "rgb", color: number): [number, number, number] | null {
  if (mode === "default") return null;
  if (mode === "rgb") {
    return [(color >> 16) & 0xff, (color >> 8) & 0xff, color & 0xff];
  }
  return paletteIndexToRgb(color);
}

export interface CellStyleInfo {
  col: number;
  row: number;
  char: string;
  fgMode: "default" | "palette" | "rgb";
  fgColor: number;
  fgHex?: string;
  bgMode: "default" | "palette" | "rgb";
  bgColor: number;
  bgHex?: string;
  bold: boolean;
  dim: boolean;
  italic: boolean;
  underline: boolean;
}

export function isGreenCell(cell: CellStyleInfo): boolean {
  if (cell.fgMode === "palette" && (cell.fgColor === 2 || cell.fgColor === 10)) return true;
  const rgb = colorValueToRgb(cell.fgMode, cell.fgColor);
  return rgb !== null && rgb[1] > rgb[0] + 20 && rgb[1] > rgb[2] + 15;
}

export function isRedCell(cell: CellStyleInfo): boolean {
  if (cell.fgMode === "palette" && (cell.fgColor === 1 || cell.fgColor === 9)) return true;
  const rgb = colorValueToRgb(cell.fgMode, cell.fgColor);
  return rgb !== null && rgb[0] > rgb[1] + 20 && rgb[0] > rgb[2] + 15;
}

export function isMagentaCell(cell: CellStyleInfo): boolean {
  if (cell.fgMode === "palette" && (cell.fgColor === 5 || cell.fgColor === 13)) return true;
  const rgb = colorValueToRgb(cell.fgMode, cell.fgColor);
  return rgb !== null && rgb[0] > rgb[1] + 20 && rgb[2] > rgb[1] + 20;
}

export function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "");
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export interface TuiLaunchOptions {
  args?: string[];
  cwd?: string;
  cols?: number;
  rows?: number;
  env?: Record<string, string>;
}

export class TuiSession {
  readonly ptyProcess: pty.IPty;
  readonly term: XtermTerminal;
  readonly cols: number;
  readonly rows: number;

  private writeChain: Promise<void> = Promise.resolve();
  private rawChunks: string[] = [];
  private cursorVisibleState = true;
  private escapeTail = "";
  private windowTitle = "";
  private windowTitles: string[] = [];
  private exited = false;
  private exitInfo: { exitCode: number; signal?: number } | null = null;
  private exitPromise: Promise<{ exitCode: number; signal?: number }>;

  private constructor(ptyProcess: pty.IPty, term: XtermTerminal, cols: number, rows: number) {
    this.ptyProcess = ptyProcess;
    this.term = term;
    this.cols = cols;
    this.rows = rows;

    // Forward xterm terminal query replies (DSR `\x1b[6n`, DA `\x1b[c`, etc.) back to the PTY.
    term.onData((reply) => {
      if (!this.exited) {
        ptyProcess.write(reply);
      }
    });
    // Answer OSC 11 background color queries immediately so ratatui/codex-tui skips any query timeout.
    term.parser.registerOscHandler(11, (data) => {
      if (data === "?" && !this.exited) {
        ptyProcess.write("\x1b]11;rgb:1e1e/1e1e/2e2e\x1b\\");
        return true;
      }
      return false;
    });
    term.onTitleChange((title) => {
      this.windowTitle = title;
      this.windowTitles.push(title);
    });

    ptyProcess.onData((chunk: string) => {
      this.rawChunks.push(chunk);
      const scan = this.escapeTail + chunk;
      const lastHide = scan.lastIndexOf("\x1b[?25l");
      const lastShow = scan.lastIndexOf("\x1b[?25h");
      if (lastHide !== -1 || lastShow !== -1) {
        this.cursorVisibleState = lastShow > lastHide;
      }
      this.escapeTail = scan.slice(-16);

      this.writeChain = this.writeChain.then(
        () =>
          new Promise<void>((resolve) => {
            this.term.write(chunk, resolve);
          }),
      );
    });

    this.exitPromise = new Promise((resolve) => {
      ptyProcess.onExit((e) => {
        this.exited = true;
        this.exitInfo = e;
        resolve(e);
      });
    });
  }

  static start(sandbox: Sandbox, opts: TuiLaunchOptions = {}): TuiSession {
    const cols = opts.cols ?? 120;
    const rows = opts.rows ?? 40;
    const args = opts.args ?? [];
    const cwd = opts.cwd ?? sandbox.workspaceDir;

    const term = new Terminal({
      cols,
      rows,
      scrollback: 2000,
      allowProposedApi: true,
    });

    const ptyProcess = pty.spawn(ACPC_BIN, args, {
      name: "xterm-256color",
      cols,
      rows,
      cwd,
      env: opts.env ?? sandbox.env,
    });

    return new TuiSession(ptyProcess, term, cols, rows);
  }

  get cursorVisible(): boolean {
    return this.cursorVisibleState;
  }

  get isExited(): boolean {
    return this.exited;
  }

  getRawOutput(): string {
    return this.rawChunks.join("");
  }

  getWindowTitle(): string {
    return this.windowTitle;
  }

  getWindowTitles(): string[] {
    return [...this.windowTitles];
  }

  async flush(): Promise<void> {
    await this.writeChain;
  }

  getCursor(): { x: number; y: number; visible: boolean } {
    const buf = this.term.buffer.active;
    return {
      x: buf.cursorX,
      y: buf.cursorY,
      visible: this.cursorVisibleState,
    };
  }

  getViewportLines(): string[] {
    const buf = this.term.buffer.active;
    const lines: string[] = [];
    for (let r = 0; r < this.rows; r++) {
      const line = buf.getLine(buf.viewportY + r);
      lines.push(line ? line.translateToString(true) : "");
    }
    return lines;
  }

  getAllBufferLines(): string[] {
    const buf = this.term.buffer.active;
    const lines: string[] = [];
    for (let r = 0; r < buf.length; r++) {
      const line = buf.getLine(r);
      lines.push(line ? line.translateToString(true) : "");
    }
    return lines;
  }

  getScreenText(): string {
    return this.getViewportLines().join("\n");
  }

  getHistoryText(): string {
    return this.getAllBufferLines().join("\n");
  }

  private extractCellInfo(row: number, col: number, cell: XtermCell): CellStyleInfo {
    const fgMode = cell.isFgRGB() ? "rgb" : cell.isFgPalette() ? "palette" : "default";
    const bgMode = cell.isBgRGB() ? "rgb" : cell.isBgPalette() ? "palette" : "default";
    const fgColor = cell.getFgColor();
    const bgColor = cell.getBgColor();
    return {
      col,
      row,
      char: cell.getChars() || " ",
      fgMode,
      fgColor,
      fgHex: colorValueToHex(fgMode, fgColor),
      bgMode,
      bgColor,
      bgHex: colorValueToHex(bgMode, bgColor),
      bold: cell.isBold() !== 0,
      dim: cell.isDim() !== 0,
      italic: cell.isItalic() !== 0,
      underline: cell.isUnderline() !== 0,
    };
  }

  getBufferRowCells(absRow: number, reportRow = absRow): CellStyleInfo[] {
    const buf = this.term.buffer.active;
    const line = buf.getLine(absRow);
    if (!line) return [];
    const reusable = buf.getNullCell();
    const cells: CellStyleInfo[] = [];
    for (let x = 0; x < line.length; x++) {
      const cell = line.getCell(x, reusable);
      if (!cell || cell.getWidth() === 0) continue;
      cells.push(this.extractCellInfo(reportRow, x, cell));
    }
    return cells;
  }

  getRowCells(viewportRow: number): CellStyleInfo[] {
    const buf = this.term.buffer.active;
    return this.getBufferRowCells(buf.viewportY + viewportRow, viewportRow);
  }

  private findNeedleInRows(
    rowCount: number,
    fetchRow: (r: number) => CellStyleInfo[],
    needle: string,
  ): Array<{ row: number; startCol: number; cells: CellStyleInfo[] }> {
    const matches: Array<{ row: number; startCol: number; cells: CellStyleInfo[] }> = [];
    for (let r = 0; r < rowCount; r++) {
      const cells = fetchRow(r);
      let rowText = "";
      const cellAtChar: number[] = [];
      for (let i = 0; i < cells.length; i++) {
        const ch = cells[i].char;
        for (let k = 0; k < ch.length; k++) {
          cellAtChar.push(i);
        }
        rowText += ch;
      }
      let idx = rowText.indexOf(needle);
      while (idx !== -1 && needle.length > 0) {
        const startCell = cellAtChar[idx] ?? 0;
        const endCell = (cellAtChar[idx + needle.length - 1] ?? startCell) + 1;
        const slice = cells.slice(startCell, endCell);
        matches.push({
          row: r,
          startCol: slice[0]?.col ?? idx,
          cells: slice,
        });
        idx = rowText.indexOf(needle, idx + 1);
      }
    }
    return matches;
  }

  findTextCells(needle: string): Array<{ row: number; startCol: number; cells: CellStyleInfo[] }> {
    return this.findNeedleInRows(this.rows, (r) => this.getRowCells(r), needle);
  }

  findAllBufferTextCells(needle: string): Array<{ row: number; startCol: number; cells: CellStyleInfo[] }> {
    const buf = this.term.buffer.active;
    return this.findNeedleInRows(buf.length, (r) => this.getBufferRowCells(r, r), needle);
  }

  async waitForScreen(
    predicate: (screen: string) => boolean,
    timeoutMs = 45_000,
    desc = "screen predicate",
  ): Promise<string> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await this.flush();
      const text = this.getScreenText();
      if (predicate(text)) {
        return text;
      }
      if (this.exited) {
        throw new Error(
          `PTY exited (code=${this.exitInfo?.exitCode}) before ${desc} matched.\n--- SCREEN (${this.cols}x${this.rows}) ---\n${text}\n--- RAW TAIL ---\n${stripAnsi(this.getRawOutput()).slice(-1500)}`,
        );
      }
      await sleep(50);
    }
    await this.flush();
    const text = this.getScreenText();
    throw new Error(
      `Timed out waiting for ${desc} after ${timeoutMs}ms.\n--- SCREEN (${this.cols}x${this.rows}) ---\n${text}`,
    );
  }

  async waitForText(pattern: string | RegExp, timeoutMs = 45_000): Promise<string> {
    return this.waitForScreen(
      (text) => (typeof pattern === "string" ? text.includes(pattern) : pattern.test(text)),
      timeoutMs,
      `TUI text ${String(pattern)}`,
    );
  }

  async waitForWindowTitle(
    matcher: string | RegExp | ((title: string) => boolean),
    timeoutMs = 15_000,
  ): Promise<string> {
    const matches = (title: string): boolean => {
      if (typeof matcher === "string") return title.includes(matcher);
      if (matcher instanceof RegExp) return matcher.test(title);
      return matcher(title);
    };
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await this.flush();
      if (matches(this.windowTitle)) {
        return this.windowTitle;
      }
      if (this.exited) {
        throw new Error(
          `PTY exited (code=${this.exitInfo?.exitCode}) before window title matched. Last=${JSON.stringify(this.windowTitle)}, history=${JSON.stringify(this.windowTitles)}`,
        );
      }
      await sleep(50);
    }
    await this.flush();
    if (matches(this.windowTitle)) {
      return this.windowTitle;
    }
    throw new Error(
      `Timed out waiting for window title after ${timeoutMs}ms. Last=${JSON.stringify(this.windowTitle)}, history=${JSON.stringify(this.windowTitles)}`,
    );
  }

  async waitForReadyIdle(timeoutMs = 45_000): Promise<string> {
    return this.waitForScreen(
      (text) => text.includes("Ask the agent anything") && /\S+\s+·\s+/.test(text),
      timeoutMs,
      "live ChatWidget ready (status line active)",
    );
  }

  async waitForAbsent(pattern: string | RegExp, timeoutMs = 20_000): Promise<string> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await this.flush();
      const text = this.getScreenText();
      const present = typeof pattern === "string" ? text.includes(pattern) : pattern.test(text);
      if (!present) {
        return text;
      }
      if (this.exited) return text;
      await sleep(50);
    }
    await this.flush();
    throw new Error(
      `Timed out waiting for TUI text ${String(pattern)} to disappear.\n--- SCREEN ---\n${this.getScreenText()}`,
    );
  }

  async waitForStableScreen(quietMs = 300, timeoutMs = 10_000): Promise<string> {
    const deadline = Date.now() + timeoutMs;
    await this.flush();
    let prev = this.getScreenText();
    let lastChange = Date.now();
    while (Date.now() < deadline) {
      await sleep(60);
      await this.flush();
      const cur = this.getScreenText();
      if (cur !== prev) {
        prev = cur;
        lastChange = Date.now();
      } else if (Date.now() - lastChange >= quietMs) {
        return cur;
      }
    }
    return prev;
  }

  writeRaw(seq: string): void {
    this.ptyProcess.write(seq);
  }

  async typeText(text: string, charDelayMs = 18): Promise<void> {
    for (const ch of text) {
      this.ptyProcess.write(ch);
      if (charDelayMs > 0) {
        await sleep(charDelayMs);
      }
    }
  }

  async pasteText(text: string): Promise<void> {
    this.ptyProcess.write(`\x1b[200~${text}\x1b[201~`);
    await sleep(60);
  }

  async pressEnter(): Promise<void> {
    this.ptyProcess.write("\r");
    await sleep(40);
  }

  async pressEsc(): Promise<void> {
    this.ptyProcess.write("\x1b");
    await sleep(40);
  }

  async pressCtrlC(): Promise<void> {
    this.ptyProcess.write("\x03");
    await sleep(40);
  }

  async pressCtrlD(): Promise<void> {
    this.ptyProcess.write("\x04");
    await sleep(40);
  }

  async pressTab(): Promise<void> {
    this.ptyProcess.write("\t");
    await sleep(40);
  }

  async pressShiftTab(): Promise<void> {
    this.ptyProcess.write("\x1b[Z");
    await sleep(40);
  }

  async pressUp(): Promise<void> {
    this.ptyProcess.write("\x1b[A");
    await sleep(40);
  }

  async pressDown(): Promise<void> {
    this.ptyProcess.write("\x1b[B");
    await sleep(40);
  }

  async pressRight(): Promise<void> {
    this.ptyProcess.write("\x1b[C");
    await sleep(40);
  }

  async pressLeft(): Promise<void> {
    this.ptyProcess.write("\x1b[D");
    await sleep(40);
  }

  async pressSpace(): Promise<void> {
    this.ptyProcess.write(" ");
    await sleep(40);
  }

  async pressBackspace(count = 1): Promise<void> {
    for (let i = 0; i < count; i++) {
      this.ptyProcess.write("\x7f");
      await sleep(25);
    }
  }

  /** Navigate a SelectionView popup bidirectionally by matching its bottom hint block. */
  async choosePopupItem(targetLabel: string | RegExp, maxSteps = 12): Promise<void> {
    const matches = (line: string) =>
      typeof targetLabel === "string" ? line.includes(targetLabel) : targetLabel.test(line);
    for (let i = 0; i < maxSteps; i++) {
      await this.flush();
      const lines = this.getViewportLines();
      let footerIdx = -1;
      for (let r = lines.length - 1; r >= 0; r--) {
        if (lines[r].includes("enter ") && lines[r].includes("esc")) {
          footerIdx = r;
          break;
        }
      }
      const start = footerIdx >= 0 ? Math.max(0, footerIdx - 14) : Math.max(0, lines.length - 16);
      const end = footerIdx >= 0 ? footerIdx : lines.length;
      const popupLines = lines.slice(start, end);

      let activeIdx = -1;
      let targetIdx = -1;
      for (let r = popupLines.length - 1; r >= 0; r--) {
        if (activeIdx === -1 && /^\s*[›❯]\s/.test(popupLines[r])) {
          activeIdx = r;
        }
        if (targetIdx === -1 && matches(popupLines[r])) {
          targetIdx = r;
        }
      }
      if (activeIdx !== -1 && matches(popupLines[activeIdx])) {
        await this.pressEnter();
        return;
      }
      if (targetIdx !== -1 && activeIdx !== -1 && targetIdx < activeIdx) {
        await this.pressUp();
      } else {
        await this.pressDown();
      }
    }
    throw new Error(
      `Could not highlight popup item ${String(targetLabel)}.\n--- SCREEN ---\n${this.getScreenText()}`,
    );
  }

  async submitPrompt(text: string): Promise<void> {
    if (text.length > 24) {
      await this.pasteText(text);
      await sleep(120);
    } else {
      await this.typeText(text, 16);
      await sleep(120);
    }
    await this.pressEnter();
  }

  async captureFrame(id: string, scenario: string, stack: string, title: string): Promise<CapturedTuiFrame> {
    await this.flush();
    const cursor = this.getCursor();
    const plainLines = this.getViewportLines();
    const styledRows: TuiCellRun[][] = [];

    for (let r = 0; r < this.rows; r++) {
      const cells = this.getRowCells(r);
      const runs: TuiCellRun[] = [];
      for (const c of cells) {
        const styleKey = `${c.fgHex ?? ""}|${c.bgHex ?? ""}|${c.bold ? 1 : 0}${c.dim ? 1 : 0}${c.italic ? 1 : 0}${c.underline ? 1 : 0}`;
        const prev = runs[runs.length - 1];
        const prevKey = prev
          ? `${prev.fg ?? ""}|${prev.bg ?? ""}|${prev.bold ? 1 : 0}${prev.dim ? 1 : 0}${prev.italic ? 1 : 0}${prev.underline ? 1 : 0}`
          : null;
        if (prev && prevKey === styleKey) {
          prev.text += c.char;
        } else {
          runs.push({
            text: c.char,
            ...(c.fgHex ? { fg: c.fgHex } : {}),
            ...(c.bgHex ? { bg: c.bgHex } : {}),
            ...(c.bold ? { bold: true } : {}),
            ...(c.dim ? { dim: true } : {}),
            ...(c.italic ? { italic: true } : {}),
            ...(c.underline ? { underline: true } : {}),
          });
        }
      }
      // Trim trailing unstyled spaces from run list to keep snapshot JSON compact
      while (runs.length > 0) {
        const last = runs[runs.length - 1];
        if (!last.bg && !last.underline && /^ +$/.test(last.text)) {
          runs.pop();
        } else {
          if (!last.bg && !last.underline) {
            last.text = last.text.replace(/ +$/, "");
          }
          break;
        }
      }
      styledRows.push(runs);
    }

    const frame: CapturedTuiFrame = {
      id,
      scenario,
      stack,
      title,
      timestamp: new Date().toISOString(),
      cols: this.cols,
      rows: this.rows,
      cursorX: cursor.x,
      cursorY: cursor.y,
      cursorVisible: cursor.visible,
      plainLines,
      styledRows,
    };
    saveCapturedFrame(frame);
    return frame;
  }

  async waitForExit(timeoutMs = 15_000): Promise<{ exitCode: number; signal?: number; rawOutput: string; cleanOutput: string }> {
    const res = await Promise.race([
      this.exitPromise,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), timeoutMs)),
    ]);
    if (res === null) {
      await this.flush();
      throw new Error(
        `Timed out waiting for TUI to exit after ${timeoutMs}ms.\n--- SCREEN ---\n${this.getScreenText()}`,
      );
    }
    const rawOutput = this.getRawOutput();
    return {
      ...res,
      rawOutput,
      cleanOutput: stripAnsi(rawOutput),
    };
  }

  async dispose(): Promise<void> {
    if (!this.exited) {
      try {
        // Kill the whole process group (acpc + spawned ACP child) when possible so temp dirs release cleanly.
        if (this.ptyProcess.pid) {
          try {
            process.kill(-this.ptyProcess.pid, "SIGKILL");
          } catch {
            this.ptyProcess.kill("SIGKILL");
          }
        } else {
          this.ptyProcess.kill("SIGKILL");
        }
      } catch {
        // ignore if already gone
      }
      await Promise.race([this.exitPromise, sleep(2000)]);
    }
    this.term.dispose();
  }
}
