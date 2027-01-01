import { describe, expect, it } from "vitest";
import { unsubscribeUrl, verifyUnsubscribe } from "./unsubscribe-link.mjs";

const parts = (url) => new URL(url).pathname.split("/").slice(-2);

describe("unsubscribe links", () => {
  it("round-trips the address, whatever its case", () => {
    const [address, signature] = parts(unsubscribeUrl("https://app.test/", "secret", " Ada+x@Example.test "));
    expect(verifyUnsubscribe("secret", address, signature)).toBe("ada+x@example.test");
  });
  it("refuses a link edited to name someone else, or signed with another secret", () => {
    const [, signature] = parts(unsubscribeUrl("https://app.test", "secret", "ada@example.test"));
    const [bo] = parts(unsubscribeUrl("https://app.test", "secret", "bo@example.test"));
    const [ada] = parts(unsubscribeUrl("https://app.test", "secret", "ada@example.test"));
    expect(verifyUnsubscribe("secret", bo, signature)).toBeNull();
    expect(verifyUnsubscribe("other", ada, signature)).toBeNull();
    expect(verifyUnsubscribe(undefined, ada, signature)).toBeNull();
    expect(verifyUnsubscribe("secret", ada, "é")).toBeNull();
  });
});
