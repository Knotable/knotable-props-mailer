import Link from "next/link";
import { LogIn } from "lucide-react";
import { linkTokenType } from "@/lib/authEmail";
import { AuthCard, AuthMessage, linkClass, pickParam, primaryButtonClass } from "../auth-ui";

type SignInLinkPageProps = {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
};

// Emailed sign-in and invite links land here instead of on /loginWithToken.
// The token is single-use, and mail security scanners open links before the
// person does; a GET of this page does not spend it, only the button does.
export default async function SignInLinkPage({ searchParams }: SignInLinkPageProps) {
  const params = (await searchParams) ?? {};
  const email = pickParam(params.email).trim().toLowerCase();
  const tokenHash = pickParam(params.token_hash).trim();
  const type = linkTokenType(pickParam(params.type));

  return (
    <AuthCard title="Sign in" description={email ? `Continue as ${email}.` : "Continue to Knotable Props."}>
      {tokenHash ? (
        <form action="/loginWithToken" method="get" className="space-y-4">
          <input type="hidden" name="token_hash" value={tokenHash} />
          <input type="hidden" name="type" value={type} />
          <button className={primaryButtonClass}>
            <LogIn aria-hidden="true" className="size-4" />
            <span>Continue to Knotable Props</span>
          </button>
        </form>
      ) : (
        <AuthMessage>
          <p>This sign-in link is incomplete. Request a fresh sign-in code instead.</p>
        </AuthMessage>
      )}
      <p className="text-center text-sm text-slate-500">
        Link expired?{" "}
        <Link href={`/login/code${email ? `?email=${encodeURIComponent(email)}` : ""}`} className={linkClass}>
          Email me a new code
        </Link>
      </p>
    </AuthCard>
  );
}
