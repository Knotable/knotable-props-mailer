import { describe, expect, it, vi } from "vitest";
vi.mock("@/lib/authAccess", () => ({ requireAdminAuthContext: vi.fn() }));
vi.mock("@/lib/supabaseAdmin", () => ({ getSupabaseAdmin: vi.fn() }));
const { personInputFromForm } = await import("./people");

const form = (entries: Record<string, string>) => {
  const data = new FormData();
  for (const [key, value] of Object.entries(entries)) data.set(key, value);
  return data;
};

describe("personInputFromForm", () => {
  it("leaves blank fields alone, clears with a dash and splits lists", () => {
    expect(personInputFromForm(form({ id: "7", name: "", company: "-", merge_ids: "8, 9", add_handles: "a@x.com;+1 212" })))
      .toEqual({ id: "7", company: "", merge_ids: ["8", "9"], add_handles: ["a@x.com", "+1 212"] });
  });
  it("refuses a name where a person id belongs", () => {
    expect(() => personInputFromForm(form({ id: "7", related_id: "Tom" }))).toThrow(/not a person id/);
  });
});
