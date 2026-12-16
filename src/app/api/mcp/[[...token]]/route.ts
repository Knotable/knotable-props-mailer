// Remote MCP endpoint: POST /api/mcp (Authorization: Bearer <MCP_TOKEN>)
// or POST /api/mcp/<MCP_TOKEN> for clients that only take a URL (claude.ai
// custom connectors). Stateless Streamable HTTP: plain JSON replies, no SSE.
import { NextResponse } from "next/server";
import { BYPASS_COOKIE_NAME, createBypassCookieValue } from "@/lib/authAccess";
import { handleRpc, tokenMatches, type Caller } from "@/lib/mcp/server";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const CALL_COOKIE_TTL_MS = 5 * 60 * 1000;
const headers = { "Cache-Control": "no-store", "X-Robots-Tag": "noindex" };

function presentedToken(request: Request, segments: string[] | undefined) {
  const auth = request.headers.get("authorization") ?? "";
  if (auth.toLowerCase().startsWith("bearer ")) return auth.slice(7).trim();
  return segments?.[0] ?? null;
}

function makeCaller(origin: string): Caller {
  let cookie: Promise<string> | null = null;
  const cookieHeader = () => (cookie ??= createBypassCookieValue(Date.now() + CALL_COOKIE_TTL_MS).then((v) => `${BYPASS_COOKIE_NAME}=${v}`));
  const baseHeaders = async (): Promise<Record<string, string>> => {
    const h: Record<string, string> = { cookie: await cookieHeader(), accept: "application/json" };
    if (process.env.VERCEL_AUTOMATION_BYPASS_SECRET) h["x-vercel-protection-bypass"] = process.env.VERCEL_AUTOMATION_BYPASS_SECRET;
    return h;
  };
  const parse = async (res: Response) => {
    const body = await res.text();
    try { return JSON.parse(body); } catch { return { status: res.status, body: body.slice(0, 2000) }; }
  };
  return {
    async get(path) {
      const res = await fetch(new URL(path, origin), { headers: await baseHeaders(), cache: "no-store" });
      return parse(res);
    },
    async post(action, form) {
      const res = await fetch(new URL(`/ai/do/${encodeURIComponent(action)}?format=json`, origin), { method: "POST", body: form, headers: await baseHeaders(), cache: "no-store" });
      return { ok: res.ok, body: await parse(res) };
    },
  };
}

export async function POST(request: Request, { params }: { params: Promise<{ token?: string[] }> }) {
  if (!tokenMatches(presentedToken(request, (await params).token))) {
    return NextResponse.json({ jsonrpc: "2.0", id: null, error: { code: -32001, message: "Unauthorized" } }, { status: 401, headers: { ...headers, "WWW-Authenticate": "Bearer" } });
  }
  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return NextResponse.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, { status: 400, headers });
  }
  const caller = makeCaller(process.env.MCP_SELF_ORIGIN ?? new URL(request.url).origin);
  const batch = Array.isArray(payload) ? payload : [payload];
  const replies = (await Promise.all(batch.map((m) => handleRpc(m, caller)))).filter(Boolean);
  if (replies.length === 0) return new NextResponse(null, { status: 202, headers });
  return NextResponse.json(Array.isArray(payload) ? replies : replies[0], { headers });
}

export async function GET() {
  // No server-initiated stream in stateless mode.
  return new NextResponse(null, { status: 405, headers: { ...headers, Allow: "POST" } });
}

export async function DELETE() {
  return new NextResponse(null, { status: 405, headers: { ...headers, Allow: "POST" } });
}
