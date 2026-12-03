import { mergeValueToHtml, normalizeMergeValue, singleLineMergeValue } from "../../../scripts/lib/merge-value.mjs";

export type ParsedAudienceMember = {
  email: string;
  name?: string;
  firstName?: string;
  mergeData: Record<string, string>;
  sourceRow: number;
};

export type AudienceParseResult = {
  headers: string[];
  members: ParsedAudienceMember[];
  submitted: number;
  skippedInvalid: number;
  skippedDuplicate: number;
  errors: string[];
};

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const EMAIL_KEYS = new Set(["email", "emailaddress", "recipient", "recipientemail", "to"]);
const NAME_KEYS = new Set(["name", "fullname", "displayname", "recipientname", "toname"]);
const FIRST_NAME_KEYS = new Set(["firstname", "first", "givenname", "recipientfirstname"]);
const MERGE_TAG_RE = /\{\{\s*([a-zA-Z0-9_.-]+)(?:\s*\|\s*([^{}]*?))?\s*\}\}/g;

/**
 * RFC 4180-style parser: quoted fields may contain commas, doubled quotes and
 * line breaks (so a merge column can hold a whole multi-paragraph email body).
 * Tab-separated input (pasted from a spreadsheet) is accepted when the header
 * row has tabs and no commas. Blank records are dropped.
 */
export function parseCsvRecords(input: string): string[][] {
  const text = input.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const firstLine = text.slice(0, text.indexOf("\n") === -1 ? undefined : text.indexOf("\n"));
  const delimiter = firstLine.includes("\t") && !firstLine.includes(",") ? "\t" : ",";
  const records: string[][] = [];
  let record: string[] = [];
  let field = "";
  let inQuotes = false;

  const endField = () => {
    record.push(field);
    field = "";
  };
  const endRecord = () => {
    endField();
    if (record.some((value) => value.trim() !== "")) records.push(record.map((value) => value.trim()));
    record = [];
  };

  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (inQuotes) {
      if (char === '"' && text[i + 1] === '"') {
        field += '"';
        i += 1;
      } else if (char === '"') {
        inQuotes = false;
      } else {
        field += char;
      }
    } else if (char === '"' && field.trim() === "") {
      field = "";
      inQuotes = true;
    } else if (char === delimiter) {
      endField();
    } else if (char === "\n") {
      endRecord();
    } else {
      field += char;
    }
  }
  if (field !== "" || record.length > 0) endRecord();
  return records;
}

