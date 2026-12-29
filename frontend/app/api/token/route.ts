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
 *   Step 4: Sign LiveKit AccessToken with `ttl: '5m'` and return `{ token,
 *           participantToken, roomName, serverUrl, participantName, runId }`
 */

import { randomUUID } from 'node:crypto';
import { NextResponse } from 'next/server';
import { problem, requireMember } from '@/lib/access';
import { assignRoom, takeQuota } from '@/lib/beta-db';
import { boundedBody } from '@/lib/bounded-body';
import { AccessToken, TrackSource, type VideoGrant } from 'livekit-server-sdk';

import { createRun, getPlan } from '@/lib/db';
import { resolveRequestedModelSelection } from '@/lib/providers';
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
  startRoundIndex?: number;
  focusArea?: string;
  company?: string;
  llmProvider?: string;
  llmModel?: string;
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
  const member = await requireMember(request);
  if (member instanceof Response) return member;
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

    const bounded = await boundedBody(request, 8192);
    if (!bounded) return problem(413, 'Payload too large.');
    const body = await bounded.json().catch(() => null) as TokenRequest | null;
    if (!body || typeof body !== 'object' || Array.isArray(body) ||
        [
          body.planId,
          body.targetRole,
          body.difficulty,
          body.experienceLevel,
          body.company,
          body.participantName,
          body.llmProvider,
          body.llmModel,
          body.focusArea,
        ].some(v => v !== undefined && v !== null && typeof v !== 'string') ||
        (body.startRoundIndex !== undefined &&
          body.startRoundIndex !== null &&
          (typeof body.startRoundIndex !== 'number' || !Number.isFinite(body.startRoundIndex)))) {
      return problem(400, 'Invalid interview settings.');
    }

    const modelSelection = resolveRequestedModelSelection(body.llmProvider, body.llmModel);
    if (!modelSelection.ok) {
      return problem(400, modelSelection.error);
    }
    const participantName = (body.participantName?.trim() || 'Candidate').slice(0, 80);
    const planId = body.planId?.trim() || undefined;

    let plan = null;
    if (planId) {
      plan = getPlan(member, planId);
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
    const startRoundIndex =
      typeof body.startRoundIndex === 'number' && Number.isFinite(body.startRoundIndex)
        ? Math.max(0, Math.min(maxRounds - 1, Math.round(body.startRoundIndex)))
        : 0;
    const remainingRounds = Math.max(1, maxRounds - startRoundIndex);
    const totalRounds = clampRounds(
      body.totalRounds,
      remainingRounds,
      plan?.recommended_rounds ?? 1,
    );
    const company = (body.company?.trim() || plan?.company || '').slice(0, 100) || undefined;
    const focusArea = body.focusArea?.trim().slice(0, 180) || undefined;

    const runId = plan ? randomUUID() : null;

    // Keep JWT metadata strictly compact (< 1 KiB); agent hydrates full plan & focusArea from SQLite.
    const metadataPayload: Record<string, string | number> = {
      targetRole,
      difficulty,
      experienceLevel,
      totalRounds,
    };
    if (planId) metadataPayload.planId = planId;
    if (runId) metadataPayload.runId = runId;
    if (company) metadataPayload.company = company;
    if (startRoundIndex > 0) metadataPayload.startRoundIndex = startRoundIndex;
    if (modelSelection.explicit) {
      metadataPayload.llmProvider = modelSelection.llmProvider;
      metadataPayload.llmModel = modelSelection.llmModel;
    }
    if (focusArea) {
      const compactFocus = focusArea.slice(0, 120);
      const candidate = JSON.stringify({ ...metadataPayload, focusArea: compactFocus });
      if (Buffer.byteLength(candidate, 'utf-8') < MAX_METADATA_BYTES) {
        metadataPayload.focusArea = compactFocus;
      }
    }

    const metadata = JSON.stringify(metadataPayload);
    if (Buffer.byteLength(metadata, 'utf-8') >= MAX_METADATA_BYTES) {
      return NextResponse.json(
        { error: 'Session metadata exceeded compact size limit.' },
        { status: 400 },
      );
    }

    if (!takeQuota(member, 'room')) return problem(429, 'Hourly interview limit reached.');
    const roomName = `interview-${randomUUID()}`;
    const identity = `candidate-${randomUUID()}`;

    const accessToken = new AccessToken(apiKey, apiSecret, {
      identity,
      name: 'Candidate',
      ttl: '5m',
      metadata,
    });

    const grant: VideoGrant = {
      room: roomName,
      roomJoin: true,
      canPublish: true,
      canSubscribe: true,
      canPublishSources: [TrackSource.MICROPHONE],
      canPublishData: false,
      canUpdateOwnMetadata: false,
    };

    accessToken.addGrant(grant);
    const jwt = await accessToken.toJwt();
    if (plan && runId) {
      createRun(member, plan.id, difficulty, runId, {
        llmProvider: modelSelection.explicit ? modelSelection.llmProvider : null,
        llmModel: modelSelection.explicit ? modelSelection.llmModel : null,
        totalRounds,
        focusArea: focusArea ?? null,
      });
    }
    assignRoom(member, roomName, identity, planId ?? null, runId);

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
  } catch {
    return NextResponse.json({ error: 'Unable to start the interview.' }, { status: 500 });
  }
}
