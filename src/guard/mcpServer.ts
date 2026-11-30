#!/usr/bin/env node
/**
 * Stdio JSON-RPC 2.0 MCP server for local-chief-guard.
 * Exposes deterministic policy checks without opening any TCP/HTTP ports.
 */
import readline from "node:readline";
import { getOverlayPaths } from "../config/paths.js";
import { OutboundIntentSchema } from "../config/schemas.js";
import { readApprovals, readContacts, readStatus } from "../config/store.js";
import { evaluatePostLlmAndRoute, evaluatePreLlm } from "./policyEngine.js";
import { validatePostLlm } from "./postValidator.js";

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

const TOOLS = [
  {
    name: "guard_evaluate_inbound",
    description:
      "Run deterministic pre-LLM and optional post-LLM MCP Guard checks against contacts.yaml and status.json.",
    inputSchema: {
      type: "object",
      properties: {
        contact_slug: { type: "string" },
        handle: { type: "string" },
        incoming_text: { type: "string" },
        is_group: { type: "boolean" },
        timestamp: { type: "string" },
        recent_user_reply_at: { type: ["string", "null"] },
        recent_proxy_reply_at: { type: ["string", "null"] },
        consecutive_inbound_timestamps: { type: "array", items: { type: "string" } },
        raw_llm_output: { type: "string" },
        dry_run: { type: "boolean" },
      },
      required: ["contact_slug", "handle", "incoming_text", "timestamp"],
    },
  },
  {
    name: "guard_validate_draft",
    description: "Strip <think>...</think> and validate a raw LLM reply against length and AI-filler rules.",
    inputSchema: {
      type: "object",
      properties: {
        raw_output: { type: "string" },
      },
      required: ["raw_output"],
    },
  },
  {
    name: "guard_get_status",
    description: "Read current away status.json from ~/.local-chief.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "guard_list_pending_approvals",
    description: "List pending Tier 2 approval cards awaiting [y / edit / skip].",
    inputSchema: { type: "object", properties: {} },
  },
];

function writeResponse(id: string | number | null | undefined, result: unknown): void {
  if (id === undefined) return;
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
}

function writeError(id: string | number | null | undefined, code: number, message: string): void {
  if (id === undefined) return;
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }) + "\n");
}

function handleToolCall(name: string, args: Record<string, unknown>): unknown {
  const paths = getOverlayPaths();

  if (name === "guard_get_status") {
    const status = readStatus(paths);
    return { content: [{ type: "text", text: JSON.stringify(status, null, 2) }] };
  }

  if (name === "guard_list_pending_approvals") {
    const pending = readApprovals(paths).items.filter((i) => i.status === "pending");
    return { content: [{ type: "text", text: JSON.stringify(pending, null, 2) }] };
  }

  if (name === "guard_validate_draft") {
    const res = validatePostLlm(String(args.raw_output ?? ""));
    return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
  }

  if (name === "guard_evaluate_inbound") {
    const intent = OutboundIntentSchema.parse({
      contact_slug: args.contact_slug,
      handle: args.handle,
      incoming_text: args.incoming_text,
      is_group: Boolean(args.is_group ?? false),
      timestamp: args.timestamp,
      recent_user_reply_at: args.recent_user_reply_at ?? null,
      recent_proxy_reply_at: args.recent_proxy_reply_at ?? null,
      consecutive_inbound_timestamps: args.consecutive_inbound_timestamps,
    });
    const status = readStatus(paths);
    const contacts = readContacts(paths);
    const dryRun = Boolean(args.dry_run ?? true);
    const pre = evaluatePreLlm(intent, status, contacts, { dryRun });

    if (typeof args.raw_llm_output === "string") {
      const post = evaluatePostLlmAndRoute(intent, pre, args.raw_llm_output, {
        paths,
        writeAudit: !dryRun,
      });
      return { content: [{ type: "text", text: JSON.stringify({ pre, post }, null, 2) }] };
    }
    return { content: [{ type: "text", text: JSON.stringify({ pre }, null, 2) }] };
  }

  throw new Error(`Unknown tool: ${name}`);
}

export function startMcpServer(): void {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let req: JsonRpcRequest;
    try {
      req = JSON.parse(trimmed) as JsonRpcRequest;
    } catch {
      writeError(null, -32700, "Parse error");
      return;
    }

    try {
      switch (req.method) {
        case "initialize":
          writeResponse(req.id, {
            protocolVersion: "2024-11-05",
            capabilities: { tools: {} },
            serverInfo: { name: "local-chief-guard", version: "0.1.0" },
          });
          break;
        case "notifications/initialized":
          break;
        case "tools/list":
          writeResponse(req.id, { tools: TOOLS });
          break;
        case "tools/call": {
          const toolName = String(req.params?.name ?? "");
          const toolArgs = (req.params?.arguments ?? {}) as Record<string, unknown>;
          writeResponse(req.id, handleToolCall(toolName, toolArgs));
          break;
        }
        default:
          writeError(req.id, -32601, `Method not found: ${req.method}`);
      }
    } catch (err) {
      writeError(req.id, -32000, err instanceof Error ? err.message : String(err));
    }
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  startMcpServer();
}
