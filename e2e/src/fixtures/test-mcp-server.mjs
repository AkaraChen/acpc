#!/usr/bin/env node
import { appendFileSync, mkdirSync } from "node:fs";
import http from "node:http";
import { dirname } from "node:path";

const args = process.argv.slice(2);
const modeFlag = args[0] ?? "--stdio";
const portArg = Number(args[1] ?? "0");
const auditFile = process.env.MCP_AUDIT_FILE || null;

function audit(event) {
  if (!auditFile) return;
  try {
    mkdirSync(dirname(auditFile), { recursive: true });
    appendFileSync(auditFile, JSON.stringify({ ts: new Date().toISOString(), ...event }) + "\n");
  } catch {
    // best-effort
  }
}

const TOOLS = [
  {
    name: "lookup_ticket",
    description: "Look up an engineering ticket by id in the local E2E MCP server.",
    inputSchema: {
      type: "object",
      properties: {
        ticket_id: { type: "string", description: "Ticket ID such as ACPC-957" },
      },
      required: ["ticket_id"],
      additionalProperties: false,
    },
  },
  {
    name: "elicit_release_config",
    description: "Request release configuration parameters via MCP elicitation.",
    inputSchema: {
      type: "object",
      properties: {
        mode: {
          type: "string",
          enum: ["single", "single_other", "multi", "multi_other", "number", "boolean", "mixed", "cancel"],
        },
      },
      required: ["mode"],
      additionalProperties: false,
    },
  },
];

function schemaForMode(mode) {
  switch (mode) {
    case "single":
      return {
        message: "Select deployment target environment",
        requestedSchema: {
          type: "object",
          properties: {
            env: {
              type: "string",
              title: "Target Env",
              oneOf: [
                { const: "staging", title: "Staging" },
                { const: "prod", title: "Production" },
              ],
            },
          },
          required: ["env"],
        },
      };
    case "single_other":
      return {
        message: "Select deployment target environment",
        requestedSchema: {
          type: "object",
          properties: {
            env: {
              type: "string",
              title: "Target Env",
              oneOf: [
                { const: "staging", title: "Staging" },
                { const: "prod", title: "Production" },
              ],
            },
            env_custom: {
              type: "string",
              title: "Other",
              description: "Custom environment name",
            },
          },
          required: ["env"],
        },
      };
    case "multi_other":
      return {
        message: "Select components to deploy",
        requestedSchema: {
          type: "object",
          properties: {
            targets: {
              type: "array",
              title: "Components",
              minItems: 1,
              items: {
                anyOf: [
                  { const: "web", title: "Web" },
                  { const: "api", title: "API" },
                  { const: "cli", title: "CLI" },
                ],
              },
            },
            targets_custom: {
              type: "string",
              title: "Other",
              description: "Custom component",
            },
          },
          required: ["targets"],
        },
      };
    case "multi":
      return {
        message: "Select components to deploy",
        requestedSchema: {
          type: "object",
          properties: {
            targets: {
              type: "array",
              title: "Components",
              minItems: 1,
              items: {
                anyOf: [
                  { const: "web", title: "Web" },
                  { const: "api", title: "API" },
                  { const: "cli", title: "CLI" },
                ],
              },
            },
          },
          required: ["targets"],
        },
      };
    case "number":
      return {
        message: "Choose replica count",
        requestedSchema: {
          type: "object",
          properties: {
            replicas: {
              type: "integer",
              title: "Replicas",
              description: "Replica count between 1 and 10",
              minimum: 1,
              maximum: 10,
            },
          },
          required: ["replicas"],
        },
      };
    case "boolean":
      return {
        message: "Enable dry-run mode?",
        requestedSchema: {
          type: "object",
          properties: {
            dry_run: {
              type: "boolean",
              title: "Dry Run",
              description: "Simulate without applying changes",
            },
          },
          required: ["dry_run"],
        },
      };
    case "mixed":
    case "cancel":
    default:
      return {
        message: "Configure release replicas and dry run",
        requestedSchema: {
          type: "object",
          properties: {
            replicas: {
              type: "integer",
              title: "Replicas",
              description: "Integer from 1 to 10",
              minimum: 1,
              maximum: 10,
            },
            dry_run: {
              type: "boolean",
              title: "Dry Run",
              description: "Whether to perform a dry run",
            },
          },
          required: ["replicas", "dry_run"],
        },
      };
  }
}

let nextClientReqId = 9000;
const pendingClientRequests = new Map();

