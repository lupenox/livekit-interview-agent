/**
 * LiveKit Access Token & Run Creation Route (`POST /api/token`)
 *
 * Control Flow Map
 * ----------------
 * POST /api/token
 *   Step 1: Verify LiveKit env vars and normalize request fields
 *   Step 2: If `planId` is provided, verify plan exists in SQLite and create an
 *           `in_progress` row in `interview_runs` to obtain `runId`
 *   Step 3: Build strictly compact (< 1 KiB) JWT metadata `{ targetRole, planId,
 *           runId, difficulty, experienceLevel, totalRounds, company }`
 *   Step 4: Sign LiveKit AccessToken with `ttl: '90m'` and return `{ token,
 *           participantToken, roomName, serverUrl, participantName, runId }`
 */

import { randomUUID } from 'node:crypto';
import { NextResponse } from 'next/server';
import { AccessToken, type VideoGrant } from 'livekit-server-sdk';

import { createRun, getPlan } from '@/lib/db';
import {
  DIFFICULTY_LEVELS,
  EXPERIENCE_LEVELS,
  type Difficulty,
  type ExperienceLevel,
} from '@/lib/types';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const MAX_METADATA_BYTES = 1024;
const VALID_DIFFICULTIES = new Set<string>(DIFFICULTY_LEVELS);
const VALID_EXPERIENCE_LEVELS = new Set<string>(EXPERIENCE_LEVELS.map((item) => item.value));

type TokenRequest = {
  participantName?: string;
  targetRole?: string;
  planId?: string;
  difficulty?: string;
  experienceLevel?: string;
  totalRounds?: number;
  company?: string;
};

function resolveDifficulty(raw: string | undefined, fallback: Difficulty): Difficulty {
  const normalized = raw?.trim().toLowerCase();
  if (normalized && VALID_DIFFICULTIES.has(normalized)) {
    return normalized as Difficulty;
  }
  return fallback;
}

function resolveExperienceLevel(
  raw: string | undefined,
  fallback: ExperienceLevel,
): ExperienceLevel {
  const normalized = raw?.trim().toLowerCase();
  if (normalized && VALID_EXPERIENCE_LEVELS.has(normalized)) {
    return normalized as ExperienceLevel;
  }
  return fallback;
}

function clampRounds(raw: number | undefined, maxRounds: number, fallback: number): number {
  const ceiling = Math.max(1, Math.min(4, maxRounds));
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return Math.max(1, Math.min(ceiling, Math.round(raw)));
  }
  return Math.max(1, Math.min(ceiling, fallback));
}

export async function POST(request: Request) {
  try {
    const livekitUrl = process.env.LIVEKIT_URL;
    const apiKey = process.env.LIVEKIT_API_KEY;
    const apiSecret = process.env.LIVEKIT_API_SECRET;

    if (!livekitUrl || !apiKey || !apiSecret) {
      return NextResponse.json(
        { error: 'LiveKit server credentials are not configured.' },
        { status: 500 },
      );
    }

    const body = (await request.json().catch(() => ({}))) as TokenRequest;
    const participantName = (body.participantName?.trim() || 'Candidate').slice(0, 80);
    const planId = body.planId?.trim() || undefined;

    let plan = null;
    if (planId) {
      plan = getPlan(planId);
      if (!plan) {
        return NextResponse.json(
          { error: 'Selected interview plan could not be found.' },
          { status: 404 },
        );
      }
    }

    const targetRole = (body.targetRole?.trim() || plan?.role || 'Software Engineer').slice(0, 120);
    const difficulty = resolveDifficulty(body.difficulty, plan?.difficulty ?? 'medium');
    const experienceLevel = resolveExperienceLevel(
      body.experienceLevel,
      plan?.experience_level ?? 'entry_level',
    );
    const maxRounds = plan ? Math.max(1, plan.rounds.length) : 4;
    const totalRounds = clampRounds(
      body.totalRounds,
      maxRounds,
      plan?.recommended_rounds ?? 1,
    );
    const company = (body.company?.trim() || plan?.company || '').slice(0, 100) || undefined;

    let runId: string | null = null;
    if (plan) {
      const run = createRun(plan.id, difficulty);
      runId = run.id;
    }

    // Keep JWT metadata strictly compact (< 1 KiB); agent hydrates full plan from SQLite via planId.
    const metadataPayload: Record<string, string | number> = {
      targetRole,
      difficulty,
      experienceLevel,
      totalRounds,
    };
    if (planId) metadataPayload.planId = planId;
    if (runId) metadataPayload.runId = runId;
    if (company) metadataPayload.company = company;

    const metadata = JSON.stringify(metadataPayload);
    if (Buffer.byteLength(metadata, 'utf-8') >= MAX_METADATA_BYTES) {
      return NextResponse.json(
        { error: 'Session metadata exceeded compact size limit.' },
        { status: 400 },
      );
    }

    const roomName = `interview-${randomUUID()}`;
    const identity = `candidate-${randomUUID()}`;

    const accessToken = new AccessToken(apiKey, apiSecret, {
      identity,
      name: participantName,
      ttl: '90m',
      metadata,
    });

    const grant: VideoGrant = {
      room: roomName,
      roomJoin: true,
      canPublish: true,
      canSubscribe: true,
      canPublishData: true,
    };

    accessToken.addGrant(grant);
    const jwt = await accessToken.toJwt();

    return NextResponse.json(
      {
        token: jwt,
        participantToken: jwt,
        roomName,
        serverUrl: livekitUrl,
        participantName,
        runId,
      },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  } catch (error) {
    console.error('Failed to create LiveKit token', error);
    return NextResponse.json({ error: 'Unable to start the interview.' }, { status: 500 });
  }
}
