/**
 * Private Per-Member Personal Bests & Leaderboard Route (`GET /api/leaderboard`)
 *
 * Returns aggregate score metadata only from the authenticated member's isolated
 * SQLite database (never audio, never transcripts, never cross-member records).
 *
 * TODO(community-leaderboard): Add opt-in community sync after migrating from
 * single-host per-member SQLite to a managed multi-host database.
 */

import { NextResponse } from 'next/server';
import { requireMember } from '@/lib/access';
import { getPrivateLeaderboard } from '@/lib/db';
import {
  DIFFICULTY_LEVELS,
  EXPERIENCE_LEVELS,
  type Difficulty,
  type ExperienceLevel,
  type LeaderboardPeriod,
  type RoundBucket,
} from '@/lib/types';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const VALID_DIFFICULTIES = new Set<string>(DIFFICULTY_LEVELS);
const VALID_LEVELS = new Set<string>(EXPERIENCE_LEVELS.map((item) => item.value));
const VALID_BUCKETS = new Set<string>(['all', 'sprint_1', 'loop_2_3', 'gauntlet_4']);

export async function GET(request: Request) {
  const member = await requireMember(request);
  if (member instanceof Response) return member;

  try {
    const url = new URL(request.url);
    const rawPeriod = url.searchParams.get('period')?.trim().toLowerCase();
    const period: LeaderboardPeriod = rawPeriod === 'weekly' ? 'weekly' : 'all_time';

    const rawBucket = url.searchParams.get('roundBucket')?.trim().toLowerCase() ?? 'all';
    const roundBucket = (VALID_BUCKETS.has(rawBucket) ? rawBucket : 'all') as RoundBucket;

    const rawDifficulty = url.searchParams.get('difficulty')?.trim().toLowerCase() ?? 'all';
    const difficulty = (
      VALID_DIFFICULTIES.has(rawDifficulty) ? rawDifficulty : 'all'
    ) as Difficulty | 'all';

    const rawLevel = url.searchParams.get('experienceLevel')?.trim().toLowerCase() ?? 'all';
    const experienceLevel = (
      VALID_LEVELS.has(rawLevel) ? rawLevel : 'all'
    ) as ExperienceLevel | 'all';

    const data = getPrivateLeaderboard(member, {
      period,
      roundBucket,
      difficulty,
      experienceLevel,
    });

    return NextResponse.json(data, {
      headers: { 'Cache-Control': 'private, no-store, max-age=0' },
    });
  } catch {
    return NextResponse.json(
      { error: 'Unable to load personal bests and leaderboard.' },
      { status: 500, headers: { 'Cache-Control': 'private, no-store' } },
    );
  }
}
