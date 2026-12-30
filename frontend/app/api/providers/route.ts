/**
 * Spoken-Interview LLM Provider & Model Catalog Route (`GET /api/providers`)
 *
 * Protected by active private-beta membership. Returns supported providers,
 * model IDs, env defaults, and boolean key availability (never secret values).
 */

import { NextResponse } from 'next/server';
import { requireMember } from '@/lib/access';
import { getProvidersCatalog } from '@/lib/providers';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET(request: Request) {
  const member = await requireMember(request);
  if (member instanceof Response) return member;

  const catalog = getProvidersCatalog();
  return NextResponse.json(catalog, {
    headers: { 'Cache-Control': 'private, no-store, max-age=0' },
  });
}
