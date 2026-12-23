import { redirect } from "next/navigation";
import { auth, signIn } from "@/auth";
import {
  getLoginErrorMessage,
  isAllowedEmail,
  isRecoverableAuthError,
  sanitizeCallbackUrl,
} from "@/authAllowlist";

export default async function LoginPage({
  searchParams,
}: {
  searchParams?: Promise<{
    callbackUrl?: string;
    error?: string;
  }>;
}) {
  const resolvedSearchParams = await searchParams;
  const callbackUrl = sanitizeCallbackUrl(resolvedSearchParams?.callbackUrl);
  const errorCode = resolvedSearchParams?.error;
  const errorMessage = getLoginErrorMessage(errorCode);
  const showRecoveryHint = isRecoverableAuthError(errorCode);

  const session = await auth();
  if (isAllowedEmail(session?.user?.email)) {
    redirect(callbackUrl);
  }

  const googleEnabled = Boolean(
    process.env.AUTH_GOOGLE_ID && process.env.AUTH_GOOGLE_SECRET
  );

  return (
    <main className="flex min-h-screen items-center justify-center bg-zinc-950 px-6 text-zinc-50">
      <section className="w-full max-w-sm rounded-lg border border-zinc-800 bg-zinc-900 p-6 shadow-2xl">
        <p className="text-xs font-bold uppercase tracking-wider text-emerald-400">
          Shadow Trader
        </p>
        <h1 className="mt-3 text-2xl font-bold">Sign in</h1>
        <p className="mt-3 text-sm leading-6 text-zinc-300">
          Sign in to access your trading research workspace.
        </p>

        {errorMessage && (
          <div
            role="alert"
            className="mt-4 rounded-lg border border-red-800 bg-red-950/60 p-3 text-xs font-semibold leading-5 text-red-200"
          >
            <p>{errorMessage}</p>
            {showRecoveryHint && (
              <p className="mt-2 font-normal text-red-200/90">
                If the issue persists, open this app using the exact host configured in{" "}
                <code className="rounded bg-red-900/60 px-1 py-0.5">AUTH_URL</code> or clear cookies for this site before retrying.
              </p>
            )}
          </div>
        )}

        <form
          className="mt-6"
          action={async () => {
            "use server";
            await signIn("github", { redirectTo: callbackUrl });
          }}
        >
          <button
            type="submit"
            className="inline-flex min-h-11 w-full items-center justify-center rounded-lg bg-emerald-600 px-4 text-sm font-bold text-white transition hover:bg-emerald-500"
          >
            Continue with GitHub
          </button>
        </form>

        {googleEnabled && (
          <form
            className="mt-3"
            action={async () => {
              "use server";
              await signIn("google", { redirectTo: callbackUrl });
            }}
          >
            <button
              type="submit"
              className="inline-flex min-h-11 w-full items-center justify-center rounded-lg border border-zinc-700 bg-zinc-900 px-4 text-sm font-bold text-zinc-50 transition hover:border-zinc-500"
            >
              Continue with Google
            </button>
          </form>
        )}
      </section>
    </main>
  );
}
