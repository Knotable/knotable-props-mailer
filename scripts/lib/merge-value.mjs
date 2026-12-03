// Merge values may carry paragraph breaks (a mail-merge `body` column).
// Shared by the app (src/lib/personalization.ts, src/lib/client/oneTimeAudience.ts)
// and the SES worker (scripts/lib/ses-bulk-worker-core.mjs) so the preview,
// the test email and the real send render a value identically. Dependency-free.

/** Keep line breaks (at most one blank line in a row); collapse other whitespace. */
export function normalizeMergeValue(value) {
  return String(value ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f]+/g, " ")
    .split("\n")
    .map((line) => line.replace(/[  ]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** One line, for subjects and other single-line contexts. */
export function singleLineMergeValue(value) {
  return normalizeMergeValue(value).replace(/\s*\n+\s*/g, " ");
}

export function escapeMergeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** HTML-escape a merge value and turn its line breaks into <br>. */
export function mergeValueToHtml(value) {
  return escapeMergeHtml(normalizeMergeValue(value)).replace(/\n/g, "<br>\n");
}
