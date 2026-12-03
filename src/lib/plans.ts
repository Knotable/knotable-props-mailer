// AI plans in the web app: fetch sealed plans from the repo's `ai-plans`
// branch (or accept a pasted plan), show them step by step on the Plans page,
// and run them once, as the signed-in admin, after password confirmation.
// Steps call the same handlers as /ai (src/lib/ai/actions.ts), so every send
// guard applies unchanged. Format and crypto: scripts/lib/plan-core.mjs.
import { createClient } from "@supabase/supabase-js";
import { ACTION_HANDLERS, ACTION_SPECS, PUBLIC_ACTIONS, type ActionResult } from "@/lib/ai/actions";
import type { ActionSpec } from "@/lib/ai/html";
import { verifyBypassPassword, type ServerAuthContext } from "@/lib/authAccess";
import { checkRateLimitSync } from "@/lib/rateLimit";
import { getSupabaseAdmin } from "@/lib/supabaseAdmin";
import { inviteUsers, setUserAccess } from "@/lib/userAdmin";
import type { Json } from "@/supabase/types";
import {
  PLAN_BRANCH,
  PLAN_INBOX_PREFIX,
  PLAN_INDEX_PATH,
  PLAN_KEY_SETTING,
  PLAN_RUN_PREFIX,
  generatePlanKeyPair,
  isSealedEnvelope,
  openPlan,
  parsePlan,
  planDigest,
  resolveFields,
} from "../../scripts/lib/plan-core.mjs";

type Admin = NonNullable<ServerAuthContext>;
export type Plan = ReturnType<typeof parsePlan>;
export type PlanStepResult = { action: string; ok: boolean; message: string; data?: Record<string, unknown>; at: string };
export type PlanRun = {
  state: "running" | "complete" | "failed";
  by: string;
  startedAt: string;
  finishedAt?: string;
  steps: PlanStepResult[];
};
export type InboxEntry = { digest: string; planText: string; source: string; importedAt: string };

// ── Admin actions available only inside plans (a person approves each run) ──

type PlanHandler = (input: FormData, auth: Admin) => Promise<ActionResult>;

const PLAN_ONLY_SPECS: ActionSpec[] = [
  {
    action: "invite_users",
    label: "Invite users",
    description: "Create accounts if missing and email each person a sign-in link and code.",
    fields: [
      { name: "emails", label: "Email addresses (comma/newline separated)", type: "textarea", required: true },
      { name: "can_send", label: "Allow sending", type: "checkbox" },
    ],
  },
  {
    action: "set_user_access",
    label: "Set user access",
    description: "Change an existing user's role and/or send access.",
    fields: [
      { name: "email", label: "Email", type: "email", required: true },
      { name: "role", label: "Role (admin or user; blank = unchanged)", type: "text" },
      { name: "can_send", label: "Send access (yes or no; blank = unchanged)", type: "text" },
    ],
  },
];

const PLAN_ONLY_HANDLERS: Record<string, PlanHandler> = {
  async invite_users(input, auth) {
    const { invited, failed, error } = await inviteUsers(auth, String(input.get("emails") ?? ""), input.get("can_send") === "yes");
    const problems = [error, ...failed].filter(Boolean);
    if (!invited.length) return { ok: false, message: problems.join("; ") || "Nobody was invited." };
    return {
      ok: problems.length === 0,
      message: `Invited ${invited.join(", ")}.${problems.length ? ` Problems: ${problems.join("; ")}` : ""}`,
      data: { invited, failed },
    };
  },
  async set_user_access(input, auth) {
    const roleText = String(input.get("role") ?? "").trim().toLowerCase();
    const sendText = String(input.get("can_send") ?? "").trim().toLowerCase();
    if (roleText && roleText !== "admin" && roleText !== "user") return { ok: false, message: 'role must be "admin", "user", or blank' };
    if (sendText && !["yes", "no", "true", "false"].includes(sendText)) return { ok: false, message: 'can_send must be "yes", "no", or blank' };
    const result = await setUserAccess(auth, String(input.get("email") ?? ""), {
      role: roleText ? (roleText as "admin" | "user") : undefined,
      canSend: sendText ? sendText === "yes" || sendText === "true" : undefined,
    });
    return { ok: true, message: `${result.email}: ${result.role}, sending ${result.canSend ? "on" : "off"}.`, data: result };
  },
};

