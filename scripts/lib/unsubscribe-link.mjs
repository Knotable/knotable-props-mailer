// One-click unsubscribe links (RFC 8058), shared by the send worker and the
// app's /api/unsubscribe route. The signing secret lives in app_settings, so
// both sides always agree on it and links keep working after queue rows go.
import crypto from "node:crypto";

export const UNSUBSCRIBE_SECRET_KEY = "unsubscribe_secret";

const normalize = (email) => String(email ?? "").trim().toLowerCase();

function signature(secret, email) {
  return crypto.createHmac("sha256", secret).update(`unsubscribe:v1:${normalize(email)}`).digest("base64url");
}

export function unsubscribeUrl(baseUrl, secret, email) {
  const address = Buffer.from(normalize(email), "utf8").toString("base64url");
  return `${baseUrl.replace(/\/+$/, "")}/api/unsubscribe/${address}/${signature(secret, email)}`;
}

/** The address a link was issued for, or null if the link was altered. */
export function verifyUnsubscribe(secret, address, given) {
  const email = Buffer.from(String(address ?? ""), "base64url").toString("utf8");
  if (!secret || !email.includes("@") || email !== normalize(email)) return null;
  const expected = Buffer.from(signature(secret, email));
  const actual = Buffer.from(String(given ?? ""));
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual) ? email : null;
}
