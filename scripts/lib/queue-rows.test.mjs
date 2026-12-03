import { describe, expect, it } from "vitest";
import { buildMemberQueueRow, buildSenderCopyQueueRow } from "./queue-rows.mjs";

describe("queue rows", () => {
  const email = { subject: "{{subject}}", tags: [], campaigns: [] };

  it("gives the sender copy a recipient's merge data so merge-only tags resolve", () => {
    const member = buildMemberQueueRow({ emailId: "e1", listId: "l1", email, campaignLabel: "c", member: { email: "ada@example.test", metadata: { name: "Ada", merge: { subject: "Dec 10", body: "Hi Ada,\n\nSam" } } } });
    const copy = buildSenderCopyQueueRow({ emailId: "e1", email, senderEmail: "sender@example.test", campaignLabel: "c", sample: member.payload });
    expect(copy.payload).toMatchObject({ to: "sender@example.test", toName: "Ada", subject: "[SENDER COPY] {{subject}}", merge: { subject: "Dec 10", body: "Hi Ada,\n\nSam" } });
    expect(copy.list_id).toBeNull();
  });

  it("keeps the old shape when there is no sample", () => {
    const copy = buildSenderCopyQueueRow({ emailId: "e1", email, senderEmail: "sender@example.test", campaignLabel: "c" });
    expect(copy.payload.merge).toBeUndefined();
    expect(copy.payload.toName).toBeUndefined();
  });
});
