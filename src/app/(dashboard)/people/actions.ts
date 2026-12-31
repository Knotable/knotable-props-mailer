"use server";

import { redirect } from "next/navigation";
import { personInputFromForm, savePerson } from "@/lib/people";

export async function savePersonAction(form: FormData) {
  const back = new URLSearchParams();
  try {
    const person = await savePerson({ source: "People page", ...personInputFromForm(form) });
    back.set("q", `id:${person.id}`);
    back.set("saved", "1");
  } catch (error) {
    back.set("q", form.get("id") ? `id:${form.get("id")}` : "");
    back.set("error", error instanceof Error ? error.message : String(error));
  }
  redirect(`/people?${back}`);
}
