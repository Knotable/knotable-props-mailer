import { requireAdminAuthContext } from "@/lib/authAccess";
import { getSupabaseAdmin } from "@/lib/supabaseAdmin";
import { inviteUsersAction, updateUserAccessAction } from "./actions";

type UsersPageProps = {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
};

const pickParam = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] ?? "" : value ?? "");

export default async function UsersPage({ searchParams }: UsersPageProps) {
  await requireAdminAuthContext();
  const params = (await searchParams) ?? {};
  const invited = pickParam(params.invited);
  const inviteError = pickParam(params.inviteError);
  const supabase = getSupabaseAdmin();
  const { data: profiles } = await supabase
    .from("profiles")
    .select("id, email, role, can_send, created_at")
    .order("created_at", { ascending: false });

  return (
    <div className="space-y-6">
      <header>
        <p className="text-xs uppercase tracking-wide text-slate-400">Admin</p>
        <h2 className="text-2xl font-semibold text-slate-900">Users</h2>
        <p className="text-sm text-slate-500">
          New accounts can draft and review shared mail by default. Enable sending only for trusted accounts.
        </p>
      </header>

      <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
        <h3 className="text-sm font-semibold text-slate-800">Invite people</h3>
        <p className="mt-1 text-xs text-slate-500">
          Creates each account if needed and emails a one-time sign-in link and code from the app&apos;s SES sender.
          Inviting someone who already has an account sends them a fresh sign-in email.
        </p>
        {invited ? (
          <p className="mt-3 rounded-md border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-700">
            Invite sent to {invited}.
          </p>
        ) : null}
        {inviteError ? (
          <p className="mt-3 rounded-md border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-700">{inviteError}</p>
        ) : null}
        <form action={inviteUsersAction} className="mt-3 flex flex-wrap items-end gap-3">
          <label className="min-w-64 flex-1 text-sm font-medium text-slate-700">
            Email addresses
            <input
              name="emails"
              required
              placeholder="name@lifex.vc, other@lifex.vc"
              className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2 text-sm"
            />
          </label>
          <label className="inline-flex items-center gap-2 pb-2 text-sm text-slate-600">
            <input name="canSend" type="checkbox" className="h-4 w-4 rounded border-slate-300" />
            Allow sending
          </label>
          <button className="rounded-md bg-slate-900 px-4 py-2 text-sm font-semibold text-white hover:bg-slate-700">
            Send invites
          </button>
        </form>
      </section>

      <div className="overflow-x-auto">
      <table className="w-full min-w-[640px] table-auto text-left text-sm">
        <thead>
          <tr className="text-xs uppercase tracking-wide text-slate-500">
            <th className="pb-2">Email</th>
            <th className="pb-2">Role</th>
            <th className="pb-2">Can send</th>
            <th className="pb-2">Created</th>
            <th className="whitespace-nowrap pb-2 text-right">Action</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-100">
          {profiles?.length ? (
            profiles.map((user) => (
              <tr key={user.id}>
                <td className="break-all py-3 pr-3 font-medium text-slate-800">{user.email}</td>
                <td className="py-3 text-slate-500">
                  <form id={`user-access-${user.id}`} action={updateUserAccessAction}>
                    <input type="hidden" name="id" value={user.id} />
                    <select
                      name="role"
                      defaultValue={user.role === "admin" ? "admin" : "user"}
                      className="rounded-md border border-slate-300 bg-white px-2 py-1 text-sm"
                    >
                      <option value="user">User</option>
                      <option value="admin">Admin</option>
                    </select>
                  </form>
                </td>
                <td className="py-3 text-slate-500">
                  <label className="inline-flex items-center gap-2">
                    <input
                      form={`user-access-${user.id}`}
                      name="canSend"
                      type="checkbox"
                      defaultChecked={Boolean((user as { can_send?: boolean | null }).can_send)}
                      className="h-4 w-4 rounded border-slate-300"
                    />
                    <span className="text-xs text-slate-500">SES send access</span>
                  </label>
                </td>
                <td className="py-3 text-slate-500">{user.created_at ? new Date(user.created_at).toLocaleString() : "--"}</td>
                <td className="py-3 text-right">
                  <button
                    form={`user-access-${user.id}`}
                    className="whitespace-nowrap rounded-md bg-slate-900 px-3 py-1 text-xs font-semibold text-white hover:bg-slate-700"
                  >
                    Save
                  </button>
                </td>
              </tr>
            ))
          ) : (
            <tr>
              <td colSpan={5} className="py-6 text-center text-sm text-slate-500">
                No users yet.
              </td>
            </tr>
          )}
        </tbody>
      </table>
      </div>
    </div>
  );
}
