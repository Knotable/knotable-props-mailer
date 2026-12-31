import Link from "next/link";
import { connection } from "next/server";
import { FormStatusButton } from "@/components/form-status-button";
import { requireAdminAuthContext } from "@/lib/authAccess";
import { findPeople, type Person } from "@/lib/people";
import { savePersonAction } from "./actions";

type PeoplePageProps = { searchParams?: Promise<Record<string, string | string[] | undefined>> };

const first = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value) ?? "";
const inputClass = "mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-base text-slate-900 sm:text-sm";

function TextField({ name, label, hint, value }: { name: string; label: string; hint?: string; value?: string }) {
  return (
    <label className="block text-sm text-slate-700">
      {label}
      <input name={name} defaultValue={value} className={inputClass} />
      {hint ? <span className="mt-1 block text-xs text-slate-500">{hint}</span> : null}
    </label>
  );
}

function PersonForm({ person }: { person?: Person }) {
  return (
    <form action={savePersonAction} className="grid gap-4 sm:grid-cols-2">
      {person ? <input type="hidden" name="id" value={person.id} /> : null}
      <TextField name="name" label="Full name" value={person?.name} />
      <TextField name="goes_by" label="Goes by" value={person?.goes_by} hint="Only if it isn't their first name" />
      <TextField name="company" label="Company" value={person?.company} />
      <TextField name={person ? "add_handles" : "handle"} label={person ? "Add emails or phones" : "Email or phone"} />
      <label className="block text-sm text-slate-700 sm:col-span-2">
        Add a note
        <textarea name="note" rows={2} className={inputClass} />
      </label>
      {person ? (
        <>
          <TextField name="related_id" label="Note is about them and person number" hint="For example: Father of Tom, 2" />
          <TextField name="merge_ids" label="Merge in person numbers" hint="Moves everything here. There is no undo." />
          <label className="block text-sm text-slate-700">
            Mass email
            <select name="no_bulk" defaultValue={String(Boolean(person.no_bulk))} className={inputClass}>
              <option value="false">Allowed</option>
              <option value="true">Never, I write to them myself</option>
            </select>
          </label>
        </>
      ) : null}
      <div className="sm:col-span-2">
        <FormStatusButton pendingLabel="Saving…" className="rounded-lg bg-slate-900 px-4 py-2 text-sm font-medium text-white">
          {person ? "Save" : "Add person"}
        </FormStatusButton>
      </div>
    </form>
  );
}

const facts = (person: Person) =>
  [
    person.company,
    person.dunbar_rank ? `Rank ${person.dunbar_rank.toLocaleString("en-US")}` : null,
    person.last_contact ? `Last contact ${person.last_contact}` : null,
    person.known_since ? `Known since ${person.known_since}` : null,
    person.no_bulk ? "No mass email" : null,
  ].filter(Boolean).join(" · ");

function PersonDetail({ person }: { person: Person }) {
  return (
    <section className="space-y-6 rounded-2xl border bg-white p-4 sm:p-6">
      <div>
        <h3 className="text-lg font-semibold text-slate-900">{person.name || "No name"}</h3>
        <p className="text-sm text-slate-600">{facts(person)}</p>
        <p className="text-sm text-slate-500">Person number {person.id}</p>
      </div>
      <ul className="space-y-1 text-sm text-slate-800">
        {(person.handles ?? []).map((handle) => (
          <li key={handle} className="break-all">
            {handle}
            {person.mailing?.[handle] ? <span className="text-slate-500"> (lists: {person.mailing[handle]})</span> : null}
          </li>
        ))}
      </ul>
      {person.notes?.length ? (
        <ul className="space-y-1 text-sm text-slate-800">
          {person.notes.map((note) => (
            <li key={note.id}>
              <span className="text-slate-500">{note.at}</span> {note.about !== person.name ? `${note.about}: ` : ""}
              {note.note}
              {note.related_id ? (
                <>
                  {" "}
                  <Link href={`/people?q=id:${note.related_id}`} className="underline">{note.related ?? note.about}</Link>
                </>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
      {person.same_name?.length ? (
        <p className="text-sm text-amber-800">
          Same name, maybe a duplicate:{" "}
          {person.same_name.map((id) => (
            <Link key={id} href={`/people?q=id:${id}`} className="mr-2 underline">{id}</Link>
          ))}
        </p>
      ) : null}
      <PersonForm person={person} />
    </section>
  );
}

export default async function PeoplePage({ searchParams }: PeoplePageProps) {
  await connection();
  await requireAdminAuthContext();
  const params = (await searchParams) ?? {};
  const q = first(params.q);
  const people = await findPeople(q, 50);
  const single = q && people.length === 1 ? people[0] : null;

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-xl font-semibold text-slate-900">People</h2>
        <p className="text-sm text-slate-600">One record per person. What you correct here stays corrected.</p>
      </div>
      <form method="get" className="flex gap-2">
        <input name="q" type="search" defaultValue={q} aria-label="Search people" placeholder="Name, company, email or phone" className={`${inputClass} mt-0`} />
        <button type="submit" className="rounded-lg bg-slate-900 px-4 py-2 text-sm font-medium text-white">Search</button>
      </form>
      {first(params.error) ? <p role="alert" className="text-sm text-red-700">{first(params.error)}</p> : null}
      {first(params.saved) ? <p role="status" className="text-sm text-emerald-700">Saved.</p> : null}
      {single ? (
        <PersonDetail key={JSON.stringify(single)} person={single} />
      ) : (
        <ul className="divide-y rounded-2xl border bg-white">
          {people.map((person) => (
            <li key={person.id}>
              <Link href={`/people?q=id:${person.id}`} className="block px-4 py-3 hover:bg-slate-50">
                <span className="font-medium text-slate-900">{person.name || person.handles?.[0] || "No name"}</span>
                <span className="block text-sm text-slate-600">{facts(person)}</span>
              </Link>
            </li>
          ))}
          {people.length === 0 ? <li className="px-4 py-3 text-sm text-slate-600">Nobody matches.</li> : null}
        </ul>
      )}
      <details className="rounded-2xl border bg-white p-4 sm:p-6">
        <summary className="cursor-pointer text-sm font-medium text-slate-900">Add someone new</summary>
        <div className="mt-4"><PersonForm /></div>
      </details>
    </div>
  );
}