function normalizeKey(value: string) {
  return value
    .replace(/^\uFEFF/, "")
    .trim()
    .replace(/[^a-zA-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toLowerCase();
}

function compactKey(value: string) {
  return normalizeKey(value).replace(/_/g, "");
}

function normalizeValue(value: string | undefined) {
  return singleLineMergeValue(value ?? "");
}

export function parseOneTimeAudienceCsv(input: string): AudienceParseResult {
  const lines = parseCsvRecords(input);

  if (lines.length === 0) {
    return {
      headers: [],
      members: [],
      submitted: 0,
      skippedInvalid: 0,
      skippedDuplicate: 0,
      errors: ["CSV is empty."],
    };
  }

  const headers = lines[0].map((header) => normalizeKey(header));
  const compactHeaders = headers.map(compactKey);
  const emailIndex = compactHeaders.findIndex((header) => EMAIL_KEYS.has(header));
  if (emailIndex === -1) {
    return {
      headers,
      members: [],
      submitted: Math.max(0, lines.length - 1),
      skippedInvalid: Math.max(0, lines.length - 1),
      skippedDuplicate: 0,
      errors: ["CSV needs a header row with an email column."],
    };
  }

  const seen = new Set<string>();
  let skippedInvalid = 0;
  let skippedDuplicate = 0;
  const members: ParsedAudienceMember[] = [];

  for (let lineIndex = 1; lineIndex < lines.length; lineIndex += 1) {
    const fields = lines[lineIndex];
    const email = normalizeValue(fields[emailIndex]).toLowerCase();

    if (!EMAIL_RE.test(email)) {
      skippedInvalid += 1;
      continue;
    }
    if (seen.has(email)) {
      skippedDuplicate += 1;
      continue;
    }
    seen.add(email);

    const mergeData: Record<string, string> = {};
    let name: string | undefined;
    let firstName: string | undefined;

    headers.forEach((header, index) => {
      if (!header) return;
      const compact = compactKey(header);
      const singleLine = NAME_KEYS.has(compact) || FIRST_NAME_KEYS.has(compact) || EMAIL_KEYS.has(compact);
      const value = singleLine ? normalizeValue(fields[index]) : normalizeMergeValue(fields[index] ?? "");
      if (!value) return;

      mergeData[header] = value;
      if (NAME_KEYS.has(compact)) name = value;
      if (FIRST_NAME_KEYS.has(compact)) firstName = value;
    });

    mergeData.email = email;
    if (name) mergeData.name = name;
    if (firstName) mergeData.first_name = firstName;

    members.push({
      email,
      name,
      firstName,
      mergeData,
      sourceRow: lineIndex + 1,
    });
  }

  return {
    headers,
    members,
    submitted: Math.max(0, lines.length - 1),
    skippedInvalid,
    skippedDuplicate,
    errors: [],
  };
}

function normalizeTokenName(value: string) {
  return value.replace(/[_.-]/g, "").toLowerCase();
}

function resolvePreviewTag(rawKey: string, rawFallback: string | undefined, member: ParsedAudienceMember) {
  const compactKey = normalizeTokenName(rawKey);
  const key = normalizeKey(rawKey);
  const fallback = rawFallback?.trim();

  if (EMAIL_KEYS.has(compactKey)) return member.email;
  if (NAME_KEYS.has(compactKey)) return member.name || member.mergeData.name || fallback || "there";
  if (FIRST_NAME_KEYS.has(compactKey)) return member.firstName || member.mergeData.first_name || fallback || "there";

  const mergeValue = member.mergeData[key]
    ?? Object.entries(member.mergeData).find(
      ([mergeKey]) => normalizeTokenName(mergeKey) === normalizeTokenName(key),
    )?.[1];

  return mergeValue || fallback || null;
}

export function personalizeAudiencePreview(
  input: string,
  member: ParsedAudienceMember,
  mode: "html" | "text" = "text",
) {
  return input.replace(MERGE_TAG_RE, (match, key: string, fallback: string | undefined) => {
    const value = resolvePreviewTag(key, fallback, member);
    if (value === null) return match;
    return mode === "html" ? mergeValueToHtml(value) : value;
  });
}

export function unresolvedMergeTags(input: string) {
  return [...input.matchAll(MERGE_TAG_RE)]
    .map((match) => match[1])
    .filter((value, index, all) => all.indexOf(value) === index);
}

export type MissingMergeValue = { tag: string; missing: number; examples: string[] };

/**
 * Every merge tag in `template` that some recipient cannot fill (no value in
 * their row and no `{{tag|fallback}}`). The SES worker refuses to send a
 * recipient with an unresolved tag, so this is checked before anything is
 * imported or queued.
 */
export function missingMergeValues(template: string, members: ParsedAudienceMember[]): MissingMergeValue[] {
  const problems = new Map<string, MissingMergeValue>();
  const tags = [...template.matchAll(MERGE_TAG_RE)];
  for (const member of members) {
    for (const [, key, fallback] of tags) {
      if (["queueid", "queue_id"].includes(normalizeTokenName(key))) continue;
      if (resolvePreviewTag(key, fallback, member) !== null) continue;
      const entry = problems.get(key) ?? { tag: key, missing: 0, examples: [] };
      if (!entry.examples.includes(member.email)) {
        entry.missing += 1;
        if (entry.examples.length < 3) entry.examples.push(member.email);
      }
      problems.set(key, entry);
    }
  }
  return [...problems.values()];
}
