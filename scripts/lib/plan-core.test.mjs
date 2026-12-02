import { describe, expect, it } from "vitest";
import {
  formatRunReport,
  generatePlanKeyPair,
  keyId,
  openPlan,
  parsePlan,
  planDigest,
  resolveFields,
  sealPlan,
} from "./plan-core.mjs";

const PLAN = JSON.stringify({
  version: 1,
  title: "Invite Veeral and Fernando",
  steps: [
    { action: "save_draft", fields: { from: "A <a@x.co>", subject: "Hi", html: "<p>Hi</p>" } },
    { action: "test_send", fields: { id: "{{step1.id}}", recipients: "a@x.co" } },
  ],
});

describe("sealing", () => {
  it("round-trips only with the app's private key", () => {
    const key = generatePlanKeyPair();
    const envelope = JSON.parse(sealPlan(PLAN, key.publicKey));
    expect(envelope.kid).toBe(keyId(key.publicKey));
    expect(envelope.ct).not.toContain("Veeral");
    expect(openPlan(envelope, key.privateKeyPem)).toBe(PLAN);
    expect(() => openPlan(envelope, generatePlanKeyPair().privateKeyPem)).toThrow(/different key, or altered/);
  });

  it("rejects a tampered envelope", () => {
    const key = generatePlanKeyPair();
    const envelope = JSON.parse(sealPlan(PLAN, key.publicKey));
    const bytes = Buffer.from(envelope.ct, "base64");
    bytes[0] ^= 1;
    expect(() => openPlan({ ...envelope, ct: bytes.toString("base64") }, key.privateKeyPem)).toThrow(/altered/);
  });

  it("identifies a plan by its exact text", () => {
    expect(planDigest(PLAN)).toMatch(/^[0-9a-f]{64}$/);
    expect(planDigest(`${PLAN} `)).not.toBe(planDigest(PLAN));
  });
});

describe("parsing", () => {
  it("accepts a well-formed plan", () => {
    const plan = parsePlan(PLAN);
    expect(plan.steps).toHaveLength(2);
    expect(plan.steps[1].fields.id).toBe("{{step1.id}}");
  });

  it("rejects references to the same or a later step", () => {
    const bad = JSON.stringify({ version: 1, title: "x", steps: [{ action: "pause", fields: { id: "{{step1.id}}" } }] });
    expect(() => parsePlan(bad)).toThrow(/refers to step 1/);
  });

  it("rejects malformed plans", () => {
    expect(() => parsePlan("not json")).toThrow(/not valid JSON/);
    expect(() => parsePlan(JSON.stringify({ version: 2, title: "x", steps: [{ action: "a" }] }))).toThrow(/version/);
    expect(() => parsePlan(JSON.stringify({ version: 1, title: "x", steps: [] }))).toThrow(/at least one step/);
    expect(() => parsePlan(JSON.stringify({ version: 1, title: "x", steps: [{ action: "a", fields: { n: { x: 1 } } }] }))).toThrow(/must be text/);
  });
});

describe("references", () => {
  it("fills earlier results and turns true into the checkbox value", () => {
    const fields = resolveFields({ id: "{{step1.id}}", list_id: ["L1", "L2"], confirm_recent_contact: true }, [{ ok: true, data: { id: "E1" } }]);
    expect(fields).toEqual({ id: "E1", list_id: ["L1", "L2"], confirm_recent_contact: "yes" });
  });

  it("refuses to run a step with a missing value", () => {
    expect(() => resolveFields({ id: "{{step1.id}}" }, [{ ok: true, data: {} }])).toThrow(/has no value/);
  });
});

describe("report", () => {
  it("lists each step outcome for pasting back", () => {
    const text = formatRunReport(parsePlan(PLAN), "d".repeat(64), {
      state: "failed",
      by: "a@sarva.co",
      startedAt: "2026-12-02T16:00:00Z",
      steps: [{ action: "save_draft", ok: true, message: "Draft created.", data: { id: "E1" } }, { action: "test_send", ok: false, message: "SES said no" }],
    });
    expect(text).toContain("#1 save_draft: OK — Draft created.");
    expect(text).toContain('data: {"id":"E1"}');
    expect(text).toContain("#2 test_send: FAILED — SES said no");
  });
});
