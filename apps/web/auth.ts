import NextAuth from "next-auth";
import type { Provider } from "next-auth/providers";
import GitHub from "next-auth/providers/github";
import Google from "next-auth/providers/google";
import { isAllowedEmail, isAllowedSignIn } from "./authAllowlist";

const providers: Provider[] = [
  GitHub({
    clientId: process.env.AUTH_GITHUB_ID,
    clientSecret: process.env.AUTH_GITHUB_SECRET,
  }),
];

if (process.env.AUTH_GOOGLE_ID && process.env.AUTH_GOOGLE_SECRET) {
  providers.push(
    Google({
      clientId: process.env.AUTH_GOOGLE_ID,
      clientSecret: process.env.AUTH_GOOGLE_SECRET,
    })
  );
}

export const { handlers, auth, signIn } = NextAuth({
  trustHost: process.env.AUTH_TRUST_HOST !== "false",
  providers,
  session: {
    strategy: "jwt",
  },
  callbacks: {
    authorized({ auth }) {
      return isAllowedEmail(auth?.user?.email);
    },
    signIn({ account, profile, user }) {
      const email = profile?.email ?? user?.email;
      const emailVerified =
        profile && "email_verified" in profile
          ? (profile as { email_verified?: unknown }).email_verified
          : undefined;
      return isAllowedSignIn({
        provider: account?.provider,
        email,
        emailVerified,
      });
    },
    session({ session, token }) {
      if (session.user && token.sub) {
        session.user.id = token.sub;
      }
      return session;
    },
  },
  pages: {
    signIn: "/login",
    error: "/login",
  },
});