/** Actions a plan may use: the /ai catalog (minus sign-in/out) plus user admin. */
export function planCatalog(): Map<string, ActionSpec> {
  const catalog = new Map<string, ActionSpec>();
  for (const spec of ACTION_SPECS) if (!PUBLIC_ACTIONS.has(spec.action)) catalog.set(spec.action, spec);
  for (const spec of PLAN_ONLY_SPECS) catalog.set(spec.action, spec);
  return catalog;
}

// Steps that email people, change who can do what, or destroy data. Their
// presence is listed on the review page; every run needs a password anyway.
const CONSEQUENTIAL = new Set(["send", "mail_merge", "test_send", "test_to_me", "invite_users", "set_user_access", "delete", "unqueue", "retry_failed", "member_suppress", "list_suppress_targets"]);
export const isConsequential = (action: string) => CONSEQUENTIAL.has(action);

/** Check every step's action and fields against the catalog. Returns problems. */
export function validateAgainstCatalog(plan: Plan) {
  const catalog = planCatalog();
  const problems: string[] = [];
  plan.steps.forEach((step, index) => {
    const spec = catalog.get(step.action);
    if (!spec) {
      problems.push(`Step ${index + 1}: unknown or disallowed action "${step.action}"`);
      return;
    }
    const known = new Set(spec.fields.map((field) => field.name));
    for (const name of Object.keys(step.fields)) {
      if (!known.has(name)) problems.push(`Step ${index + 1} (${step.action}): unknown field "${name}"`);
    }
    for (const field of spec.fields) {
      const value = step.fields[field.name];
      const empty = value === undefined || value === "" || (Array.isArray(value) && value.length === 0);
      if (field.required && empty) problems.push(`Step ${index + 1} (${step.action}): "${field.name}" is required`);
    }
  });
  return problems;
}

// ── Key ─────────────────────────────────────────────────────────────────────

type StoredKey = { publicKey: string; privateKeyPem: string; kid: string; createdAt: string };

async function readSetting<T>(key: string): Promise<T | null> {
  const { data, error } = await getSupabaseAdmin().from("app_settings").select("value").eq("key", key).maybeSingle();
  if (error) throw new Error(error.message);
  return ((data as { value?: unknown } | null)?.value ?? null) as T | null;
}

async function writeSetting(key: string, value: unknown, description: string) {
  const { error } = await getSupabaseAdmin()
    .from("app_settings")
    .upsert({ key, value: value as Json, description, updated_at: new Date().toISOString() } as never, { onConflict: "key" });
  if (error) throw new Error(error.message);
}

export async function getPlanPublicKey() {
  const stored = await readSetting<StoredKey>(PLAN_KEY_SETTING);
  return stored ? { publicKey: stored.publicKey, kid: stored.kid, createdAt: stored.createdAt } : null;
}

/** Create the app's plan key once. The private half never leaves app_settings. */
export async function ensurePlanKey() {
  const existing = await getPlanPublicKey();
  if (existing) return existing;
  const pair = generatePlanKeyPair();
  const stored: StoredKey = { ...pair, createdAt: new Date().toISOString() };
  const { error } = await getSupabaseAdmin()
    .from("app_settings")
    .insert({ key: PLAN_KEY_SETTING, value: stored as unknown as Json, description: "AI plan sealing key (private; service role only)", updated_at: stored.createdAt } as never);
  // Lost a race with another tab: keep the key that won.
  if (error && error.code !== "23505") throw new Error(error.message);
  return (await getPlanPublicKey())!;
}

// ── Import: GitHub branch or pasted text ────────────────────────────────────

const planRepo = () => process.env.AI_PLAN_GITHUB_REPO || "Knotable/knotable-props-mailer";
const planBranch = () => process.env.AI_PLAN_GITHUB_BRANCH || PLAN_BRANCH;

