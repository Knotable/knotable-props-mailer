import { describe, expect, it } from "vitest";
import {
  assertSendReadySubject,
  classifySesResult,
  compileTemplate,
  recipientData,
  sesEntrySignal,
} from "./ses-bulk-worker-core.mjs";

describe("SES bulk worker core", () => {
  it("blocks draft-like subjects", () => {
    expect(() => assertSendReadySubject("LifeX Draft v2")).toThrow(/not send-ready/);
  });

  it("compiles fallback merge tags and a recipient-specific tracking pixel", () => {
    const template = compileTemplate({
      subject: "Hello {{firstName | friend}}",
      html: "<body><p>{{name | there}}</p></body>",
      text: "Hello {{email}}",
      appBaseUrl: "https://mailer.example/",
    });
    const data = template.replacementData(recipientData({ to: "A@Example.com", toName: "Ada Lovelace" }, "queue-123"));
    expect(template.content.Subject).toBe("Hello {{s0}}");
    expect(template.content.Html).toContain("/api/email/open/{{h1}}");
    expect(data).toMatchObject({ s0: "Ada", h0: "Ada Lovelace", h1: "queue-123", t0: "a@example.com" });
  });

  it("renders multi-line merge values like the app preview", () => {
    const template = compileTemplate({ subject: "{{subject}}", html: "<p>{{body}}</p>", text: "{{body}}" });
    const data = template.replacementData(recipientData({ to: "a@example.com", merge: { body: "Hi <Ada>,\n\n\nAmol", subject: "Dec 10\ncall" } }, "q1"));
    expect(data).toEqual({ s0: "Dec 10 call", h0: "Hi &lt;Ada&gt;,<br>\n<br>\nAmol", t0: "Hi <Ada>,\n\nAmol" });
    expect(() => template.replacementData(recipientData({ to: "b@example.com", merge: {} }, "q2"))).toThrow(/Unresolved merge tag: subject/);
  });

  it("omits the Vercel tracking pixel for the AWS-native execution plane", () => {
    const template = compileTemplate({
      subject: "Hello {{firstName | friend}}",
      html: "<p>Hello</p>",
      text: "Hello",
    });
    expect(template.content.Html).toBe("<p>Hello</p>");
    expect(template.content.Html).not.toContain("/api/email/open/");
  });

  it("maps accepted and exhausted SES results to durable outcomes", () => {
    expect(classifySesResult({ Status: "SUCCESS", MessageId: "ses-1" }, { id: "q1", attempts: 0, max_attempts: 5 })).toMatchObject({ outcome: "succeeded" });
    expect(classifySesResult({ Status: "TRANSIENT_FAILURE", Error: "blip" }, { id: "q2", attempts: 4, max_attempts: 5 })).toMatchObject({ outcome: "dead" });
    expect(classifySesResult({ Status: "MESSAGE_REJECTED" }, { id: "q3", attempts: 0, max_attempts: 5 })).toMatchObject({ outcome: "dead" });
  });

  it("never burns recipient attempts on account-level SES throttling or quota", () => {
    for (const Status of ["ACCOUNT_THROTTLED", "ACCOUNT_DAILY_QUOTA_EXCEEDED", "ACCOUNT_SENDING_PAUSED"]) {
      expect(classifySesResult({ Status }, { id: "q4", attempts: 4, max_attempts: 5 })).toMatchObject({ outcome: "retry" });
    }
    expect(sesEntrySignal({ Status: "ACCOUNT_DAILY_QUOTA_EXCEEDED" })).toBe("quota");
    expect(sesEntrySignal({ Status: "ACCOUNT_THROTTLED" })).toBe("throttle");
    expect(sesEntrySignal({ Status: "SUCCESS" })).toBeNull();
  });
});
