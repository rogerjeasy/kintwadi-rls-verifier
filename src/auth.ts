/**
 * Auth.js (NextAuth v5) configuration.
 * - Drizzle adapter persists users/accounts in Aurora (same DB as the care record, so the
 *   signed-in `user.id` flows straight into `app.current_user_id` for Row-Level Security).
 * - JWT session strategy (required by the Credentials provider), plus one small DB lookup per
 *   request so sessions can be revoked (src/lib/auth/session-version.ts).
 * - Providers are env-gated: each appears only when its credentials are configured, so the
 *   app runs with just email/password and lights up Google / Apple when keys are added.
 */
import { cache } from 'react';
import NextAuth, { type NextAuthConfig } from 'next-auth';
import Google from 'next-auth/providers/google';
import Apple from 'next-auth/providers/apple';
import Credentials from 'next-auth/providers/credentials';
import { DrizzleAdapter } from '@auth/drizzle-adapter';
import { sql } from 'drizzle-orm';
import { db } from '@/db';
import { users, accounts, sessions, verificationTokens } from '@/db/schema';
import { verifyPassword } from '@/lib/password';
import { recordLoginEvent, recordLogoutEvent } from '@/db/audit';
import { serverLog, maskEmail } from '@/lib/log';
import { verifiedOAuthEmail } from '@/lib/auth/oauth-email';
import { confirmEmailFromOAuth } from '@/lib/auth/email-ownership';
import { applySessionVersion, readSessionVersion } from '@/lib/auth/session-version';

// Defensive AUTH_URL normalization — runs at module load, before NextAuth reads the env.
// Auth.js resolves callback/redirect URLs by passing AUTH_URL through `new URL()`. A value missing
// its scheme (e.g. "kintwadi.vercel.app" instead of "https://kintwadi.vercel.app") makes that throw
// `TypeError: Invalid URL` on EVERY `auth()` call — which takes down every authenticated route,
// since the (app) layout's `requireSession()` calls `auth()`. Coerce a bare host to https so a
// single config typo can never again 500 the entire app. (trustHost is on, so the host is trusted.)
if (process.env.AUTH_URL && !/^https?:\/\//i.test(process.env.AUTH_URL)) {
  process.env.AUTH_URL = `https://${process.env.AUTH_URL.replace(/^\/+/, '')}`;
}

/** Which OAuth providers are configured — also read by the UI to show/hide the buttons. */
export const authProviders = {
  google: Boolean(process.env.AUTH_GOOGLE_ID && process.env.AUTH_GOOGLE_SECRET),
  apple: Boolean(process.env.AUTH_APPLE_ID && process.env.AUTH_APPLE_SECRET),
};

const providers: NextAuthConfig['providers'] = [];

if (authProviders.google) {
  providers.push(
    Google({
      clientId: process.env.AUTH_GOOGLE_ID,
      clientSecret: process.env.AUTH_GOOGLE_SECRET,
      // Always show the account chooser instead of silently reusing a session.
      authorization: { params: { prompt: 'select_account' } },
    }),
  );
}

if (authProviders.apple) {
  providers.push(
    Apple({
      clientId: process.env.AUTH_APPLE_ID,
      clientSecret: process.env.AUTH_APPLE_SECRET,
    }),
  );
}

