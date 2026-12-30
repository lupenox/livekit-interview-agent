/**
 * Interview Plans API Route (`GET /api/plans`, `POST /api/plans`)
 *
 * Control Flow Map
 * ----------------
 * GET /api/plans
 *   -> read saved plans + attempt/score stats from SQLite (`listPlansWithStats`)
 *   -> return `{ plans }` with `Cache-Control: no-store`
 *
 * POST /api/plans
 *   Step 1: Parse either `multipart/form-data` (optional `.pdf`/`.txt`/`.md` upload) or `application/json`
 *   Step 2: Validate role, experienceLevel, difficulty, and resume file constraints
 *   Step 3: Spawn `<repo>/.venv/bin/python -m research --stdin-json` with `cwd: <repo>`
 *           so root `.env` (`XAI_API_KEY`) is loaded in Python with zero duplicate secrets
 *   Step 4: Return `{ plan, cached }` (or crisp HTTP 400/500 `{ error }`)
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { NextResponse } from 'next/server';
import { problem, requireMember } from '@/lib/access';

import { takeQuota, type Member } from '@/lib/beta-db';
import { boundedBody } from '@/lib/bounded-body';
import { listPlansWithStats, resolveRepoRoot } from '@/lib/db';
import {
  DIFFICULTY_LEVELS,
  EXPERIENCE_LEVELS,
  type Difficulty,
  type ExperienceLevel,
  type ResearchPlanResponse,
} from '@/lib/types';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

// ── Constants & Validation Helpers ───────────────────────────────────────────

const MAX_RESUME_BYTES = 10 * 1024 * 1024; // 10 MiB
const ALLOWED_RESUME_EXTENSIONS = new Set(['.pdf', '.txt', '.md']);
const RESEARCH_TIMEOUT_MS = 120_000;

const VALID_DIFFICULTIES = new Set<string>(DIFFICULTY_LEVELS);
const VALID_EXPERIENCE_LEVELS = new Set<string>(EXPERIENCE_LEVELS.map((item) => item.value));

type ResearchCliInput = {
  role: string;
  experienceLevel: ExperienceLevel;
  experienceSummary: string;
  company: string | null;
  difficulty: Difficulty;
  resumeText: string | null;
  resumeFileBase64: string | null;
  resumeFilename: string | null;
  forceRefresh: boolean;
};

type ParseResult =
  | { ok: true; payload: ResearchCliInput }
  | { ok: false; error: string };

class ResearchProcessError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

function parseBooleanFlag(value: unknown): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    return normalized === 'true' || normalized === '1' || normalized === 'yes';
  }
  return false;
}

function validateResumeFilename(filename: string | null): string | null {
  if (!filename) return null;
  const ext = path.extname(filename).toLowerCase();
  if (!ALLOWED_RESUME_EXTENSIONS.has(ext)) {
    return `Unsupported resume format '${ext || filename}'. Please upload a .pdf, .txt, or .md file.`;
  }
  return null;
}

function buildValidatedPayload(fields: {
  role: unknown;
  experienceLevel: unknown;
  experienceSummary: unknown;
  company: unknown;
  difficulty: unknown;
  resumeText: unknown;
  resumeFileBase64: unknown;
  resumeFilename: unknown;
  forceRefresh: unknown;
}): ParseResult {
  const role = typeof fields.role === 'string' ? fields.role.trim() : '';
  if (!role) {
    return { ok: false, error: 'Target role is required to research an interview plan.' };
  }
  if (role.length > 160) {
    return { ok: false, error: 'Target role must be 160 characters or fewer.' };
  }

  const rawLevel =
    typeof fields.experienceLevel === 'string' && fields.experienceLevel.trim()
      ? fields.experienceLevel.trim().toLowerCase()
      : 'entry_level';
  if (!VALID_EXPERIENCE_LEVELS.has(rawLevel)) {
    return { ok: false, error: `Invalid experience level '${rawLevel}'.` };
  }

  const rawDifficulty =
    typeof fields.difficulty === 'string' && fields.difficulty.trim()
      ? fields.difficulty.trim().toLowerCase()
      : 'medium';
  if (!VALID_DIFFICULTIES.has(rawDifficulty)) {
    return { ok: false, error: `Invalid difficulty '${rawDifficulty}'.` };
  }

  const experienceSummary =
    typeof fields.experienceSummary === 'string' ? fields.experienceSummary.trim().slice(0, 500) : '';
  const company =
    typeof fields.company === 'string' && fields.company.trim()
      ? fields.company.trim().slice(0, 120)
      : null;
  const resumeText =
    typeof fields.resumeText === 'string' && fields.resumeText.trim()
      ? fields.resumeText.trim()
      : null;
  const resumeFileBase64 =
    typeof fields.resumeFileBase64 === 'string' && fields.resumeFileBase64.trim()
      ? fields.resumeFileBase64.trim()
      : null;
  const resumeFilename =
    typeof fields.resumeFilename === 'string' && fields.resumeFilename.trim()
      ? fields.resumeFilename.trim()
      : null;

  if (resumeFileBase64) {
    const filenameErr = validateResumeFilename(resumeFilename);
    if (filenameErr) return { ok: false, error: filenameErr };
  }

  return {
    ok: true,
    payload: {
      role,
      experienceLevel: rawLevel as ExperienceLevel,
      experienceSummary,
      company,
      difficulty: rawDifficulty as Difficulty,
      resumeText,
      resumeFileBase64,
      resumeFilename,
      forceRefresh: parseBooleanFlag(fields.forceRefresh),
    },
  };
}

async function parseRequestPayload(request: Request): Promise<ParseResult> {
  const contentType = (request.headers.get('content-type') ?? '').toLowerCase();

  if (contentType.includes('multipart/form-data')) {
    const formData = await request.formData();
    const uploaded = formData.get('resumeFile');

    let resumeFileBase64: string | null = null;
    let resumeFilename: string | null = null;

    if (uploaded instanceof File && uploaded.size > 0) {
      if (uploaded.size > MAX_RESUME_BYTES) {
        return { ok: false, error: 'Resume file is too large (max 10 MB).' };
      }
      const filenameErr = validateResumeFilename(uploaded.name);
      if (filenameErr) return { ok: false, error: filenameErr };

      const buffer = Buffer.from(await uploaded.arrayBuffer());
      resumeFileBase64 = buffer.toString('base64');
      resumeFilename = uploaded.name;
    }

    return buildValidatedPayload({
      role: formData.get('role'),
      experienceLevel: formData.get('experienceLevel') ?? formData.get('experience_level'),
      experienceSummary: formData.get('experienceSummary') ?? formData.get('experience_summary'),
      company: formData.get('company'),
      difficulty: formData.get('difficulty'),
      resumeText: formData.get('resumeText') ?? formData.get('resume_text'),
      resumeFileBase64,
      resumeFilename,
      forceRefresh: formData.get('forceRefresh') ?? formData.get('force_refresh'),
    });
  }

  let body: Record<string, unknown>;
  try {
    const parsed = (await request.json()) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, error: 'Request body must be a JSON object.' };
    }
    body = parsed as Record<string, unknown>;
  } catch {
    return { ok: false, error: 'Invalid JSON request body.' };
  }

  return buildValidatedPayload({
    role: body.role,
    experienceLevel: body.experienceLevel ?? body.experience_level,
    experienceSummary: body.experienceSummary ?? body.experience_summary,
    company: body.company,
    difficulty: body.difficulty,
    resumeText: body.resumeText ?? body.resume_text,
    resumeFileBase64: body.resumeFileBase64 ?? body.resume_file_base64,
    resumeFilename: body.resumeFilename ?? body.resume_filename,
    forceRefresh: body.forceRefresh ?? body.force_refresh,
  });
}

// ── Python Research Subprocess Bridge ────────────────────────────────────────

function classifyErrorStatus(message: string): number {
  const lower = message.toLowerCase();
  if (
    lower.includes('required') ||
    lower.includes('invalid ') ||
    lower.includes('unsupported ') ||
    lower.includes('could not extract') ||
    lower.includes('empty')
  ) {
    return 400;
  }
  return 500;
}

function extractStderrError(stderr: string): string {
  const trimmed = stderr.trim();
  if (!trimmed) return 'Interview plan research failed unexpectedly.';

  try {
    const parsed = JSON.parse(trimmed) as { error?: unknown };
    if (typeof parsed.error === 'string' && parsed.error.trim()) {
      return parsed.error.trim();
    }
  } catch {
    // Fall back to last non-empty stderr line if Python emitted plain text
  }

  const lines = trimmed.split('\n').map((line) => line.trim()).filter(Boolean);
  const lastLine = lines[lines.length - 1] ?? trimmed;
  try {
    const parsed = JSON.parse(lastLine) as { error?: unknown };
    if (typeof parsed.error === 'string' && parsed.error.trim()) {
      return parsed.error.trim();
    }
  } catch {
    // Plain text error line
  }
  return lastLine;
}

async function runPythonResearch(member: Member, payload: ResearchCliInput): Promise<ResearchPlanResponse> {
  const repoRoot = resolveRepoRoot();
  const pythonBin = path.join(repoRoot, '.venv', 'bin', 'python');

  if (!fs.existsSync(pythonBin)) {
    throw new ResearchProcessError(
      'Python virtual environment (.venv/bin/python) was not found at repository root.',
      500,
    );
  }

  return new Promise<ResearchPlanResponse>((resolve, reject) => {
    const child = spawn(pythonBin, [
      '-m', 'research', '--stdin-json', '--db-path', member.dbPath, '--no-stage-export',
    ], {
      cwd: repoRoot,
      env: {
        NODE_ENV: process.env.NODE_ENV, PATH: process.env.PATH, HOME: process.env.HOME, LANG: process.env.LANG,
        XAI_API_KEY: process.env.XAI_API_KEY, GROK_API_KEY: process.env.GROK_API_KEY,
        GROK_MODEL: process.env.GROK_MODEL, XAI_MODEL: process.env.XAI_MODEL,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGTERM');
      reject(
        new ResearchProcessError(
          'Interview research timed out while waiting for Grok web search. Please try again.',
          504,
        ),
      );
    }, RESEARCH_TIMEOUT_MS);

    child.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk));

    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new ResearchProcessError(`Failed to launch research engine: ${error.message}`, 500));
    });

    child.on('close', (exitCode) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);

      const stdout = Buffer.concat(stdoutChunks).toString('utf-8').trim();
      const stderr = Buffer.concat(stderrChunks).toString('utf-8').trim();

      if (exitCode !== 0) {
        const message = extractStderrError(stderr);
        reject(new ResearchProcessError(message, classifyErrorStatus(message)));
        return;
      }

      try {
        const parsed = JSON.parse(stdout) as ResearchPlanResponse;
        if (!parsed || typeof parsed !== 'object' || !parsed.plan) {
          reject(new ResearchProcessError('Research engine returned an incomplete plan payload.', 500));
          return;
        }
        resolve({ plan: parsed.plan, cached: Boolean(parsed.cached) });
      } catch {
        reject(new ResearchProcessError('Research engine returned malformed JSON output.', 500));
      }
    });

    child.stdin.on('error', () => { /* handled by child close/error */ });
    child.stdin.write(JSON.stringify(payload));
    child.stdin.end();
  });
}

