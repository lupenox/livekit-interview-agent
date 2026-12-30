/**
 * Private Per-Member History Import Route (`POST /api/history/import`)
 *
 * Strictly validates payloads, caps request size, allocates brand-new server UUIDs
 * inside the authenticated member's isolated SQLite database, and ignores any
 * supplied ownership or filesystem paths.
 */

import { NextResponse } from 'next/server';
import { problem, requireMember } from '@/lib/access';
import { boundedBody } from '@/lib/bounded-body';
import { HistoryImportError, importMemberHistory } from '@/lib/db';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const MAX_IMPORT_BYTES = 5 * 1024 * 1024; // 5 MiB

export async function POST(request: Request) {
  const member = await requireMember(request);
  if (member instanceof Response) return member;

  try {
    const bounded = await boundedBody(request, MAX_IMPORT_BYTES);
    if (!bounded) return problem(413, 'Import file is too large (max 5 MB).');

    const body = await bounded.json().catch(() => null);
    if (!body) {
      return problem(400, 'Invalid JSON import file.');
    }

    const result = importMemberHistory(member, body);
    return NextResponse.json(result, {
      status: 200,
      headers: { 'Cache-Control': 'private, no-store, max-age=0' },
    });
  } catch (error) {
    if (error instanceof HistoryImportError) {
      return problem(400, error.message);
    }
    return NextResponse.json(
      { error: 'Unable to import interview history.' },
      { status: 500, headers: { 'Cache-Control': 'private, no-store' } },
    );
  }
}