// Email + password. Sign-up is handled by a server action (see src/lib/auth/actions.ts)
// which creates the user + hash; here we only verify an existing credential.
providers.push(
  Credentials({
    name: 'Email and password',
    credentials: { email: {}, password: {} },
    authorize: async (creds) => {
      const email = String(creds?.email ?? '').trim().toLowerCase();
      const password = String(creds?.password ?? '');
      if (!email || !password) {
        serverLog('auth', 'authorize', 'failure', { email: maskEmail(email), reason: 'missing_fields' });
        return null;
      }

      try {
        const rows = await db
          .select()
          .from(users)
          .where(sql`lower(${users.email}) = ${email}`);

        // Diagnostic only — no password/PII. Distinguishes the three silent null paths so a
        // "wrong email/password" failure is debuggable from the server console.
        if (rows.length === 0) {
          serverLog('auth', 'authorize', 'failure', { email: maskEmail(email), reason: 'user_not_found' });
          return null;
        }
        if (rows.length > 1) {
          // Should be impossible (unique index on lower(email)); flag if the constraint is missing.
          serverLog('auth', 'authorize', 'failure', { email: maskEmail(email), reason: 'duplicate_user_rows', count: rows.length });
        }
        const user = rows[0];

        // OAuth-only account with no password set.
        if (!user.passwordHash) {
          serverLog('auth', 'authorize', 'failure', { email: maskEmail(email), reason: 'no_password_hash' });
          return null;
        }

        const ok = await verifyPassword(password, user.passwordHash);
        if (!ok) {
          serverLog('auth', 'authorize', 'failure', { email: maskEmail(email), reason: 'bad_password' });
          return null;
        }

        // `sessionVersion` must come from the same row as the password hash checked above.
        return {
          id: user.id,
          email: user.email,
          name: user.name,
          image: user.image,
          sessionVersion: user.sessionVersion,
        };
      } catch (err) {
        // Returning null (not throwing) keeps Auth.js from logging a CallbackRouteError whose
        // cause contains the SQL + the submitted email/password. Log only a safe error code so
        // infra issues are still diagnosable without exposing credentials or PII.
        const code = (err as { code?: string })?.code ?? (err as Error)?.name ?? 'unknown';
        console.error(`[auth] credentials authorize error (${code})`);
        return null;
      }
    },
  }),
);

// One lookup per server render, however many times auth() is called.
const currentSessionVersion = cache((userId: string) => readSessionVersion(db, userId));

export const { handlers, auth, signIn, signOut } = NextAuth({
  adapter: {
    ...DrizzleAdapter(db, {
      usersTable: users,
      accountsTable: accounts,
      sessionsTable: sessions,
      verificationTokensTable: verificationTokens,
    }),
    // 🔒 Turns off linking Google/Apple to an account that's already signed in (we don't offer it).
    // With JWT sessions, Auth.js only uses getUser() for this. It decodes the cookie WITHOUT the
    // jwt callback below, so a revoked session could otherwise link its own Google account and get
    // a fresh sign-in. Signing in with Google or Apple doesn't need it.
    getUser: async () => null,
  },
  session: { strategy: 'jwt' },
  // Trust the deployment host (Vercel) when resolving callback URLs.
  trustHost: true,
  pages: { signIn: '/sign-in' },
  providers,
  // Sanitizing logger: never print error `cause` objects, which can carry SQL text, query
  // params, emails, or other PII. We log only the error name + short message.
  logger: {
    error(error) {
      console.error('[auth]', error?.name ?? 'Error', error?.message ? `- ${error.message}` : '');
    },
    warn(code) {
      console.warn('[auth]', code);
    },
    debug() {
      // no-op: debug output can include tokens/PII; keep it off.
    },
  },
  callbacks: {
    // `user` is only set at sign-in. It comes from authorize() above or, for Google/Apple, from the
    // adapter, which reads the whole account row together with the link. Sign-in always reads the
    // version again, never from the per-render cache. Returning null ends the session.
    jwt({ token, user }) {
      return user
        ? applySessionVersion(token, user, (id) => readSessionVersion(db, id))
        : applySessionVersion(token, undefined, currentSessionVersion);
    },
    session({ session, token }) {
      if (token.sub) {
        session.user.id = token.sub;
      }
      // Lets writes check that this exact session is still valid (holdSession()).
      if (typeof token.sv === 'number') {
        session.user.sessionVersion = token.sv;
      }
      return session;
    },
  },
  events: {
    // Append-only audit of every successful sign-in (credentials, Google, Apple).
    async signIn({ user, account, profile }) {
      if (user?.id) {
        // Google/Apple already verified the address, so don't ask for it to be confirmed again.
        const verifiedEmail = verifiedOAuthEmail(account?.provider, profile);
        if (verifiedEmail) {
          try {
            await confirmEmailFromOAuth(db, user.id, verifiedEmail);
          } catch (err) {
            // Never block sign-in: the user can still confirm by email.
            serverLog('auth', 'confirmEmailFromOAuth', 'failure', { actor: user.id, reason: (err as Error)?.name ?? 'error' });
          }
        }
        await recordLoginEvent(user.id, account?.provider);
      }
    },
    // Append-only audit of sign-out. JWT strategy → the user id is on the token's `sub`.
    async signOut(message) {
      const userId = 'token' in message ? message.token?.sub : message.session?.userId;
      if (userId) {
        await recordLogoutEvent(userId);
      }
    },
  },
});