async function fetchText(url: string, headers: Record<string, string> = {}) {
  const response = await fetch(url, { cache: "no-store", headers, signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw Object.assign(new Error(`${response.status} ${response.statusText} for ${url}`), { status: response.status });
  return response.text();
}

/** Sealed plan files on the plans branch, read at its current commit. */
async function fetchGithubPlanFiles() {
  const repo = planRepo();
  const branch = planBranch();
  // Pin to the branch's commit so raw.githubusercontent's cache cannot serve a
  // stale index; fall back to the branch name if the API is rate-limited.
  let ref = branch;
  try {
    const token = process.env.AI_PLAN_GITHUB_TOKEN;
    ref = (await fetchText(`https://api.github.com/repos/${repo}/commits/${encodeURIComponent(branch)}`, {
      Accept: "application/vnd.github.sha",
      "User-Agent": "props-mailer-plans",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    })).trim();
  } catch (error) {
    if ((error as { status?: number }).status === 404 || (error as { status?: number }).status === 422) return { files: [], note: `No "${branch}" branch yet.` };
  }
  const raw = (path: string) => `https://raw.githubusercontent.com/${repo}/${ref}/${path}`;
  let index: { plans?: { file?: string }[] };
  try {
    index = JSON.parse(await fetchText(raw(PLAN_INDEX_PATH)));
  } catch (error) {
    if ((error as { status?: number }).status === 404) return { files: [], note: `No ${PLAN_INDEX_PATH} on "${branch}" yet.` };
    throw error;
  }
  const names = (index.plans ?? []).map((entry) => entry.file).filter((file): file is string => typeof file === "string" && /^plans\/[\w.-]+\.json$/.test(file));
  const files = await Promise.all(names.map(async (file) => ({ file, text: await fetchText(raw(file)) })));
  return { files, note: null as string | null };
}

/**
 * Open (if sealed), validate and store a plan in the inbox. Returns its digest.
 * The inbox keeps the exact opened text; a run re-hashes it, so what runs is
 * byte-for-byte what was reviewed.
 */
export async function importPlan(text: string, source: string) {
  let planText = text.trim();
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(planText);
  } catch {
    // parsePlan reports the JSON error below.
  }
  if (isSealedEnvelope(parsed)) {
    const stored = await readSetting<StoredKey>(PLAN_KEY_SETTING);
    if (!stored) throw new Error("Create the plan key first (Plans page).");
    planText = openPlan(parsed, stored.privateKeyPem);
  }
  const plan = parsePlan(planText);
  const problems = validateAgainstCatalog(plan);
  if (problems.length) throw new Error(problems.join("\n"));
  const digest = planDigest(planText);
  const key = `${PLAN_INBOX_PREFIX}${digest}`;
  if (!(await readSetting<InboxEntry>(key))) {
    await writeSetting(key, { digest, planText, source, importedAt: new Date().toISOString() } satisfies InboxEntry, `AI plan: ${plan.title}`.slice(0, 200));
  }
  return { digest, plan };
}

/** Pull every plan on the branch into the inbox. Errors are per file. */
export async function syncGithubPlans() {
  const { files, note } = await fetchGithubPlanFiles();
  const imported: string[] = [];
  const errors: string[] = [];
  for (const { file, text } of files) {
    try {
      imported.push((await importPlan(text, `github:${file}`)).digest);
    } catch (error) {
      errors.push(`${file}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { imported, errors, note };
}

export async function listPlans() {
  const select = (prefix: string) => getSupabaseAdmin().from("app_settings").select("key, value").like("key", `${prefix}%`);
  const [inbox, runRows] = await Promise.all([select(PLAN_INBOX_PREFIX), select(PLAN_RUN_PREFIX)]);
  if (inbox.error) throw new Error(inbox.error.message);
  if (runRows.error) throw new Error(runRows.error.message);
  const runs = new Map<string, PlanRun>();
  for (const row of (runRows.data ?? []) as { key: string; value: unknown }[]) {
    runs.set(row.key.slice(PLAN_RUN_PREFIX.length), row.value as PlanRun);
  }
  const entries = ((inbox.data ?? []) as { key: string; value: unknown }[]).map((row) => row.value as InboxEntry);
  return entries
    .map((entry) => ({ entry, plan: parsePlan(entry.planText) as Plan, run: runs.get(entry.digest) ?? null }))
    .sort((left, right) => right.entry.importedAt.localeCompare(left.entry.importedAt));
}

export async function getPlan(digest: string) {
  if (!/^[0-9a-f]{64}$/.test(digest)) return null;
  const entry = await readSetting<InboxEntry>(`${PLAN_INBOX_PREFIX}${digest}`);
  if (!entry) return null;
  return { entry, plan: parsePlan(entry.planText) as Plan, run: await readSetting<PlanRun>(`${PLAN_RUN_PREFIX}${digest}`) };
}

// ── Review ──────────────────────────────────────────────────────────────────

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function summarizeValue(name: string, value: unknown) {
  const text = Array.isArray(value) ? value.join(", ") : String(value);
  if (name === "html") return `HTML, ${text.length.toLocaleString()} characters`;
  return text.length > 160 ? `${text.slice(0, 157)}…` : text;
}

/** Plain-English rows for the review page, plus live checks against the database. */
export async function reviewPlan(plan: Plan) {
  const catalog = planCatalog();
  const supabase = getSupabaseAdmin();
  const campaignIds = new Set<string>();
  const listIds = new Set<string>();
  const emails = new Set<string>();
  for (const step of plan.steps) {
    const fields = step.fields as Record<string, unknown>;
    if (typeof fields.id === "string" && UUID.test(fields.id)) campaignIds.add(fields.id);
    for (const value of [fields.list_id].flat()) if (typeof value === "string" && UUID.test(value)) listIds.add(value);
    if (step.action === "invite_users") for (const email of String(fields.emails ?? "").split(/[\s,;]+/)) if (email) emails.add(email.toLowerCase());
    if (step.action === "set_user_access" && typeof fields.email === "string") emails.add(fields.email.toLowerCase());
  }
  const [campaigns, lists, profiles] = await Promise.all([
    campaignIds.size ? supabase.from("emails").select("id, subject, status").in("id", [...campaignIds]) : Promise.resolve({ data: [] }),
    listIds.size ? supabase.from("lists").select("id, name").in("id", [...listIds]) : Promise.resolve({ data: [] }),
    emails.size ? supabase.from("profiles").select("email, role, can_send").in("email", [...emails]) : Promise.resolve({ data: [] }),
  ]);
  const campaignById = new Map(((campaigns.data ?? []) as { id: string; subject: string; status: string }[]).map((row) => [row.id, row]));
  const listById = new Map(((lists.data ?? []) as { id: string; name: string }[]).map((row) => [row.id, row]));
  const profileByEmail = new Map(((profiles.data ?? []) as { email: string; role: string; can_send: boolean | null }[]).map((row) => [row.email.toLowerCase(), row]));

  return plan.steps.map((step, index) => {
    const spec = catalog.get(step.action);
    const fields = step.fields as Record<string, unknown>;
    const checks: { ok: boolean; text: string }[] = [];
    if (typeof fields.id === "string") {
      if (UUID.test(fields.id)) {
        const campaign = campaignById.get(fields.id);
        checks.push(campaign ? { ok: true, text: `Campaign "${campaign.subject}" (${campaign.status})` } : { ok: false, text: `Campaign ${fields.id} not found` });
      } else if (/\{\{/.test(fields.id)) {
        checks.push({ ok: true, text: `Campaign from an earlier step (${fields.id})` });
      }
    }
    for (const value of [fields.list_id].flat()) {
      if (typeof value !== "string" || !UUID.test(value)) continue;
      const list = listById.get(value);
      checks.push(list ? { ok: true, text: `List "${list.name}"` } : { ok: false, text: `List ${value} not found` });
    }
    if (step.action === "invite_users") {
      for (const email of String(fields.emails ?? "").split(/[\s,;]+/).filter(Boolean)) {
        const profile = profileByEmail.get(email.toLowerCase());
        checks.push({ ok: true, text: profile ? `${email}: existing account (${profile.role}, sending ${profile.can_send ? "on" : "off"}); gets a fresh sign-in email` : `${email}: new account` });
      }
    }
    if (step.action === "set_user_access" && typeof fields.email === "string") {
      const profile = profileByEmail.get(fields.email.toLowerCase());
      checks.push(profile ? { ok: true, text: `Now: ${profile.role}, sending ${profile.can_send ? "on" : "off"}` } : { ok: false, text: `No account for ${fields.email}` });
    }
    return {
      number: index + 1,
      action: step.action,
      label: spec?.label ?? step.action,
      description: spec?.description ?? "",
      note: step.note,
      consequential: isConsequential(step.action),
      fields: Object.entries(fields).map(([name, value]) => ({ name, value: summarizeValue(name, value) })),
      checks,
    };
  });
}

// ── Run ─────────────────────────────────────────────────────────────────────

async function verifyPassword(auth: Admin, password: string) {
  if (!password) return false;
  if (auth.isBypass) return verifyBypassPassword(password);
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const anon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || !anon) return false;
  const client = createClient(url, anon, { auth: { persistSession: false, autoRefreshToken: false } });
  const { error } = await client.auth.signInWithPassword({ email: auth.email, password });
  return !error;
}

function toFormData(fields: Record<string, string | string[]>) {
  const data = new FormData();
  for (const [name, value] of Object.entries(fields)) {
    if (Array.isArray(value)) for (const item of value) data.append(name, item);
    else data.set(name, value);
  }
  return data;
}

/**
 * Run a reviewed plan once. Claims `ai_plan_run:<digest>` before the first
 * step, so a double tap or a second tab cannot run it twice; stops at the first
 * failed step. Returns an error string when nothing ran.
 */
export async function runPlan(auth: Admin, digest: string, password: string): Promise<{ error: string } | { run: PlanRun }> {
  const limit = checkRateLimitSync(`plan-run:${auth.userId}`, 5, 15 * 60 * 1000);
  if (!limit.allowed) return { error: `Too many attempts. Try again in ${Math.ceil(limit.retryAfterMs / 1000)} seconds.` };
  const found = await getPlan(digest);
  if (!found) return { error: "Plan not found." };
  if (planDigest(found.entry.planText) !== digest) return { error: "Plan text does not match its digest; not running it." };
  if (found.run) return { error: "This plan has already been run." };
  const problems = validateAgainstCatalog(found.plan);
  if (problems.length) return { error: problems.join("\n") };
  if (!(await verifyPassword(auth, password))) return { error: auth.isBypass ? "Bypass password didn't match." : "Password didn't match." };

  const run: PlanRun = { state: "running", by: auth.email, startedAt: new Date().toISOString(), steps: [] };
  const key = `${PLAN_RUN_PREFIX}${digest}`;
  const { error: claimError } = await getSupabaseAdmin()
    .from("app_settings")
    .insert({ key, value: run as unknown as Json, description: `AI plan run: ${found.plan.title}`.slice(0, 200), updated_at: run.startedAt } as never);
  if (claimError) return { error: claimError.code === "23505" ? "This plan has already been run." : claimError.message };

  const results: ActionResult[] = [];
  for (const step of found.plan.steps) {
    let result: ActionResult;
    try {
      const fields = resolveFields(step.fields, results);
      const input = toFormData(fields);
      const planOnly = PLAN_ONLY_HANDLERS[step.action];
      result = planOnly ? await planOnly(input, auth) : await ACTION_HANDLERS[step.action](input);
    } catch (error) {
      const digestText = (error as { digest?: string })?.digest;
      result = { ok: false, message: typeof digestText === "string" && digestText.startsWith("NEXT_REDIRECT") ? "Step tried to redirect" : error instanceof Error ? error.message : String(error) };
    }
    results.push(result);
    run.steps.push({ action: step.action, ok: result.ok, message: result.message, data: result.data, at: new Date().toISOString() });
    await writeSetting(key, run, `AI plan run: ${found.plan.title}`.slice(0, 200)).catch(console.error);
    if (!result.ok) break;
  }
  run.state = run.steps.every((step) => step.ok) && run.steps.length === found.plan.steps.length ? "complete" : "failed";
  run.finishedAt = new Date().toISOString();
  await writeSetting(key, run, `AI plan run: ${found.plan.title}`.slice(0, 200));
  return { run };
}
