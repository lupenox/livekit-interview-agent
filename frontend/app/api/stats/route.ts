/**
 * Private Per-Member Stats Dashboard Route (`GET /api/stats`)
 */

import { NextResponse } from 'next/server';
import { requireMember } from '@/lib/access';
import { getStatsDashboard } from '@/lib/db';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET(request: Request) {
  const member = await requireMember(request);
  if (member instanceof Response) return member;

  try {
    const stats = getStatsDashboard(member);
    return NextResponse.json(stats, {
      headers: { 'Cache-Control': 'private, no-store, max-age=0' },
    });
  } catch {
    return NextResponse.json(
      { error: 'Unable to compute interview statistics.' },
      { status: 500, headers: { 'Cache-Control': 'private, no-store' } },
    );
  }
}
