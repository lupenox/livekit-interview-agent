/**
 * API Credits & Rate-Limit Health Route (`GET /api/credits`)
 *
 * Control Flow Map
 * ----------------
 * GET /api/credits
 *   Step 1: Run all 3 provider checks in parallel via `safeProvider` (fault-isolated):
 *           - ElevenLabs (`getElevenLabsCredits`): subscription character quota
 *           - Deepgram   (`getDeepgramCredits`):   resolve project -> fetch balance -> score status
 *           - Groq       (`getGroqLimits`):        fetch models -> parse rate-limit headers -> score status
 *   Step 2: Map each provider to a `ProviderCredit` status ('ok' | 'low' | 'critical' | 'unavailable')
 *   Step 3: Return JSON `{ providers, checkedAt }` with `Cache-Control: no-store, max-age=0`
 *           (The UI in `credits-health.tsx` derives the overall status pill from `providers`.)
 */

import { NextResponse } from 'next/server';
import { requireMember } from '@/lib/access';
import type { CreditStatus, ProviderCredit } from '@/lib/types';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

// ── Provider Response Types ──────────────────────────────────────────────────

type ElevenLabsSubscription = {
  character_count?: number;
  character_limit?: number;
  next_character_count_reset_unix?: number | null;
};

type DeepgramProjectsResponse = {
  projects?: Array<{ project_id?: string; name?: string }>;
};

type DeepgramBalancesResponse = {
  balances?: Array<{ amount?: number | string; units?: string }>;
};

type DeepgramProjectResult =
  | { ok: true; projectId: string; projectName?: string }
  | { ok: false; credit: ProviderCredit };

type DeepgramBalanceResult =
  | { ok: true; remaining: number; unit: string }
  | { ok: false; credit: ProviderCredit };

type RateLimitBucket = {
  remaining: number | null;
  limit: number | null;
  percent: number | null;
  summary: string | null;
};

// ── Shared Status & Error Helpers ────────────────────────────────────────────

function statusFromPercent(percent: number): CreditStatus {
  if (percent <= 10) return 'critical';
  if (percent <= 25) return 'low';
  return 'ok';
}

function unavailable(
  provider: ProviderCredit['provider'],
  label: string,
  detail: string,
): ProviderCredit {
  return {
    provider,
    label,
    status: 'unavailable',
    remaining: null,
    limit: null,
    unit: '',
    percentRemaining: null,
    detail,
  };
}

function formatResetDate(unixSeconds?: number | null): string | null {
  if (!unixSeconds) return null;
  return new Date(unixSeconds * 1000).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
  });
}

// ── Provider 1: ElevenLabs ───────────────────────────────────────────────────

async function getElevenLabsCredits(): Promise<ProviderCredit> {
  const apiKey = process.env.ELEVENLABS_API_KEY;
  if (!apiKey) {
    return unavailable('ElevenLabs', 'Voice credits', 'ELEVENLABS_API_KEY is not configured.');
  }

  const response = await fetch('https://api.elevenlabs.io/v1/user/subscription', {
    headers: { 'xi-api-key': apiKey },
    cache: 'no-store',
  });

  if (!response.ok) {
    throw new Error(`ElevenLabs returned ${response.status}`);
  }

  const data = (await response.json()) as ElevenLabsSubscription;
  const used = Number(data.character_count ?? 0);
  const limit = Number(data.character_limit ?? 0);

  if (!Number.isFinite(limit) || limit <= 0) {
    return unavailable('ElevenLabs', 'Voice credits', 'The subscription limit was not available.');
  }

  const remaining = Math.max(limit - used, 0);
  const percentRemaining = (remaining / limit) * 100;
  const resetDate = formatResetDate(data.next_character_count_reset_unix);

  return {
    provider: 'ElevenLabs',
    label: 'Voice credits',
    status: statusFromPercent(percentRemaining),
    remaining,
    limit,
    unit: 'characters',
    percentRemaining,
    detail: resetDate ? `Resets ${resetDate}` : undefined,
  };
}

// ── Provider 2: Deepgram ─────────────────────────────────────────────────────

async function resolveDeepgramProject(apiKey: string): Promise<DeepgramProjectResult> {
  const configuredProjectId = process.env.DEEPGRAM_PROJECT_ID;
  if (configuredProjectId) {
    return { ok: true, projectId: configuredProjectId };
  }

  const projectsResponse = await fetch('https://api.deepgram.com/v1/projects', {
    headers: { Authorization: `Token ${apiKey}` },
    cache: 'no-store',
  });

  if (projectsResponse.status === 403) {
    return {
      ok: false,
      credit: unavailable(
        'Deepgram',
        'Speech balance',
        'This API key is not permitted to list project billing data (HTTP 403). Transcription can still work normally.',
      ),
    };
  }

  if (!projectsResponse.ok) {
    throw new Error(`Deepgram projects returned ${projectsResponse.status}`);
  }

  const projects = (await projectsResponse.json()) as DeepgramProjectsResponse;
  const project = projects.projects?.[0];
  if (!project?.project_id) {
    return {
      ok: false,
      credit: unavailable('Deepgram', 'Speech balance', 'No Deepgram project was available.'),
    };
  }

  return { ok: true, projectId: project.project_id, projectName: project.name };
}

