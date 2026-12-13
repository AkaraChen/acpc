import http from "node:http";
import { createEmulator, type Emulator } from "emulate";

export type AiFormat = "anthropic-messages" | "openai-responses" | "openai-chat";

export interface AiTiming {
  ttftMs?: number;
  chunkDelayMs?: number | number[];
}

export interface AiMatch {
  task?: "text";
  model?: string;
  format?: AiFormat;
  stream?: boolean;
  textContains?: string;
  tool?: string;
  hasToolResult?: boolean;
  file?: boolean | string;
}

export type AiReplyEvent =
  | { type: "text"; text: string }
  | { type: "reasoning"; text: string }
  | { type: "refusal"; text: string }
  | { type: "object"; value: unknown }
  | { type: "tool_call"; id?: string; name: string; arguments: Record<string, unknown> };

export interface AiErrorSpec {
  status: number;
  message: string;
  type?: string;
  code?: string;
  param?: string;
  headers?: Record<string, string>;
}

export interface AiFaultSpec {
  afterChunks: number;
  kind: "disconnect" | "stall";
  stallMs?: number;
}

export interface AiRule {
  id: string;
  match?: AiMatch;
  times?: number;
  reply?: AiReplyEvent[];
  variants?: Array<{
    reply?: AiReplyEvent[];
    error?: AiErrorSpec;
    finish?: "stop" | "tool_calls" | "length" | "refusal" | "content_filter";
    timing?: AiTiming;
    fault?: AiFaultSpec;
  }>;
  error?: AiErrorSpec;
  finish?: "stop" | "tool_calls" | "length" | "refusal" | "content_filter";
  timing?: AiTiming;
  fault?: AiFaultSpec;
}

export interface AiCallPart {
  type: "text" | "tool_call" | "tool_result" | "file";
  text?: string;
  id?: string;
  name?: string;
  arguments?: string;
  output?: string;
  isError?: boolean;
  mediaType?: string;
  source?: string;
  bytes?: number;
  sha256?: string;
  ref?: string;
}

export interface AiCallMessage {
  role: "system" | "user" | "assistant" | "tool" | "developer";
  parts: AiCallPart[];
}

export interface AiCallRecord {
  seq: number;
  time: string;
  format: AiFormat;
  path: string;
  model: string;
  stream: boolean;
  messages: AiCallMessage[];
  tools: string[];
  toolChoice: unknown;
  references: unknown[];
  store: boolean;
  matched: { id: string; remaining: number | null; rule: AiRule } | { default: string } | null;
  status: number;
  fault: string;
  delivery: string;
  warnings: string[];
  previousResponseId?: string;
  reply?: { finish: string; summary: string };
}

export interface AiConfigPayload {
  rules: AiRule[];
  strict?: boolean;
  timing?: AiTiming;
  random?: { seed: number };
  models?: string[];
}

export class EmulateController {
  readonly emulator: Emulator;
  readonly proxyServer: http.Server;
  readonly upstreamUrl: string;
  readonly port: number;
  readonly url: string;
  readonly anthropicBaseUrl: string;
  readonly openAiBaseUrl: string;

  private constructor(emulator: Emulator, proxyServer: http.Server, upstreamUrl: string, proxyPort: number) {
    this.emulator = emulator;
    this.proxyServer = proxyServer;
    this.upstreamUrl = upstreamUrl;
    this.port = proxyPort;
    this.url = `http://127.0.0.1:${this.port}`;
    this.anthropicBaseUrl = this.url;
    this.openAiBaseUrl = `${this.url}/v1`;
  }

