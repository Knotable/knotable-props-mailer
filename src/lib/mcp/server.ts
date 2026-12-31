// Props Mailer MCP server (Streamable HTTP, stateless JSON-RPC).
//
// Every tool is a thin wrapper over the /ai agent interface: reads call
// GET /ai/...?format=json, writes call POST /ai/do/<action>?format=json. The
// route authenticates the MCP client with MCP_TOKEN, then makes those calls
// with a short-lived bypass cookie, so every send guard (exact-count approval,
// content digest, subject/merge checks, block list) is the same as the web UI.
import { timingSafeEqual, createHash } from "node:crypto";
import { ACTION_SPECS, PUBLIC_ACTIONS } from "@/lib/ai/actions";
import type { ActionSpec, Field } from "@/lib/ai/html";

export const MCP_PROTOCOL_VERSION = "2025-06-18";
const SUPPORTED_VERSIONS = new Set(["2025-06-18", "2025-03-26", "2024-11-05"]);

type JsonSchema = Record<string, unknown>;
export type Tool = {
  name: string;
  title: string;
  description: string;
  inputSchema: JsonSchema;
  annotations: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean };
};

export type Caller = {
  get: (path: string) => Promise<unknown>;
  post: (action: string, form: FormData) => Promise<{ ok: boolean; body: unknown }>;
};

// ---------- auth ----------

export function tokenMatches(candidate: string | null | undefined): boolean {
  const expected = process.env.MCP_TOKEN;
  if (!expected || expected.length < 24 || !candidate) return false;
  const a = createHash("sha256").update(candidate).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

// ---------- read tools ----------

const UUID = { type: "string", format: "uuid" };
type ReadTool = Tool & { path: (args: Record<string, unknown>) => string };

const qs = (args: Record<string, unknown>, keys: string[]) => {
  const params = new URLSearchParams();
  for (const key of keys) if (args[key] !== undefined && args[key] !== "") params.set(key, String(args[key]));
  const text = params.toString();
  return text ? `&${text}` : "";
};

const read = (name: string, title: string, description: string, properties: Record<string, JsonSchema>, required: string[], path: ReadTool["path"]): ReadTool => ({
  name,
  title,
  description,
  inputSchema: { type: "object", properties, required, additionalProperties: false },
  annotations: { readOnlyHint: true, openWorldHint: false },
  path,
});

export const READ_TOOLS: ReadTool[] = [
  read("get_status", "Mailer status", "Health, sending quota, queue depth and worker state.", {}, [], () => "/ai/status"),
  read(
    "list_campaigns",
    "List campaigns",
    "Campaigns (emails), newest first. Filter by status (draft, queued, sending, paused, sent, …) or a text query.",
    { status: { type: "string" }, q: { type: "string" }, limit: { type: "integer", minimum: 1, maximum: 200 } },
    [],
    (a) => `/ai/campaigns?format=json${qs(a, ["status", "q", "limit"])}`,
  ),
  read("get_campaign", "Get campaign", "One campaign: content, recipients, queue counts, and the actions valid right now with their fields.", { id: UUID }, ["id"], (a) => `/ai/campaigns/${a.id}`),
  read("get_campaign_log", "Campaign log", "Send/audit log for a campaign.", { id: UUID }, ["id"], (a) => `/ai/campaigns/${a.id}/log`),
  read(
    "get_campaign_outcomes",
    "Campaign outcomes",
    "Per-recipient outcomes (sent, bounced, complained, failed, unsent).",
    { id: UUID, status: { type: "string" }, q: { type: "string" }, page: { type: "integer", minimum: 1 } },
    ["id"],
    (a) => `/ai/campaigns/${a.id}/outcomes?format=json${qs(a, ["status", "q", "page"])}`,
  ),
  read("get_campaign_analytics", "Campaign analytics", "Delivery, open and click analytics for a sent campaign.", { id: UUID }, ["id"], (a) => `/ai/campaigns/${a.id}/analytics`),
  read("list_lists", "List audiences", "All mailing lists with member counts.", {}, [], () => "/ai/lists"),
  read(
    "get_list",
    "Get audience",
    "One list and its members. Filter members by status or text; paginate with page.",
    { id: UUID, q: { type: "string" }, status: { type: "string" }, page: { type: "integer", minimum: 1 } },
    ["id"],
    (a) => `/ai/lists/${a.id}?format=json${qs(a, ["q", "status", "page"])}`,
  ),
  read(
    "find_people",
    "Find people",
    "Look someone up in Amol's master people database (one record per person: correct name, every email and phone, closeness rank, relationships, notes, mailing status). Search by name, company, email, phone, #rank or id:123. This is the authority on who is who; record corrections with person_save.",
    { q: { type: "string" }, limit: { type: "integer", minimum: 1, maximum: 100 } },
    [],
    (a) => `/ai/people?format=json${qs(a, ["q", "limit"])}`,
  ),
];

// ---------- action tools (generated from ACTION_SPECS) ----------

const DESTRUCTIVE = new Set(["delete", "unqueue", "edit", "member_suppress", "list_suppress_targets", "mark_sent"]);
// Actions that put mail in front of real people (still behind the app's
// exact-count approval for audiences).
const SENDS = new Set(["send", "test_send", "test_to_me", "mail_merge"]);

function fieldSchema(field: Field): JsonSchema {
  const description = [field.label, field.help].filter(Boolean).join(" — ");
  if (field.type === "checkbox") return { type: "boolean", description };
  if (field.type === "number") return { type: "number", description };
  if (field.type === "select" && field.options?.length) {
    const item = { type: "string", enum: field.options.map((o) => o.value) };
    return field.multiple ? { type: "array", items: item, description: `${description}. Options: ${field.options.map((o) => `${o.value}=${o.label}`).join("; ")}` } : { ...item, description };
  }
  if (field.multiple) return { type: "array", items: { type: "string" }, description };
  if (field.name === "id" || field.name.endsWith("_id")) return { type: "string", description };
  return { type: "string", description };
}

function actionTool(spec: ActionSpec): Tool {
  const properties: Record<string, JsonSchema> = {};
  const required: string[] = [];
  for (const field of spec.fields) {
    properties[field.name] = fieldSchema(field);
    // Hidden fields are ids the UI pre-fills; an MCP client must pass them.
    if (field.required || (field.type === "hidden" && field.name === "id")) required.push(field.name);
  }
  const sends = SENDS.has(spec.action);
  return {
    name: spec.action,
    title: spec.label,
    description: `${spec.description}${sends ? " Sends real email; audience sends still need the operator's exact-count approval." : ""}`,
    inputSchema: { type: "object", properties, required, additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: Boolean(spec.danger) || DESTRUCTIVE.has(spec.action), idempotentHint: false, openWorldHint: sends },
  };
}

export const ACTION_TOOLS: Tool[] = ACTION_SPECS.filter((spec) => !PUBLIC_ACTIONS.has(spec.action)).map(actionTool);
const ACTION_NAMES = new Set(ACTION_TOOLS.map((t) => t.name));

export function listTools(): Tool[] {
  return [...READ_TOOLS.map(({ path: _path, ...tool }) => tool), ...ACTION_TOOLS];
}

export function argsToForm(args: Record<string, unknown>): FormData {
  const form = new FormData();
  for (const [key, value] of Object.entries(args ?? {})) {
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) for (const item of value) form.append(key, String(item));
    else if (typeof value === "boolean") { if (value) form.set(key, "yes"); }
    else if (typeof value === "object") form.set(key, JSON.stringify(value));
    else form.set(key, String(value));
  }
  form.set("format", "json");
  return form;
}