// ── Route Handlers ───────────────────────────────────────────────────────────

export async function GET(request: Request) {
  const member = await requireMember(request);
  if (member instanceof Response) return member;
  try {
    const plans = listPlansWithStats(member);
    return NextResponse.json(
      { plans },
      { headers: { 'Cache-Control': 'no-store, max-age=0' } },
    );
  } catch {
    return NextResponse.json(
      { error: 'Unable to load saved interview plans.' },
      { status: 500, headers: { 'Cache-Control': 'no-store' } },
    );
  }
}

export async function POST(request: Request) {
  const member = await requireMember(request);
  if (member instanceof Response) return member;
  try {
    const bounded = await boundedBody(request, 15 * 1024 * 1024);
    if (!bounded) return problem(413, 'Upload too large.');
    const parsed = await parseRequestPayload(bounded);
    if (!parsed.ok) {
      return NextResponse.json(
        { error: parsed.error },
        { status: 400, headers: { 'Cache-Control': 'no-store' } },
      );
    }

    if ((parsed.payload.resumeText?.length ?? 0) > 100_000 ||
        (parsed.payload.resumeFileBase64?.length ?? 0) > 4 * Math.ceil(MAX_RESUME_BYTES / 3)) {
      return problem(413, 'Resume is too large.');
    }
    if (!takeQuota(member, 'research')) return problem(429, 'Hourly research limit reached.');
    const result = await runPythonResearch(member, parsed.payload);
    return NextResponse.json(result, {
      status: 200,
      headers: { 'Cache-Control': 'no-store' },
    });
  } catch (error) {
    if (error instanceof ResearchProcessError) {
      return NextResponse.json(
        { error: 'Unable to research this plan. Check the input or try again later.' },
        { status: error.status, headers: { 'Cache-Control': 'no-store' } },
      );
    }

    return NextResponse.json(
      { error: 'Unable to research the interview plan right now.' },
      { status: 500, headers: { 'Cache-Control': 'no-store' } },
    );
  }
}