  static async start(): Promise<EmulateController> {
    const emulator = await createEmulator({
      service: "ai",
      port: 0,
      hostname: "127.0.0.1",
    });
    const upstream = new URL(emulator.url);

    const proxyServer = http.createServer((req, res) => {
      const reqUrl = new URL(req.url ?? "/", emulator.url);
      const isResponsesPost = req.method === "POST" && reqUrl.pathname === "/v1/responses";

      if (!isResponsesPost) {
        const headers = { ...req.headers, host: upstream.host };
        const upReq = http.request(
          {
            hostname: upstream.hostname,
            port: upstream.port,
            path: `${reqUrl.pathname}${reqUrl.search}`,
            method: req.method,
            headers,
          },
          (upRes) => {
            res.writeHead(upRes.statusCode ?? 502, upRes.headers);
            upRes.pipe(res);
            upRes.on("error", () => res.destroy());
          },
        );
        res.on("close", () => {
          if (!res.writableEnded) upReq.destroy();
        });
        upReq.on("error", (err) => {
          if (!res.headersSent) res.writeHead(502, { "Content-Type": "text/plain" });
          res.end(String(err));
        });
        req.pipe(upReq);
        return;
      }

      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const rawBody = Buffer.concat(chunks);
        let parsed: Record<string, unknown> | null = null;
        try {
          parsed = JSON.parse(rawBody.toString("utf8")) as Record<string, unknown>;
        } catch {
          parsed = null;
        }

        const flattenedToOrig = new Map<string, { namespace: string; name: string }>();
        const joinNs = (ns: string, name: string) => (ns.endsWith("__") ? `${ns}${name}` : `${ns}__${name}`);

        if (parsed && Array.isArray(parsed.tools)) {
          const rewrittenTools: unknown[] = [];
          for (const tool of parsed.tools) {
            if (
              tool &&
              typeof tool === "object" &&
              (tool as { type?: unknown }).type === "namespace" &&
              typeof (tool as { name?: unknown }).name === "string" &&
              Array.isArray((tool as { tools?: unknown }).tools)
            ) {
              const nsName = (tool as { name: string }).name;
              for (const inner of (tool as { tools: Array<Record<string, unknown>> }).tools) {
                if (inner && inner.type === "function" && typeof inner.name === "string") {
                  const flatName = joinNs(nsName, inner.name);
                  flattenedToOrig.set(flatName, { namespace: nsName, name: inner.name });
                  rewrittenTools.push({
                    type: "function",
                    name: flatName,
                    description: inner.description ?? "",
                    parameters: inner.parameters ?? { type: "object", properties: {} },
                    ...(inner.strict !== undefined ? { strict: inner.strict } : {}),
                  });
                } else {
                  rewrittenTools.push(inner);
                }
              }
            } else {
              rewrittenTools.push(tool);
            }
          }
          parsed.tools = rewrittenTools;
        }

        if (parsed && Array.isArray(parsed.input)) {
          parsed.input = parsed.input.map((item) => {
            if (
              item &&
              typeof item === "object" &&
              (item as { type?: unknown }).type === "function_call" &&
              typeof (item as { namespace?: unknown }).namespace === "string" &&
              (item as { namespace: string }).namespace.length > 0 &&
              typeof (item as { name?: unknown }).name === "string"
            ) {
              const nsName = (item as { namespace: string }).namespace;
              const fnName = (item as { name: string }).name;
              const flatName = joinNs(nsName, fnName);
              flattenedToOrig.set(flatName, { namespace: nsName, name: fnName });
              const clone = { ...(item as Record<string, unknown>) };
              delete clone.namespace;
              clone.name = flatName;
              return clone;
            }
            return item;
          });
        }

        const forwardRaw = flattenedToOrig.size === 0 || !parsed;
        const outBody = forwardRaw ? rawBody : Buffer.from(JSON.stringify(parsed), "utf8");
        const outHeaders: http.OutgoingHttpHeaders = { ...req.headers, host: upstream.host };
        delete outHeaders["content-length"];
        outHeaders["content-length"] = String(outBody.length);

        const unflattenItem = (item: unknown) => {
          if (!item || typeof item !== "object") return;
          const rec = item as Record<string, unknown>;
          if (rec.type === "function_call" && typeof rec.name === "string") {
            const orig = flattenedToOrig.get(rec.name);
            if (orig) {
              rec.namespace = orig.namespace;
              rec.name = orig.name;
            }
          }
        };

        const upReq = http.request(
          {
            hostname: upstream.hostname,
            port: upstream.port,
            path: `${reqUrl.pathname}${reqUrl.search}`,
            method: "POST",
            headers: outHeaders,
          },
          (upRes) => {
            if (forwardRaw) {
              res.writeHead(upRes.statusCode ?? 502, upRes.headers);
              upRes.pipe(res);
              upRes.on("error", () => res.destroy());
              return;
            }

            const respHeaders: http.OutgoingHttpHeaders = { ...upRes.headers };
            delete respHeaders["content-length"];
            const contentType = String(upRes.headers["content-type"] ?? "");

            if (contentType.includes("text/event-stream")) {
              res.writeHead(upRes.statusCode ?? 200, respHeaders);
              let sseBuf = "";
              upRes.setEncoding("utf8");
              upRes.on("data", (chunk: string) => {
                sseBuf += chunk;
                let nl = sseBuf.indexOf("\n");
                while (nl !== -1) {
                  let line = sseBuf.slice(0, nl);
                  sseBuf = sseBuf.slice(nl + 1);
                  if (line.startsWith("data: ")) {
                    const dataStr = line.slice(6).trim();
                    if (dataStr && dataStr !== "[DONE]") {
                      try {
                        const obj = JSON.parse(dataStr) as Record<string, unknown>;
                        if (obj.item) unflattenItem(obj.item);
                        const respObj = obj.response as { output?: unknown[] } | undefined;
                        if (respObj && Array.isArray(respObj.output)) {
                          respObj.output.forEach(unflattenItem);
                        }
                        line = `data: ${JSON.stringify(obj)}`;
                      } catch {
                        // preserve non-JSON data line verbatim
                      }
                    }
                  }
                  res.write(`${line}\n`);
                  nl = sseBuf.indexOf("\n");
                }
              });
              upRes.on("end", () => {
                if (sseBuf.length > 0) res.write(sseBuf);
                res.end();
              });
              upRes.on("error", () => res.destroy());
            } else {
              const bodyChunks: Buffer[] = [];
              upRes.on("data", (c: Buffer) => bodyChunks.push(c));
              upRes.on("end", () => {
                let buf = Buffer.concat(bodyChunks);
                try {
                  const obj = JSON.parse(buf.toString("utf8")) as Record<string, unknown>;
                  if (Array.isArray(obj.output)) {
                    obj.output.forEach(unflattenItem);
                  }
                  buf = Buffer.from(JSON.stringify(obj), "utf8");
                } catch {
                  // leave non-JSON body intact
                }
                respHeaders["content-length"] = String(buf.length);
                res.writeHead(upRes.statusCode ?? 200, respHeaders);
                res.end(buf);
              });
              upRes.on("error", () => res.destroy());
            }
          },
        );
        res.on("close", () => {
          if (!res.writableEnded) upReq.destroy();
        });
        upReq.on("error", (err) => {
          if (!res.headersSent) res.writeHead(502, { "Content-Type": "text/plain" });
          res.end(String(err));
        });
        upReq.end(outBody);
      });
    });

    await new Promise<void>((resolve, reject) => {
      proxyServer.once("error", reject);
      proxyServer.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = proxyServer.address();
    if (!addr || typeof addr === "string") {
      throw new Error("Failed to bind emulate proxy server");
    }
    return new EmulateController(emulator, proxyServer, emulator.url, addr.port);
  }

  async setConfig(payload: AiConfigPayload): Promise<void> {
    const res = await fetch(`${this.url}/_ai/rules`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`PUT /_ai/rules failed (${res.status}): ${text}`);
    }
  }

  async setRules(rules: AiRule[], opts: Omit<AiConfigPayload, "rules"> = {}): Promise<void> {
    await this.setConfig({ rules, ...opts });
  }

  async getRules(): Promise<AiConfigPayload & { rules: Array<AiRule & { remaining: number | null }> }> {
    const res = await fetch(`${this.url}/_ai/rules`);
    if (!res.ok) {
      throw new Error(`GET /_ai/rules failed (${res.status}): ${await res.text()}`);
    }
    return (await res.json()) as AiConfigPayload & { rules: Array<AiRule & { remaining: number | null }> };
  }

  async getCalls(): Promise<AiCallRecord[]> {
    const res = await fetch(`${this.url}/_ai/calls`);
    if (!res.ok) {
      throw new Error(`GET /_ai/calls failed (${res.status}): ${await res.text()}`);
    }
    return (await res.json()) as AiCallRecord[];
  }

  async clearCalls(): Promise<void> {
    const res = await fetch(`${this.url}/_ai/calls`, { method: "DELETE" });
    if (!res.ok) {
      throw new Error(`DELETE /_ai/calls failed (${res.status}): ${await res.text()}`);
    }
  }

  async reset(): Promise<void> {
    const res = await fetch(`${this.url}/_ai/reset`, { method: "POST" });
    if (!res.ok) {
      throw new Error(`POST /_ai/reset failed (${res.status}): ${await res.text()}`);
    }
  }

  async waitForCall(
    predicate: (call: AiCallRecord, index: number, all: AiCallRecord[]) => boolean,
    timeoutMs = 30_000,
  ): Promise<AiCallRecord> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const calls = await this.getCalls();
      const idx = calls.findIndex((c, i) => predicate(c, i, calls));
      if (idx !== -1) {
        return calls[idx];
      }
      await new Promise((r) => setTimeout(r, 40));
    }
    const lastCalls = await this.getCalls();
    throw new Error(
      `Timed out waiting for matching /_ai/calls entry after ${timeoutMs}ms. Captured ${lastCalls.length} call(s): ${JSON.stringify(
        lastCalls.map((c) => ({ seq: c.seq, format: c.format, model: c.model, status: c.status, delivery: c.delivery, matched: c.matched })),
      )}`,
    );
  }

  async close(): Promise<void> {
    await new Promise<void>((resolve) => {
      this.proxyServer.close(() => resolve());
    });
    await this.emulator.close();
  }
}
