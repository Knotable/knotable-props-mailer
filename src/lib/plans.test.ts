import { describe, expect, it } from "vitest";
import { isConsequential, planCatalog, validateAgainstCatalog } from "./plans";
import { parsePlan } from "../../scripts/lib/plan-core.mjs";

const plan = (steps: unknown[]) => parsePlan(JSON.stringify({ version: 1, title: "t", steps }));

describe("plan catalog", () => {
  it("includes /ai actions and user admin, but never sign-in", () => {
    const catalog = planCatalog();
    for (const action of ["save_draft", "test_send", "queue", "send", "list_import", "invite_users", "set_user_access"]) {
      expect(catalog.has(action)).toBe(true);
    }
    for (const action of ["login_password", "login_bypass", "logout"]) expect(catalog.has(action)).toBe(false);
  });

  it("flags unknown actions, unknown fields and missing required fields", () => {
    expect(validateAgainstCatalog(plan([{ action: "invite_users", fields: { emails: "veeral@lifex.vc, fernando@lifex.vc", can_send: true } }]))).toEqual([]);
    expect(validateAgainstCatalog(plan([{ action: "login_bypass", fields: { password: "x" } }]))[0]).toMatch(/unknown or disallowed/);
    expect(validateAgainstCatalog(plan([{ action: "invite_users", fields: { emails: "a@b.co", admin: "yes" } }]))[0]).toMatch(/unknown field "admin"/);
    expect(validateAgainstCatalog(plan([{ action: "set_user_access", fields: { role: "admin" } }]))[0]).toMatch(/"email" is required/);
  });

  it("runs a whole mail merge as one step", () => {
    const catalog = planCatalog();
    expect(catalog.has("mail_merge")).toBe(true);
    expect(catalog.has("audience_import")).toBe(true);
    expect(isConsequential("mail_merge")).toBe(true);
    expect(isConsequential("audience_import")).toBe(false);
    expect(validateAgainstCatalog(plan([{
      action: "mail_merge",
      fields: { name: "One-time: demo", csv: "email,subject,body\nx@example.com,Hi,Hello", from: "Sender <sender@example.com>", subject: "{{subject}}", html: "<p>{{body}}</p>", send_window: "07:00-21:00 America/New_York" },
    }]))).toEqual([]);
    expect(validateAgainstCatalog(plan([{ action: "mail_merge", fields: { csv: "email\nx@example.com" } }])).join(" ")).toMatch(/"name" is required/);
  });

  it("marks steps that email people or change access", () => {
    expect(isConsequential("send")).toBe(true);
    expect(isConsequential("invite_users")).toBe(true);
    expect(isConsequential("save_draft")).toBe(false);
  });
});
