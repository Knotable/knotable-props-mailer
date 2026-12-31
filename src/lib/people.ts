// The master people database (supabase/migrations/20261231_3_people_crm.sql):
// one record per person, every email and phone they use, and dated notes.
import { requireAdminAuthContext } from "@/lib/authAccess";
import { getSupabaseAdmin } from "@/lib/supabaseAdmin";

export type PersonNote = { id: number; at: string; kind: string; about: string; note: string; related?: string; related_id?: number };
export type Person = {
  id: number;
  name: string;
  goes_by?: string;
  company?: string;
  no_bulk?: boolean;
  dunbar_rank?: number;
  closeness?: number;
  emails?: number;
  messages?: number;
  known_since?: number;
  last_contact?: string;
  corrected?: string[];
  handles?: string[];
  mailing?: Record<string, string>;
  notes?: PersonNote[];
  same_name?: number[];
};

async function rpc<T>(name: string, args: Record<string, unknown>): Promise<T> {
  await requireAdminAuthContext();
  const { data, error } = await getSupabaseAdmin().rpc(name as never, args as never);
  if (error) throw new Error((error as { message: string }).message);
  return data as T;
}

export const findPeople = (q: string, limit = 20) => rpc<Person[]>("crm_find", { p_q: q, p_limit: limit });

const splitList = (value: string) => value.split(/[,;\n]+/).map((part) => part.trim()).filter(Boolean);

// Blank form fields mean "leave as is"; "-" clears goes_by or company.
export function personInputFromForm(form: FormData): Record<string, unknown> {
  const input: Record<string, unknown> = {};
  for (const key of ["id", "handle", "name", "goes_by", "company", "note", "related_id", "no_bulk", "source"]) {
    const value = String(form.get(key) ?? "").trim();
    if (!value) continue;
    input[key] = value === "-" && (key === "goes_by" || key === "company") ? "" : value;
  }
  for (const key of ["add_handles", "merge_ids"]) {
    const values = splitList(form.getAll(key).join(","));
    if (values.length) input[key] = values;
  }
  for (const value of [input.id, input.related_id, ...((input.merge_ids as string[]) ?? [])]) {
    if (value !== undefined && !/^\d+$/.test(String(value))) throw new Error(`"${value}" is not a person id. Look the person up first.`);
  }
  return input;
}

export const savePerson = (input: Record<string, unknown>) => rpc<Person>("crm_save", { p: input });

export async function importPeople(json: string, source: string) {
  const rows: unknown = JSON.parse(json);
  if (!Array.isArray(rows) || rows.length > 2_000) throw new Error("Send a JSON array of at most 2,000 rows.");
  return rpc<{ added: number; updated: number }>("crm_import", { p_rows: rows, p_source: source });
}
