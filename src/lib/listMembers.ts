import type { getSupabaseAdmin } from "@/lib/supabaseAdmin";
import type { Json } from "@/supabase/types";

export type ListMemberRow = {
  list_id: string;
  email: string;
  status: string;
  source: string;
  unsubscribed_at: string | null;
  metadata: Json;
};

// list_members is a view over list_contacts + list_memberships, so
// .upsert(..., { onConflict }) cannot target it. This function adds or updates
// members; the database keeps opted-out and globally blocked addresses as they are.
export async function saveListMembers(supabase: ReturnType<typeof getSupabaseAdmin>, rows: ListMemberRow[]) {
  const { error } = await supabase.rpc("save_list_members", { p_rows: rows as unknown as Json });
  if (error) throw error;
}
