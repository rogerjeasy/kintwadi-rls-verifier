/**
 * Proxy (Next.js 16's renamed Middleware). Optimistic, FAIL-CLOSED route protection.
 *
 * Security model: every route is protected by DEFAULT. A path is reachable while logged out
 * only if it is explicitly listed below. This means a newly added route is automatically gated
 * until you deliberately make it public — you can never forget to protect a page.
 *
 * This layer is only the fast edge redirect (it checks for the session cookie's presence, not
 * its validity). The REAL enforcement is the server-side gate in src/app/(app)/layout.tsx
 * (`requireSession()`) plus Aurora Row-Level Security. Never rely on this file alone.
 */
import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';

// Exact public paths (reachable without a session).
const PUBLIC_ROUTES = new Set([
  '/', // marketing home
  '/sign-in',
  '/sign-up',
  '/forgot-password',
  '/reset-password',
  '/verify-email', // the emailed link may open signed out; its server actions check the session
  '/pricing',
  '/how-it-works',
  '/style-guide',
  '/about',
  '/contact',
  '/blog',
  '/privacy',
  '/terms',
  '/security',
  '/hipaa',
]);

// Public path prefixes (dynamic capability links opened while logged out):
//  - /invite/<token> — invitation acceptance
//  - /e/<token>      — the emergency-card share EMS opens from the printed QR (the unguessable,
//                      expiring, revocable token is the authorization; see lib/emergency-card/share.ts)
const PUBLIC_PREFIXES = ['/invite', '/e'];

function isPublic(pathname: string): boolean {
  if (PUBLIC_ROUTES.has(pathname)) return true;
  return PUBLIC_PREFIXES.some((p) => pathname === p || pathname.startsWith(`${p}/`));
}

const SESSION_COOKIE = /^(__Secure-)?authjs\.session-token(\.\d+)?$/;

function hasSessionCookie(req: NextRequest): boolean {
  return Boolean(
    req.cookies.get('authjs.session-token') ?? req.cookies.get('__Secure-authjs.session-token'),
  );
}

export function proxy(req: NextRequest) {
  const { pathname } = req.nextUrl;

  // The server rejected this session (revoked or expired), but its cookie is still here. Remove it,
  // or the redirect below would loop between /sign-in and /dashboard.
  if (pathname === '/sign-in' && req.nextUrl.searchParams.get('session') === 'expired') {
    const res = NextResponse.next();
    for (const { name } of req.cookies.getAll()) {
      if (SESSION_COOKIE.test(name)) {
        res.cookies.set(name, '', { path: '/', maxAge: 0, httpOnly: true, sameSite: 'lax', secure: name.startsWith('__Secure-') });
      }
    }
    return res;
  }

  const authed = hasSessionCookie(req);

  // Signed-in users shouldn't land on the auth screens — send them into the app.
  if (authed && (pathname === '/sign-in' || pathname === '/sign-up')) {
    return NextResponse.redirect(new URL('/dashboard', req.url));
  }

  // Fail-closed: anything not explicitly public requires a session.
  if (!isPublic(pathname) && !authed) {
    const url = new URL('/sign-in', req.url);
    url.searchParams.set('callbackUrl', pathname);
    return NextResponse.redirect(url);
  }

  return NextResponse.next();
}

export const config = {
  // Run on everything except API routes, Next internals, and static files.
  matcher: ['/((?!api|_next/static|_next/image|favicon.ico|.*\\..*).*)'],
};
