// AI plans: a list of /ai actions an agent writes for a human to review and run
// in the web app (Plans page). Shared by the app (src/lib/plans.ts) and the
// sealing script (scripts/plan-seal.mjs). Dependency-free.
//
// Plans travel through the public GitHub repo, so they are sealed to the app:
// X25519 (ephemeral sender key) -> HKDF-SHA256 -> AES-256-GCM. Only the app,
// which keeps the private key in app_settings, can open them. Anyone with push
// access could seal a plan too, so nothing runs without a person reviewing it
// on the Plans page and confirming with their password.
import crypto from "node:crypto";

export const PLAN_VERSION = 1;
export const PLAN_KEY_SETTING = "ai_plan_key";
export const PLAN_INBOX_PREFIX = "ai_plan_inbox:";
export const PLAN_RUN_PREFIX = "ai_plan_run:";
export const PLAN_BRANCH = "ai-plans";
export const PLAN_INDEX_PATH = "plans/index.json";
export const MAX_PLAN_STEPS = 50;
export const MAX_PLAN_BYTES = 2_000_000;
const ALG = "X25519-HKDF-SHA256-A256GCM";
const INFO = Buffer.from("props-mailer-ai-plan-v1");

const b64 = (buffer) => Buffer.from(buffer).toString("base64");
const unb64 = (text) => Buffer.from(String(text ?? ""), "base64");

/** Raw 32-byte X25519 public key from a SPKI DER/PEM key object. */
function rawPublic(keyObject) {
  return keyObject.export({ format: "jwk" }).x;
}

function publicFromRaw(rawB64Url) {
  return crypto.createPublicKey({ key: { kty: "OKP", crv: "X25519", x: rawB64Url }, format: "jwk" });
}

/** Short fingerprint so a plan names the key it was sealed to. */
export function keyId(publicKeyText) {
  return crypto.createHash("sha256").update(String(publicKeyText).trim()).digest("hex").slice(0, 16);
}

/** New app key pair. `publicKey` is a short single-line string safe to share. */
export function generatePlanKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("x25519");
  const publicText = `x25519:${rawPublic(publicKey)}`;
  return {
    publicKey: publicText,
    privateKeyPem: privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
    kid: keyId(publicText),
  };
}

function parsePublicKey(publicKeyText) {
  const text = String(publicKeyText ?? "").trim();
  if (!text.startsWith("x25519:")) throw new Error("Plan key must look like x25519:<key>");
  return publicFromRaw(text.slice("x25519:".length));
}

function deriveKey(sharedSecret, ephemeralRaw, recipientRaw) {
  const salt = Buffer.concat([Buffer.from(ephemeralRaw, "base64url"), Buffer.from(recipientRaw, "base64url")]);
  return Buffer.from(crypto.hkdfSync("sha256", sharedSecret, salt, INFO, 32));
}

/** Seal plan text to the app's public key. Returns the JSON envelope text. */
export function sealPlan(planText, publicKeyText) {
  const recipient = parsePublicKey(publicKeyText);
  const ephemeral = crypto.generateKeyPairSync("x25519");
  const shared = crypto.diffieHellman({ privateKey: ephemeral.privateKey, publicKey: recipient });
  const epk = rawPublic(ephemeral.publicKey);
  const key = deriveKey(shared, epk, rawPublic(recipient));
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([cipher.update(Buffer.from(planText, "utf8")), cipher.final()]);
  return JSON.stringify({
    sealed: 1,
    alg: ALG,
    kid: keyId(publicKeyText),
    epk,
    iv: b64(iv),
    tag: b64(cipher.getAuthTag()),
    ct: b64(ct),
  }, null, 2) + "\n";
}

export function isSealedEnvelope(value) {
  return Boolean(value && typeof value === "object" && value.sealed === 1 && value.alg === ALG && value.ct);
}

/** Open an envelope with the app's private key (PKCS#8 PEM). Throws if tampered. */
export function openPlan(envelope, privateKeyPem) {
  if (!isSealedEnvelope(envelope)) throw new Error("Not a sealed plan");
  const privateKey = crypto.createPrivateKey(privateKeyPem);
  const recipientRaw = rawPublic(crypto.createPublicKey(privateKey));
  const shared = crypto.diffieHellman({ privateKey, publicKey: publicFromRaw(envelope.epk) });
  const key = deriveKey(shared, envelope.epk, recipientRaw);
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, unb64(envelope.iv));
  decipher.setAuthTag(unb64(envelope.tag));
  try {
    return Buffer.concat([decipher.update(unb64(envelope.ct)), decipher.final()]).toString("utf8");
  } catch {
    throw new Error("Plan could not be opened: sealed to a different key, or altered");
  }
}

/** Identity of a plan: SHA-256 of the exact text that was reviewed. */
export function planDigest(planText) {
  return crypto.createHash("sha256").update(planText, "utf8").digest("hex");
}

