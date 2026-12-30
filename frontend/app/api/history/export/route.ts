/**
 * Private Per-Member History Export Route (`GET /api/history/export`)
 *
 * Exports only the authenticated member's plans, runs, and display alias
 * (no secrets, no audio, no private filesystem paths or account identifiers).
 */

import { NextResponse } from 'next/server';
import { requireMember } from '@/lib/access';
import { exportMemberHistory } from '@/lib/db';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET(request: Request) {
  const member = await requireMember(request);
  if (member instanceof Response) return member;

  try {
    const bundle = exportMemberHistory(member);
    return new NextResponse(JSON.stringify(bundle, null, 2), {
      status: 200,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': 'attachment; filename="mockmate-history.json"',
        'Cache-Control': 'private, no-store, max-age=0',
      },
    });
  } catch {
    return NextResponse.json(
      { error: 'Unable to export interview history.' },
      { status: 500, headers: { 'Cache-Control': 'private, no-store' } },
    );
  }
}
