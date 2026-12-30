import 'server-only';
import { NextResponse } from 'next/server';
import { auth0, config } from './auth0';
import { membership, type Member, type Principal } from './beta-db';

type Access =
  | { state: 'unavailable' } | { state: 'anonymous' } | { state: 'verify' }
  | { state: 'pending'; principal: Principal }
  | { state: 'active'; member: Member };

export async function access(): Promise<Access> {
  try {
    const settings = config();
    if (!settings) return { state: 'unavailable' };
    const session = await auth0().getSession();
    if (!session?.user?.sub) return { state: 'anonymous' };
    const user = session.user;
    if (user.email_verified !== true || typeof user.email !== 'string' || !user.email.trim()) {
      return { state: 'verify' };
    }
    const principal = {
      issuer: settings.issuer, subject: user.sub, email: user.email.trim().toLowerCase(),
    };
    const member = membership(principal);
    return member ? { state: 'active', member } : { state: 'pending', principal };
  } catch {
    return { state: 'unavailable' };
  }
}

export function problem(status: number, error = 'Access denied.') {
  return NextResponse.json({ error }, { status, headers: { 'Cache-Control': 'private, no-store' } });
}

export function sameOrigin(request: Request) {
  return request.headers.get('origin') === config()?.origin;
}

export async function requireMember(request: Request, adminOnly = false): Promise<Member | NextResponse> {
  const a = await access();
  if (a.state === 'unavailable') return problem(503, 'Private access is unavailable.');
  if (a.state === 'anonymous') return problem(401, 'Please sign in.');
  if (a.state !== 'active' || (adminOnly && !a.member.admin)) return problem(403);
  if (request.method !== 'GET' && request.method !== 'HEAD' && !sameOrigin(request)) {
    return problem(403);
  }
  return a.member;
}
