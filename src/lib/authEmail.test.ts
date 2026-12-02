import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabaseAdmin", () => ({ getSupabaseAdmin: () => { throw new Error("not used"); } }));
vi.mock("@/lib/authAccess", () => ({ ensureUserProfile: async () => null }));
vi.mock("@/lib/emailProvider", () => ({ sendEmail: async () => null }));

const { buildAuthEmail, linkTokenType, signInLinkUrl } = await import("./authEmail");
const { parseInviteEmails } = await import("./inviteEmails");

describe("auth emails", () => {
  it("sends links to the scanner-safe landing page, not straight to the token endpoint", () => {
    const url = signInLinkUrl("veeral@lifex.vc", "abc123");
    expect(url).toContain("/login/link?email=veeral%40lifex.vc&token_hash=abc123");
    expect(url).not.toContain("/loginWithToken");
  });

  it("carries a signup token type for accounts left unconfirmed, and nothing else", () => {
    expect(signInLinkUrl("a@b.co", "t", "signup")).toContain("&type=signup");
    expect(linkTokenType("recovery")).toBe("magiclink");
    expect(linkTokenType("signup")).toBe("signup");
  });

  it("puts the link and the code in an invite, escaped", () => {
    const email = buildAuthEmail({
      kind: "invite",
      email: "fernando@lifex.vc",
      otp: "123456",
      link: "https://app.test/login/link?email=x&token_hash=y",
      invitedBy: "a@sarva.co",
    });
    expect(email.subject).toMatch(/invited/i);
    expect(email.text).toContain("123456");
    expect(email.text).toContain("a@sarva.co has invited you");
    expect(email.html).toContain("&amp;token_hash=y");
    expect(email.html).not.toContain("<script");
  });

  it("puts the code in the subject for signup and login", () => {
    expect(buildAuthEmail({ kind: "signup", email: "a@b.co", otp: "654321", link: "x" }).subject).toContain("654321");
    expect(buildAuthEmail({ kind: "login", email: "a@b.co", otp: "111222", link: "x" }).subject).toContain("111222");
  });
});

describe("invite list parsing", () => {
  it("accepts commas, spaces and newlines, lowercases and dedupes", () => {
    expect(parseInviteEmails("Veeral@lifex.vc, fernando@lifex.vc\nveeral@lifex.vc")).toEqual({
      valid: ["veeral@lifex.vc", "fernando@lifex.vc"],
      invalid: [],
    });
  });

  it("reports invalid entries", () => {
    expect(parseInviteEmails("good@lifex.vc nope")).toEqual({ valid: ["good@lifex.vc"], invalid: ["nope"] });
  });
});
