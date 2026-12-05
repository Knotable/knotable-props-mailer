import { describe, expect, it } from "vitest";
import {
  missingMergeValues,
  parseCsvRecords,
  parseOneTimeAudienceCsv,
  personalizeAudiencePreview,
  unresolvedMergeTags,
} from "./oneTimeAudience";

describe("one-time audience CSV parsing", () => {
  it("parses recipients, dedupes emails, and preserves merge fields", () => {
    const parsed = parseOneTimeAudienceCsv(
      [
        "email,name,first_name,opener,company",
        'ALICE@example.com,Alice Smith,Alice,"Loved your London note.",Knotable',
        "bad-email,Bad User,Bad,Nope,Invalid Co",
        "alice@example.com,Alice Again,Alice,Duplicate,Knotable",
        "bob@example.com,Bob Jones,Bob,,Example",
      ].join("\n"),
    );

    expect(parsed.errors).toEqual([]);
    expect(parsed.submitted).toBe(4);
    expect(parsed.skippedInvalid).toBe(1);
    expect(parsed.skippedDuplicate).toBe(1);
    expect(parsed.members).toHaveLength(2);
    expect(parsed.members[0].email).toBe("alice@example.com");
    expect(parsed.members[0].mergeData.opener).toBe("Loved your London note.");
  });

  it("previews arbitrary merge tags and reports unresolved tags", () => {
    const [member] = parseOneTimeAudienceCsv(
      'email,first_name,opener\nalice@example.com,Alice,"Great seeing you."',
    ).members;

    const preview = personalizeAudiencePreview(
      "Hi {{first_name}}, {{opener}} {{unknownTag}}",
      member,
      "text",
    );

    expect(preview).toBe("Hi Alice, Great seeing you. {{unknownTag}}");
    expect(unresolvedMergeTags(preview)).toEqual(["unknownTag"]);
  });

  it("keeps quoted multi-line fields as one value with paragraph breaks", () => {
    const csv = 'email,first_name,subject,body\r\nalice@example.com,Alice,"Dec 10, 11am","Hi Alice,\n\nThanks again for Turin.\n\n\n\nAmol"\nbob@example.com,Bob,Hello,"One ""quoted"" line"\n';
    const parsed = parseOneTimeAudienceCsv(csv);
    expect(parsed.errors).toEqual([]);
    expect(parsed.members).toHaveLength(2);
    expect(parsed.members[0].mergeData.subject).toBe("Dec 10, 11am");
    expect(parsed.members[0].mergeData.body).toBe("Hi Alice,\n\nThanks again for Turin.\n\nAmol");
    expect(parsed.members[1].mergeData.body).toBe('One "quoted" line');
    expect(personalizeAudiencePreview("<p>{{body}}</p>", parsed.members[0], "html")).toBe("<p>Hi Alice,<br>\n<br>\nThanks again for Turin.<br>\n<br>\nAmol</p>");
  });

  it("accepts tab-separated rows pasted from a spreadsheet", () => {
    expect(parseCsvRecords("email\tbody\na@b.co\tHello, there\n\n")).toEqual([["email", "body"], ["a@b.co", "Hello, there"]]);
  });

  it("reports merge tags some recipients cannot fill", () => {
    const { members } = parseOneTimeAudienceCsv("email,opener\na@b.co,Hi\nc@d.co,");
    expect(missingMergeValues("{{opener|Hello}} {{firstName}} {{email}} {{other|x}}", members)).toEqual([]);
    expect(missingMergeValues("{{opener}} {{body}}", members)).toEqual([
      { tag: "body", missing: 2, examples: ["a@b.co", "c@d.co"] },
      { tag: "opener", missing: 1, examples: ["c@d.co"] },
    ]);
  });
});
