/**
 * Interview Runs & Scorecards API Route (`GET /api/runs`)
 *
 * Control Flow Map
 * ----------------
 * GET /api/runs?runId=<id>  -> return `{ run: InterviewRunRecord | null }`
 * GET /api/runs?planId=<id> -> return `{ runs: InterviewRunRecord[] }` (newest first)
 * GET /api/runs             -> return `{ runs: InterviewRunRecord[] }` (all runs newest first)
 */

import { NextResponse } from 'next/server';
import { getRun, listRuns } from '@/lib/db';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET(request: Request) {
  try {
    const url = new URL(request.url);
    const runId = url.searchParams.get('runId')?.trim();
    const planId = url.searchParams.get('planId')?.trim();

    if (runId) {
      const run = getRun(runId);
      return NextResponse.json(
        { run },
        { headers: { 'Cache-Control': 'no-store, max-age=0' } },
      );
    }

    const runs = listRuns(planId || undefined);
    return NextResponse.json(
      { runs },
      { headers: { 'Cache-Control': 'no-store, max-age=0' } },
    );
  } catch (error) {
    console.error('[api/runs] GET failed', error);
    return NextResponse.json(
      { error: 'Unable to load interview run history.' },
      { status: 500, headers: { 'Cache-Control': 'no-store' } },
    );
  }
}
