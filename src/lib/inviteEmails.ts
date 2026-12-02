import { z } from "zod";

/** Split a pasted list ("a@x.co, b@y.co" or one per line) into unique valid addresses. */
export function parseInviteEmails(raw: string) {
  const candidates = raw.split(/[\s,;]+/).map((value) => value.trim().toLowerCase()).filter(Boolean);
  const valid: string[] = [];
  const invalid: string[] = [];
  for (const value of candidates) {
    if (!z.string().email().safeParse(value).success) invalid.push(value);
    else if (!valid.includes(value)) valid.push(value);
  }
  return { valid, invalid };
}
