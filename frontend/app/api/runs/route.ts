/**
 * Interview Runs & Scorecards API Route (`GET /api/runs`)
 *
 * Control Flow Map
 * ----------------
 * GET /api/runs?runId=<id>  -> return `{ run: InterviewRunRecord }`
 * GET /api/runs?planId=<id> -> return `{ runs: InterviewRunRecord[] }` (newest first)
 * GET /api/runs             -> return `{ runs: InterviewRunRecord[] }` (current account only, newest first)
 */

import { NextResponse } from 'next/server';
import { problem, requireMember } from '@/lib/access';
import { getPlan, getRun, listRuns } from '@/lib/db';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET(request: Request) {
  const member = await requireMember(request);
  if (member instanceof Response) return member;
  try {
    const url = new URL(request.url);
    const runId = url.searchParams.get('runId')?.trim();
    const planId = url.searchParams.get('planId')?.trim();

    if (runId) {
      const run = getRun(member, runId);
      if (!run || (planId && planId !== run.plan_id)) return problem(404, 'Interview not found.');
      return NextResponse.json(
        { run },
        { headers: { 'Cache-Control': 'no-store, max-age=0' } },
      );
    }

    if (planId && !getPlan(member, planId)) return problem(404, 'Interview not found.');
    const runs = listRuns(member, planId || undefined);
    return NextResponse.json(
      { runs },
      { headers: { 'Cache-Control': 'no-store, max-age=0' } },
    );
  } catch {
    return NextResponse.json(
      { error: 'Unable to load interview run history.' },
      { status: 500, headers: { 'Cache-Control': 'no-store' } },
    );
  }
}
