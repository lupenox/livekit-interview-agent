import { NextResponse } from 'next/server';
import { access, problem, sameOrigin } from '@/lib/access';
import { config } from '@/lib/auth0';
import { activate } from '@/lib/beta-db';

export const runtime = 'nodejs';

export async function POST(request: Request) {
  const settings = config();
  if (!settings) return problem(503);
  if (!sameOrigin(request)) return problem(403);
  const a = await access();
  if (a.state === 'anonymous') return problem(401);
  if (a.state === 'unavailable') return problem(503);
  if (a.state === 'verify') return problem(403);
  try {
    const accepted = a.state === 'active' || activate(a.principal);
    const url = new URL(accepted ? '/' : '/?invitation=required', settings.origin);
    return NextResponse.redirect(url, { status: 303, headers: { 'Cache-Control': 'no-store' } });
  } catch {
    return problem(503);
  }
}
