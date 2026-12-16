import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/ai/actions", () => ({
  PUBLIC_ACTIONS: new Set(["login_password", "logout"]),
  ACTION_SPECS: [
    { action: "login_password", label: "Sign in", description: "", fields: [] },
    { action: "save_draft", label: "Save draft", description: "Create a draft.", fields: [{ name: "id", label: "Id", type: "text" }, { name: "subject", label: "Subject", type: "text", required: true }] },
    { action: "queue", label: "Queue", description: "Queue.", fields: [{ name: "id", label: "Id", type: "hidden" }, { name: "list_id", label: "Lists", type: "select", multiple: true, options: [{ value: "a", label: "A" }] }, { name: "confirm_recent_contact", label: "OK", type: "checkbox" }] },
    { action: "delete", label: "Delete", description: "Delete.", danger: true, fields: [{ name: "id", label: "Id", type: "hidden" }] },
  ],
}));

const { handleRpc, listTools, argsToForm, tokenMatches } = await import("./server");

const caller = {
  get: vi.fn(async (path: string) => ({ page: path })),
  post: vi.fn(async (action: string, form: FormData) => ({ ok: true, body: { action, list: form.getAll("list_id"), confirm: form.get("confirm_recent_contact") } })),
};

afterEach(() => vi.unstubAllEnvs());

describe("props mailer MCP", () => {
  it("never exposes sign-in actions and marks delete destructive", () => {
    const names = listTools().map((t) => t.name);
    expect(names).not.toContain("login_password");
    expect(names).toContain("get_campaign");
    expect(listTools().find((t) => t.name === "delete")?.annotations.destructiveHint).toBe(true);
    expect(listTools().find((t) => t.name === "queue")?.inputSchema.required).toContain("id");
  });

  it("initializes and lists tools", async () => {
    const init = await handleRpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } }, caller);
    expect((init?.result as { protocolVersion: string }).protocolVersion).toBe("2025-03-26");
    expect(await handleRpc({ jsonrpc: "2.0", method: "notifications/initialized" }, caller)).toBeNull();
  });

  it("maps arrays and booleans into the form", async () => {
    const res = await handleRpc({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "queue", arguments: { id: "x", list_id: ["a", "b"], confirm_recent_contact: true } } }, caller);
    expect((res?.result as { structuredContent: unknown }).structuredContent).toEqual({ action: "queue", list: ["a", "b"], confirm: "yes" });
    expect(argsToForm({ flag: false }).get("flag")).toBeNull();
  });

  it("routes reads to /ai json pages", async () => {
    await handleRpc({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "list_campaigns", arguments: { status: "draft" } } }, caller);
    expect(caller.get).toHaveBeenLastCalledWith("/ai/campaigns?format=json&status=draft");
    const missing = await handleRpc({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "get_campaign", arguments: {} } }, caller);
    expect((missing?.result as { isError: boolean }).isError).toBe(true);
  });

  it("requires a long MCP_TOKEN", () => {
    vi.stubEnv("MCP_TOKEN", "short");
    expect(tokenMatches("short")).toBe(false);
    vi.stubEnv("MCP_TOKEN", "x".repeat(32));
    expect(tokenMatches("x".repeat(32))).toBe(true);
    expect(tokenMatches("y".repeat(32))).toBe(false);
  });
});