// ---------- JSON-RPC ----------

type RpcRequest = { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> };
type RpcResponse = { jsonrpc: "2.0"; id: string | number | null; result?: unknown; error?: { code: number; message: string } };

const ok = (id: RpcRequest["id"], result: unknown): RpcResponse => ({ jsonrpc: "2.0", id: id ?? null, result });
const fail = (id: RpcRequest["id"], code: number, message: string): RpcResponse => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });
const text = (value: unknown, isError = false) => ({
  content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }],
  ...(typeof value === "object" && value !== null && !Array.isArray(value) ? { structuredContent: value } : {}),
  isError,
});

const INSTRUCTIONS = `Props Mailer: Amol's SES-backed newsletter/campaign mailer.
Typical flow: save_draft → test_to_me → queue (to list_id) → send. Personalized one-offs: mail_merge (imports CSV, drafts, queues held, sends you a [TEST], returns an approval link; it never sends to the audience).
People: find_people and person_save are Amol's master record of who is who. When he corrects a name, a relationship or a duplicate, save it there.
Sending to an audience always needs the operator's exact-count approval; do not try to work around a refusal. Use get_campaign to see which actions are valid right now.`;

async function callTool(name: string, args: Record<string, unknown>, caller: Caller) {
  const readTool = READ_TOOLS.find((t) => t.name === name);
  if (readTool) {
    for (const key of (readTool.inputSchema.required as string[]) ?? []) if (!args?.[key]) return text(`Missing required argument "${key}".`, true);
    const path = readTool.path(args ?? {});
    return text(await caller.get(path.includes("format=json") ? path : `${path}?format=json`));
  }
  if (ACTION_NAMES.has(name)) {
    const res = await caller.post(name, argsToForm(args ?? {}));
    return text(res.body, !res.ok);
  }
  return null;
}

export async function handleRpc(message: RpcRequest, caller: Caller): Promise<RpcResponse | null> {
  const { id, method, params } = message;
  const isNotification = id === undefined;
  try {
    switch (method) {
      case "initialize": {
        const requested = String(params?.protocolVersion ?? "");
        return ok(id, {
          protocolVersion: SUPPORTED_VERSIONS.has(requested) ? requested : MCP_PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "props-mailer", title: "Props Mailer", version: "1.0.0" },
          instructions: INSTRUCTIONS,
        });
      }
      case "ping":
        return ok(id, {});
      case "tools/list":
        return ok(id, { tools: listTools() });
      case "tools/call": {
        const name = String(params?.name ?? "");
        const result = await callTool(name, (params?.arguments as Record<string, unknown>) ?? {}, caller);
        return result ? ok(id, result) : fail(id, -32602, `Unknown tool "${name}".`);
      }
      default:
        if (isNotification || method?.startsWith("notifications/")) return null;
        return fail(id, -32601, `Method not found: ${method}`);
    }
  } catch (error) {
    if (isNotification) return null;
    const msg = error instanceof Error ? error.message : String(error);
    return method === "tools/call" ? ok(id, text(msg, true)) : fail(id, -32603, msg);
  }
}