async function fetchDeepgramBalance(
  apiKey: string,
  projectId: string,
): Promise<DeepgramBalanceResult> {
  const balanceResponse = await fetch(
    `https://api.deepgram.com/v1/projects/${encodeURIComponent(projectId)}/balances`,
    {
      headers: { Authorization: `Token ${apiKey}` },
      cache: 'no-store',
    },
  );

  if (balanceResponse.status === 403) {
    return {
      ok: false,
      credit: unavailable(
        'Deepgram',
        'Speech balance',
        'This API key can use speech services but is not permitted to read project billing (HTTP 403). Use an account/key with billing access or check the Deepgram console.',
      ),
    };
  }

  if (!balanceResponse.ok) {
    throw new Error(`Deepgram balances returned ${balanceResponse.status}`);
  }

  const data = (await balanceResponse.json()) as DeepgramBalancesResponse;
  const balances = data.balances ?? [];
  const primaryUnit = balances.find((balance) => balance.units)?.units ?? 'credits';
  const matchingBalances = balances.filter(
    (balance) => (balance.units ?? primaryUnit) === primaryUnit,
  );
  const remaining = matchingBalances.reduce(
    (sum, balance) => sum + Number(balance.amount ?? 0),
    0,
  );

  if (!Number.isFinite(remaining)) {
    return {
      ok: false,
      credit: unavailable('Deepgram', 'Speech balance', 'The project balance was not available.'),
    };
  }

  return { ok: true, remaining, unit: primaryUnit };
}

function statusFromBalance(remaining: number): CreditStatus {
  const lowThreshold = Number(process.env.DEEPGRAM_LOW_BALANCE ?? 5);
  const criticalThreshold = Number(process.env.DEEPGRAM_CRITICAL_BALANCE ?? 1);

  if (remaining <= criticalThreshold) return 'critical';
  if (remaining <= lowThreshold) return 'low';
  return 'ok';
}

async function getDeepgramCredits(): Promise<ProviderCredit> {
  const apiKey = process.env.DEEPGRAM_API_KEY;
  if (!apiKey) {
    return unavailable('Deepgram', 'Speech balance', 'DEEPGRAM_API_KEY is not configured.');
  }

  const project = await resolveDeepgramProject(apiKey);
  if (!project.ok) return project.credit;

  const balance = await fetchDeepgramBalance(apiKey, project.projectId);
  if (!balance.ok) return balance.credit;

  return {
    provider: 'Deepgram',
    label: 'Speech balance',
    status: statusFromBalance(balance.remaining),
    remaining: balance.remaining,
    limit: null,
    unit: balance.unit,
    percentRemaining: null,
    detail: project.projectName,
  };
}

// ── Provider 3: Groq ─────────────────────────────────────────────────────────

function parseHeaderNumber(value: string | null): number | null {
  if (value === null) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function readRateLimitBucket(
  headers: Headers,
  remainingHeader: string,
  limitHeader: string,
  unitLabel: string,
): RateLimitBucket {
  const remaining = parseHeaderNumber(headers.get(remainingHeader));
  const limit = parseHeaderNumber(headers.get(limitHeader));

  let percent: number | null = null;
  if (remaining !== null && limit) {
    const computed = (remaining / limit) * 100;
    if (Number.isFinite(computed)) {
      percent = computed;
    }
  }

  let summary: string | null = null;
  if (remaining !== null && limit !== null) {
    summary = `${Math.round(remaining).toLocaleString()} ${unitLabel} left`;
  }

  return { remaining, limit, percent, summary };
}

async function getGroqLimits(): Promise<ProviderCredit> {
  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey) {
    return unavailable('Groq', 'Rate-limit headroom', 'GROQ_API_KEY is not configured.');
  }

  const response = await fetch('https://api.groq.com/openai/v1/models', {
    headers: { Authorization: `Bearer ${apiKey}` },
    cache: 'no-store',
  });

  if (!response.ok) {
    throw new Error(`Groq returned ${response.status}`);
  }

  const requests = readRateLimitBucket(
    response.headers,
    'x-ratelimit-remaining-requests',
    'x-ratelimit-limit-requests',
    'daily requests',
  );
  const tokens = readRateLimitBucket(
    response.headers,
    'x-ratelimit-remaining-tokens',
    'x-ratelimit-limit-tokens',
    'tokens/min',
  );

  const percentages: number[] = [];
  if (requests.percent !== null) percentages.push(requests.percent);
  if (tokens.percent !== null) percentages.push(tokens.percent);

  if (percentages.length === 0) {
    return unavailable(
      'Groq',
      'Rate-limit headroom',
      'Groq authenticated successfully, but the models endpoint did not return rate-limit headers. Exact limits remain available in the Groq console.',
    );
  }

  const percentRemaining = Math.min(...percentages);
  const detail = [requests.summary, tokens.summary].filter(Boolean).join(' · ');

  return {
    provider: 'Groq',
    label: 'Rate-limit headroom',
    status: statusFromPercent(percentRemaining),
    remaining: requests.remaining ?? tokens.remaining,
    limit: requests.limit ?? tokens.limit,
    unit: requests.remaining !== null ? 'daily requests' : 'tokens/min',
    percentRemaining,
    detail,
  };
}

// ── Route Handler (Fault-Isolated Parallel Execution) ────────────────────────

async function safeProvider(
  provider: ProviderCredit['provider'],
  label: string,
  loader: () => Promise<ProviderCredit>,
): Promise<ProviderCredit> {
  try {
    return await loader();
  } catch {
    return unavailable(provider, label, 'Usage data is temporarily unavailable.');
  }
}

export async function GET(request: Request) {
  const member = await requireMember(request, true);
  if (member instanceof Response) return member;
  const providers = await Promise.all([
    safeProvider('ElevenLabs', 'Voice credits', getElevenLabsCredits),
    safeProvider('Deepgram', 'Speech balance', getDeepgramCredits),
    safeProvider('Groq', 'Rate-limit headroom', getGroqLimits),
  ]);

  return NextResponse.json(
    { providers, checkedAt: new Date().toISOString() },
    { headers: { 'Cache-Control': 'no-store, max-age=0' } },
  );
}
