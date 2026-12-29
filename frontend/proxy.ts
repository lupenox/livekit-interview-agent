import { NextResponse, type NextRequest } from 'next/server';
import { auth0, config as authConfig } from './lib/auth0';

// The SDK manages the protocol. The server page and API handlers recheck membership.
export async function proxy(request: NextRequest) {
  if (!authConfig()) {
    return request.nextUrl.pathname.startsWith('/auth/')
      ? new NextResponse('Sign in is unavailable.', { status: 503 })
      : NextResponse.next();
  }
  if (request.nextUrl.pathname.startsWith('/auth/') &&
      !['/auth/login', '/auth/logout', '/auth/callback'].includes(request.nextUrl.pathname)) {
    return new NextResponse(null, { status: 404 });
  }
  return auth0().middleware(request);
}

export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon.ico|sitemap.xml|robots.txt).*)'],
};
