import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { ACPC_BIN, type Sandbox } from "./sandbox.js";

export interface AppServerNotification {
  method: string;
  params: Record<string, unknown>;
  emittedAtMs?: number;
}

export interface AppServerIncomingRequest {
  id: number | string;
  method: string;
  params: Record<string, unknown>;
}

export class AppServerRpcError extends Error {
  readonly code: number;
  readonly data: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(`JSON-RPC error (${code}): ${message}`);
    this.name = "AppServerRpcError";
    this.code = code;
    this.data = data;
  }
}

export type ServerRequestHandler = (
  req: AppServerIncomingRequest,
) => Promise<unknown> | unknown;

export interface ProtocolClientOptions {
  cwd?: string;
  agent?: string;
  yolo?: boolean;
  extraArgs?: string[];
}

export class AppServerClient {
  readonly proc: ChildProcessWithoutNullStreams;
  readonly notifications: AppServerNotification[] = [];
  readonly serverRequests: AppServerIncomingRequest[] = [];
  readonly stderrLines: string[] = [];

  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (val: unknown) => void; reject: (err: Error) => void; method: string }
  >();
  private readonly requestHandlers = new Map<string, ServerRequestHandler>();
  private readonly waiters: Array<() => void> = [];
  private exited = false;
  private exitPromise: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;

  private constructor(proc: ChildProcessWithoutNullStreams) {
    this.proc = proc;

    let stdoutBuf = "";
    proc.stdout.setEncoding("utf8");
    proc.stdout.on("data", (chunk: string) => {
      stdoutBuf += chunk;
      let nl = stdoutBuf.indexOf("\n");
      while (nl !== -1) {
        const line = stdoutBuf.slice(0, nl).trim();
        stdoutBuf = stdoutBuf.slice(nl + 1);
        if (line) {
          this.handleLine(line);
        }
        nl = stdoutBuf.indexOf("\n");
      }
    });

    let stderrBuf = "";
    proc.stderr.setEncoding("utf8");
    proc.stderr.on("data", (chunk: string) => {
      stderrBuf += chunk;
      let nl = stderrBuf.indexOf("\n");
      while (nl !== -1) {
        const line = stderrBuf.slice(0, nl);
        stderrBuf = stderrBuf.slice(nl + 1);
        this.stderrLines.push(line);
        nl = stderrBuf.indexOf("\n");
      }
    });

    this.exitPromise = new Promise((resolve) => {
      proc.on("exit", (code, signal) => {
        this.exited = true;
        for (const [, p] of this.pending) {
          p.reject(
            new Error(
              `acpc app-server exited (code=${code}, signal=${signal}) while awaiting ${p.method}. stderr:\n${this.stderrLines.slice(-20).join("\n")}`,
            ),
          );
        }
        this.pending.clear();
        this.wakeWaiters();
        resolve({ code, signal });
      });
    });
  }

  static start(sandbox: Sandbox, opts: ProtocolClientOptions = {}): AppServerClient {
    const args: string[] = [];
    if (opts.cwd) {
      args.push("-C", opts.cwd);
    }
    if (opts.agent) {
      args.push("-a", opts.agent);
    }
    if (opts.yolo) {
      args.push("--yolo");
    }
    if (opts.extraArgs) {
      args.push(...opts.extraArgs);
    }
    args.push("app-server");

    const proc = spawn(ACPC_BIN, args, {
      cwd: opts.cwd ?? sandbox.workspaceDir,
      env: sandbox.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    return new AppServerClient(proc);
  }

  private wakeWaiters(): void {
    const copy = this.waiters.splice(0, this.waiters.length);
    for (const fn of copy) fn();
  }

  private handleLine(line: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      this.stderrLines.push(`[non-json stdout] ${line}`);
      return;
    }

    if ("id" in msg && !("method" in msg)) {
      const id = msg.id as number;
      const entry = this.pending.get(id);
      if (!entry) return;
      this.pending.delete(id);
      if ("error" in msg && msg.error && typeof msg.error === "object") {
        const errObj = msg.error as { code?: number; message?: string; data?: unknown };
        entry.reject(
          new AppServerRpcError(errObj.code ?? -32000, errObj.message ?? "Unknown RPC error", errObj.data),
        );
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    if ("id" in msg && "method" in msg) {
      const req: AppServerIncomingRequest = {
        id: msg.id as number | string,
        method: String(msg.method),
        params: (msg.params as Record<string, unknown>) ?? {},
      };
      this.serverRequests.push(req);
      this.wakeWaiters();
      void this.dispatchServerRequest(req);
      return;
    }

    if ("method" in msg) {
      const note: AppServerNotification = {
        method: String(msg.method),
        params: (msg.params as Record<string, unknown>) ?? {},
        ...(typeof msg.emittedAtMs === "number" ? { emittedAtMs: msg.emittedAtMs } : {}),
      };
      this.notifications.push(note);
      this.wakeWaiters();
    }
  }

  private async dispatchServerRequest(req: AppServerIncomingRequest): Promise<void> {
    const handler = this.requestHandlers.get(req.method) ?? this.requestHandlers.get("*");
    if (!handler) {
      this.writeLine({
        id: req.id,
        error: { code: -32601, message: `Test harness has no handler for ${req.method}` },
      });
      return;
    }
    try {
      const result = await handler(req);
      if (!this.exited && !this.proc.stdin.destroyed) {
        this.writeLine({ id: req.id, result });
      }
    } catch (err) {
      if (!this.exited && !this.proc.stdin.destroyed) {
        this.writeLine({
          id: req.id,
          error: {
            code: -32000,
            message: err instanceof Error ? err.message : String(err),
          },
        });
      }
    }
  }

  onServerRequest(method: string, handler: ServerRequestHandler): void {
    this.requestHandlers.set(method, handler);
  }

  private writeLine(payload: unknown): void {
    this.proc.stdin.write(JSON.stringify(payload) + "\n");
  }

  sendNotification(method: string, params?: unknown): void {
    const msg: Record<string, unknown> = { method };
    if (params !== undefined) msg.params = params;
    this.writeLine(msg);
  }

  sendRawRequest(method: string, params?: unknown): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      const msg: Record<string, unknown> = { id, method };
      if (params !== undefined) msg.params = params;
      this.writeLine(msg);
    });
  }

  request<T = Record<string, unknown>>(method: string, params: unknown = {}): Promise<T> {
    return this.sendRawRequest(method, params) as Promise<T>;
  }

  async expectError(method: string, params: unknown, expectedCode: number): Promise<AppServerRpcError> {
    try {
      await this.sendRawRequest(method, params);
    } catch (err) {
      if (err instanceof AppServerRpcError) {
        if (err.code !== expectedCode) {
          throw new Error(`Expected RPC code ${expectedCode} for ${method}, got ${err.code}: ${err.message}`);
        }
        return err;
      }
      throw err;
    }
    throw new Error(`Expected ${method} to fail with RPC code ${expectedCode}, but it succeeded`);
  }

  async initialize(clientName = "acpc-e2e"): Promise<Record<string, unknown>> {
    const res = await this.request<Record<string, unknown>>("initialize", {
      clientInfo: { name: clientName, title: "ACPC E2E", version: "1.0.0" },
      capabilities: { experimentalApi: true },
    });
    this.sendNotification("initialized");
    return res;
  }

  mark(): number {
    return this.notifications.length;
  }

  async waitForNotification(
    method: string,
    predicate: (params: Record<string, unknown>, full: AppServerNotification) => boolean = () => true,
    timeoutMs = 45_000,
    fromIndex = 0,
  ): Promise<AppServerNotification> {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      for (let i = fromIndex; i < this.notifications.length; i++) {
        const note = this.notifications[i];
        if (note.method === method && predicate(note.params, note)) {
          return note;
        }
      }
      if (this.exited) {
        throw new Error(
          `Process exited before notification "${method}" arrived. Seen since ${fromIndex}: ${this.notifications
            .slice(fromIndex)
            .map((n) => n.method)
            .join(", ")}. stderr:\n${this.stderrLines.slice(-20).join("\n")}`,
        );
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        const tail = this.notifications.slice(-12).map((n) => ({
          method: n.method,
          itemType: (n.params?.item as { type?: string } | undefined)?.type,
          status: (n.params?.turn as { status?: string } | undefined)?.status ?? (n.params?.item as { status?: string } | undefined)?.status,
        }));
        throw new Error(
          `Timed out waiting for notification "${method}" after ${timeoutMs}ms (total seen: ${this.notifications.length}). Last 12: ${JSON.stringify(tail)}`,
        );
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => resolve(), Math.min(remaining, 100));
        this.waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }

  async waitForServerRequest(
    method: string,
    predicate: (req: AppServerIncomingRequest) => boolean = () => true,
    timeoutMs = 30_000,
    fromIndex = 0,
  ): Promise<AppServerIncomingRequest> {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      for (let i = fromIndex; i < this.serverRequests.length; i++) {
        const req = this.serverRequests[i];
        if (req.method === method && predicate(req)) {
          return req;
        }
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0 || this.exited) {
        throw new Error(`Timed out waiting for serverRequest "${method}"`);
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => resolve(), Math.min(remaining, 100));
        this.waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }

  async close(): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
    if (!this.exited) {
      if (!this.proc.stdin.destroyed) {
        this.proc.stdin.end();
      }
      const res = await Promise.race([
        this.exitPromise,
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 5000)),
      ]);
      if (res === null && !this.exited) {
        this.proc.kill("SIGKILL");
        return await this.exitPromise;
      }
      return res ?? (await this.exitPromise);
    }
    return await this.exitPromise;
  }
}