/**
 * @typedef {{ action: string, fields: Record<string, string | number | boolean | string[]>, note: string }} PlanStep
 * @typedef {{ version: number, title: string, summary: string, author: string, createdAt: string | null, steps: PlanStep[] }} Plan
 */

/**
 * Parse and structurally validate plan text. Action names and fields are
 * checked against the app's action catalog separately (validateAgainstCatalog).
 * @param {string} planText
 * @returns {Plan}
 */
export function parsePlan(planText) {
  if (typeof planText !== "string" || !planText.trim()) throw new Error("Plan is empty");
  if (Buffer.byteLength(planText, "utf8") > MAX_PLAN_BYTES) throw new Error("Plan is too large");
  let plan;
  try {
    plan = JSON.parse(planText);
  } catch (error) {
    throw new Error(`Plan is not valid JSON: ${error.message}`);
  }
  if (!plan || typeof plan !== "object" || Array.isArray(plan)) throw new Error("Plan must be a JSON object");
  if (plan.version !== PLAN_VERSION) throw new Error(`Plan version must be ${PLAN_VERSION}`);
  if (typeof plan.title !== "string" || !plan.title.trim()) throw new Error("Plan needs a title");
  if (!Array.isArray(plan.steps) || plan.steps.length === 0) throw new Error("Plan needs at least one step");
  if (plan.steps.length > MAX_PLAN_STEPS) throw new Error(`Plan has more than ${MAX_PLAN_STEPS} steps`);
  plan.steps.forEach((step, index) => {
    const where = `Step ${index + 1}`;
    if (!step || typeof step !== "object" || Array.isArray(step)) throw new Error(`${where} must be an object`);
    if (typeof step.action !== "string" || !/^[a-z_]+$/.test(step.action)) throw new Error(`${where} needs an action name`);
    const fields = step.fields ?? {};
    if (typeof fields !== "object" || Array.isArray(fields)) throw new Error(`${where}: fields must be an object`);
    for (const [name, value] of Object.entries(fields)) {
      const ok = typeof value === "string" || typeof value === "number" || typeof value === "boolean"
        || (Array.isArray(value) && value.every((item) => typeof item === "string"));
      if (!ok) throw new Error(`${where}: field "${name}" must be text, a number, true/false, or a list of text`);
    }
    for (const match of JSON.stringify(fields).matchAll(/\{\{\s*step(\d+)\./g)) {
      const ref = Number(match[1]);
      if (!(ref >= 1 && ref <= index)) throw new Error(`${where} refers to step ${ref}, which does not run before it`);
    }
  });
  return {
    version: PLAN_VERSION,
    title: plan.title.trim(),
    summary: typeof plan.summary === "string" ? plan.summary : "",
    author: typeof plan.author === "string" ? plan.author : "",
    createdAt: typeof plan.createdAt === "string" ? plan.createdAt : null,
    steps: plan.steps.map((step) => ({
      action: step.action,
      fields: step.fields ?? {},
      note: typeof step.note === "string" ? step.note : "",
    })),
  };
}

const REF = /\{\{\s*step(\d+)\.([A-Za-z0-9_.]+)\s*\}\}/g;

function lookup(result, path) {
  let value = result?.data ?? {};
  for (const part of path.split(".")) {
    if (value === null || typeof value !== "object" || !(part in value)) return undefined;
    value = value[part];
  }
  return value;
}

/**
 * Replace {{stepN.path}} with values from earlier steps' result.data (e.g.
 * {{step1.id}} for the draft step 1 created). Throws on a missing value so a
 * step never runs with a half-filled field.
 * @param {Record<string, string | number | boolean | string[]>} fields
 * @param {Array<{ data?: Record<string, unknown> } | undefined>} results
 * @returns {Record<string, string | string[]>}
 */
export function resolveFields(fields, results) {
  const resolveText = (text) => text.replace(REF, (_, n, path) => {
    const value = lookup(results[Number(n) - 1], path);
    if (value === undefined || value === null || typeof value === "object") {
      throw new Error(`{{step${n}.${path}}} has no value (step ${n} did not return "${path}")`);
    }
    return String(value);
  });
  /** @type {Record<string, string | string[]>} */
  const out = {};
  for (const [name, value] of Object.entries(fields)) {
    if (Array.isArray(value)) out[name] = value.map(resolveText);
    else if (typeof value === "boolean") out[name] = value ? "yes" : "";
    else out[name] = resolveText(String(value));
  }
  return out;
}

/** Copy-ready text of a run for pasting back to the agent. */
export function formatRunReport(plan, digest, run) {
  const lines = [`Plan: ${plan.title}`, `Digest: ${digest}`, `State: ${run.state}`, `Run by: ${run.by ?? "?"} at ${run.startedAt ?? "?"}`];
  (run.steps ?? []).forEach((step, index) => {
    lines.push(`#${index + 1} ${step.action}: ${step.ok ? "OK" : "FAILED"} — ${step.message}`);
    if (step.data && Object.keys(step.data).length) lines.push(`   data: ${JSON.stringify(step.data)}`);
  });
  return lines.join("\n");
}
