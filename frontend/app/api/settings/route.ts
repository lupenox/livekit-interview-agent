/**
 * Per-Member Local Settings Route (`GET /api/settings`, `PATCH /api/settings`)
 *
 * Manages optional local display alias stored inside the authenticated member's
 * isolated SQLite database. A display alias is purely cosmetic and never grants
 * or selects access to another member's records.
 */

import { NextResponse } from 'next/server';
import { problem, requireMember } from '@/lib/access';
import { boundedBody } from '@/lib/bounded-body';
import { deleteLocalSetting, getLocalSetting, setLocalSetting } from '@/lib/db';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const MAX_ALIAS_LENGTH = 40;

export async function GET(request: Request) {
  const member = await requireMember(request);
  if (member instanceof Response) return member;

  try {
    const displayAlias = getLocalSetting(member, 'display_alias') ?? '';
    return NextResponse.json(
      { displayAlias },
      { headers: { 'Cache-Control': 'private, no-store, max-age=0' } },
    );
  } catch {
    return NextResponse.json(
      { error: 'Unable to load settings.' },
      { status: 500, headers: { 'Cache-Control': 'private, no-store' } },
    );
  }
}

export async function PATCH(request: Request) {
  const member = await requireMember(request);
  if (member instanceof Response) return member;

  try {
    const bounded = await boundedBody(request, 2048);
    if (!bounded) return problem(413, 'Payload too large.');

    const body = (await bounded.json().catch(() => null)) as { displayAlias?: unknown } | null;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return problem(400, 'Invalid settings payload.');
    }
    if (typeof body.displayAlias !== 'string') {
      return problem(400, 'displayAlias must be a string.');
    }

    const cleaned = body.displayAlias.replace(/[\u0000-\u001f\u007f]/g, '').trim();
    if (cleaned.length > MAX_ALIAS_LENGTH) {
      return problem(400, `Display alias must be ${MAX_ALIAS_LENGTH} characters or fewer.`);
    }

    if (cleaned) {
      setLocalSetting(member, 'display_alias', cleaned);
    } else {
      deleteLocalSetting(member, 'display_alias');
    }

    return NextResponse.json(
      { displayAlias: cleaned },
      { headers: { 'Cache-Control': 'private, no-store, max-age=0' } },
    );
  } catch {
    return NextResponse.json(
      { error: 'Unable to save settings.' },
      { status: 500, headers: { 'Cache-Control': 'private, no-store' } },
    );
  }
}