async function handleJsonRpc(msg, sendToClient) {
  if (!msg || typeof msg !== "object") return null;

  // Handle response from client to our server->client request (e.g. elicitation/create)
  if ("id" in msg && !("method" in msg)) {
    audit({ dir: "client->mcp:response", transport: modeFlag, msg });
    const pending = pendingClientRequests.get(msg.id);
    if (pending) {
      pendingClientRequests.delete(msg.id);
      if (msg.error) {
        pending.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      } else {
        pending.resolve(msg.result);
      }
    }
    return null;
  }

  const { id, method, params } = msg;
  audit({ dir: "client->mcp", transport: modeFlag, method, params });

  if (method === "initialize") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: params?.protocolVersion ?? "2025-03-26",
        capabilities: {
          tools: { listChanged: false },
        },
        serverInfo: { name: "acpc-e2e-mcp", version: "0.1.0" },
      },
    };
  }

  if (method === "notifications/initialized" || id === undefined) {
    return null;
  }

  if (method === "ping") {
    return { jsonrpc: "2.0", id, result: {} };
  }

  if (method === "tools/list") {
    return { jsonrpc: "2.0", id, result: { tools: TOOLS } };
  }

  if (method === "tools/call") {
    const toolName = params?.name;
    const toolArgs = params?.arguments ?? {};
    if (toolName === "lookup_ticket") {
      const ticketId = String(toolArgs.ticket_id ?? "UNKNOWN");
      const payload = {
        ticket_id: ticketId,
        title: `MCP Lookup Result for ${ticketId}`,
        status: "verified_via_mcp",
        transport: modeFlag,
      };
      audit({ event: "tool_executed", toolName, toolArgs, payload });
      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify(payload) }],
        },
      };
    }

    if (toolName === "elicit_release_config") {
      const mode = String(toolArgs.mode ?? "mixed");
      const reqId = nextClientReqId++;
      const elicitParams = { mode: "form", ...schemaForMode(mode) };
      audit({ dir: "mcp->client:request", transport: modeFlag, method: "elicitation/create", params: elicitParams });
      try {
        const result = await new Promise((resolve, reject) => {
          pendingClientRequests.set(reqId, { resolve, reject });
          sendToClient({
            jsonrpc: "2.0",
            id: reqId,
            method: "elicitation/create",
            params: elicitParams,
          });
        });
        audit({ event: "elicitation_completed", mode, result });
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: JSON.stringify({ mode, elicitation: result }) }],
          },
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        audit({ event: "elicitation_error", mode, error: message });
        return {
          jsonrpc: "2.0",
          id,
          result: {
            isError: true,
            content: [{ type: "text", text: JSON.stringify({ mode, error: message }) }],
          },
        };
      }
    }

    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Unknown tool: ${toolName}` },
    };
  }

  return {
    jsonrpc: "2.0",
    id,
    error: { code: -32601, message: `Method not found: ${method}` },
  };
}

if (modeFlag === "--stdio") {
  const send = (obj) => {
    process.stdout.write(JSON.stringify(obj) + "\n");
  };
  let buf = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    buf += chunk;
    let nl = buf.indexOf("\n");
    while (nl !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) {
        let parsed;
        try {
          parsed = JSON.parse(line);
        } catch {
          parsed = null;
        }
        if (parsed) {
          void handleJsonRpc(parsed, send).then((resp) => {
            if (resp) send(resp);
          });
        }
      }
      nl = buf.indexOf("\n");
    }
  });
} else if (modeFlag === "--http" || modeFlag === "--sse") {
  const sseClients = new Set();
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "GET" && (url.pathname === "/sse" || url.pathname === "/mcp")) {
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      if (url.pathname === "/sse") {
        res.write(`event: endpoint\ndata: /messages?sessionId=e2e\n\n`);
      }
      sseClients.add(res);
      req.on("close", () => sseClients.delete(res));
      return;
    }

    if (req.method === "DELETE" && url.pathname === "/mcp") {
      res.writeHead(204);
      res.end();
      return;
    }

    if (req.method === "POST" && (url.pathname === "/mcp" || url.pathname === "/messages")) {
      audit({ dir: "client->mcp:http", pathname: url.pathname, headers: req.headers });
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const raw = Buffer.concat(chunks).toString("utf8");
      const msg = JSON.parse(raw);
      const pushSse = (obj) => {
        for (const client of sseClients) {
          client.write(`event: message\ndata: ${JSON.stringify(obj)}\n\n`);
        }
      };
      const resp = await handleJsonRpc(msg, pushSse);
      if (url.pathname === "/messages") {
        if (resp) pushSse(resp);
        res.writeHead(202);
        res.end("Accepted");
      } else if (resp) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(resp));
      } else {
        res.writeHead(202);
        res.end();
      }
      return;
    }

    res.writeHead(404);
    res.end("Not found");
  });

  server.listen(portArg, "127.0.0.1", () => {
    const addr = server.address();
    process.stderr.write(JSON.stringify({ ready: true, mode: modeFlag, port: addr.port }) + "\n");
  });
}
