import type { DefaultSession } from 'next-auth';

// Add `id` to the session user so the DAL can scope RLS to it.
declare module 'next-auth' {
  interface User {
    /** Set at sign-in (src/lib/auth/session-version.ts). */
    sessionVersion?: number;
  }
  interface Session {
    /** `sessionVersion` is the version in this session's token. */
    user: { id: string; sessionVersion?: number } & DefaultSession['user'];
  }
}
