/**
 * SQLite Persistence Layer for Next.js API Routes (Node 26 built-in `node:sqlite`)
 *
 * Control Flow Map
 * ----------------
 * Server-verified private database
 *   -> open DatabaseSync in WAL mode (`busy_timeout=5000`, `foreign_keys=ON`)
 *   -> ensureMigrationsApplied() runs `../migrations/*.sql` idempotently via `schema_migrations`
 *   -> run typed query (`listPlansWithStats`, `getPlan`, `createRun`, `getRun`, `listRuns`)
 *   -> close DatabaseSync cleanly in `finally`
 *
 * Shares the exact SQLite schema & UTC ISO-8601 format with Python `db.py`.
 */

import 'server-only';
import type { Member } from './beta-db';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import type {
  Difficulty,
  ExperienceLevel,
  InterviewPlan,
  InterviewPlanSummary,
  InterviewRunRecord,
  InterviewScorecard,
  RunStatus,
  StageSummaryNote,
  TranscriptTurn,
} from './types';

// ── Path & Migration Resolution ──────────────────────────────────────────────

export function resolveRepoRoot(): string {
  const cwd = process.cwd();
  if (fs.existsSync(path.join(cwd, 'migrations', '001_initial_schema.sql'))) {
    return cwd;
  }
  const parent = path.resolve(cwd, '..');
  if (fs.existsSync(path.join(parent, 'migrations', '001_initial_schema.sql'))) {
    return parent;
  }
  return parent;
}

function ensureMigrationsApplied(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL
    );
  `);

  const appliedRows = db
    .prepare('SELECT version FROM schema_migrations')
    .all() as Array<{ version: string }>;
  const applied = new Set(appliedRows.map((row) => row.version));

  const migrationsDir = path.join(resolveRepoRoot(), 'migrations');
  if (!fs.existsSync(migrationsDir)) {
    return;
  }

  const sqlFiles = fs
    .readdirSync(migrationsDir)
    .filter((name) => name.endsWith('.sql'))
    .sort();

  const recordMigration = db.prepare(
    'INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (?, ?)',
  );

  for (const filename of sqlFiles) {
    if (applied.has(filename)) continue;
    const sqlScript = fs.readFileSync(path.join(migrationsDir, filename), 'utf-8');
    db.exec(sqlScript);
    db.exec('PRAGMA foreign_keys=ON;');
    recordMigration.run(filename, new Date().toISOString());
  }
}

function withDatabase<T>(member: Member, callback: (db: DatabaseSync) => T): T {
  if (!member?.dbPath) throw new Error('Private interview database required.');
  const targetPath = member.dbPath;
  const db = new DatabaseSync(targetPath, { timeout: 5000 });
  try {
    db.exec('PRAGMA journal_mode=WAL;');
    db.exec('PRAGMA busy_timeout=5000;');
    db.exec('PRAGMA foreign_keys=ON;');
    ensureMigrationsApplied(db);
    return callback(db);
  } finally {
    db.close();
  }
}

// ── Row Parsing Helpers ──────────────────────────────────────────────────────

type PlanWithStatsRow = {
  id: string;
  cache_key: string;
  role: string;
  experience_level: string;
  experience_summary: string;
  company: string | null;
  difficulty: string;
  recommended_rounds: number;
  plan_json: string;
  sources_json: string;
  created_at: string;
  expires_at: string;
  run_count: number | null;
  completed_count: number | null;
  best_overall_score: number | null;
  best_readiness_score: number | null;
  latest_score: number | null;
  has_resume_row: number | null;
};

type RunRow = {
  id: string;
  plan_id: string;
  difficulty: string;
  status: string;
  overall_score: number | null;
  readiness_score: number | null;
  scorecard_json: string | null;
  transcript_summary: string | null;
  transcript_json?: string | null;
  stage_summaries_json?: string | null;
  started_at: string;
  completed_at: string | null;
  llm_provider?: string | null;
  llm_model?: string | null;
  total_rounds?: number | null;
  rounds_completed?: number | null;
  focus_area?: string | null;
  rubric_version?: string | null;
};

function parseJsonSafe<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function toNumberOrNull(value: number | bigint | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

function parsePositiveInt(value: unknown, fallback = 1): number {
  const num = Number(value);
  return Number.isFinite(num) && num >= 1 ? Math.round(num) : fallback;
}

function parseTranscriptAndStageNotes(
  transcriptRaw: string | null | undefined,
  stageSummariesRaw: string | null | undefined,
): { transcript: TranscriptTurn[]; stageSummaries: StageSummaryNote[] } {
  const transcript: TranscriptTurn[] = [];
  const legacyStageNotes: StageSummaryNote[] = [];

  const rawTurns = parseJsonSafe<unknown[]>(transcriptRaw, []);
  if (Array.isArray(rawTurns)) {
    for (const item of rawTurns) {
      if (!item || typeof item !== 'object') continue;
      const entry = item as Record<string, unknown>;
      if (
        (entry.role === 'user' || entry.role === 'assistant') &&
        typeof entry.text === 'string' &&
        entry.text.trim()
      ) {
        transcript.push({
          role: entry.role,
          text: entry.text.trim(),
          timestamp: typeof entry.timestamp === 'string' ? entry.timestamp : '',
          round_index: parsePositiveInt(entry.round_index, 1),
          stage: typeof entry.stage === 'string' ? entry.stage : '',
          stage_title: typeof entry.stage_title === 'string' ? entry.stage_title : '',
        });
      } else if ('summary' in entry || 'stage' in entry) {
        legacyStageNotes.push({
          round_index: parsePositiveInt(entry.round_index, 1),
          round_title: typeof entry.round_title === 'string' ? entry.round_title : '',
          round_type: typeof entry.round_type === 'string' ? entry.round_type : '',
          stage_index: parsePositiveInt(entry.stage_index, 1),
          stage: typeof entry.stage === 'string' ? entry.stage : '',
          stage_title: typeof entry.stage_title === 'string' ? entry.stage_title : '',
          ended_by: typeof entry.ended_by === 'string' ? entry.ended_by : '',
          summary: typeof entry.summary === 'string' ? entry.summary : '',
        });
      }
    }
  }

  const stageSummaries: StageSummaryNote[] = [];
  const rawNotes = parseJsonSafe<unknown[]>(stageSummariesRaw, []);
  if (Array.isArray(rawNotes)) {
    for (const item of rawNotes) {
      if (!item || typeof item !== 'object') continue;
      const entry = item as Record<string, unknown>;
      stageSummaries.push({
        round_index: parsePositiveInt(entry.round_index, 1),
        round_title: typeof entry.round_title === 'string' ? entry.round_title : '',
        round_type: typeof entry.round_type === 'string' ? entry.round_type : '',
        stage_index: parsePositiveInt(entry.stage_index, 1),
        stage: typeof entry.stage === 'string' ? entry.stage : '',
        stage_title: typeof entry.stage_title === 'string' ? entry.stage_title : '',
        ended_by: typeof entry.ended_by === 'string' ? entry.ended_by : '',
        summary: typeof entry.summary === 'string' ? entry.summary : '',
      });
    }
  }

  return {
    transcript,
    stageSummaries: stageSummaries.length > 0 ? stageSummaries : legacyStageNotes,
  };
}

function mapRunRow(row: RunRow): InterviewRunRecord {
  const scorecard = parseJsonSafe<InterviewScorecard | null>(row.scorecard_json, null);
  const overallScore = toNumberOrNull(row.overall_score) ?? scorecard?.overall_score ?? null;
  const readinessScore = toNumberOrNull(row.readiness_score) ?? scorecard?.readiness_score ?? null;
  const totalRounds = Math.max(1, Math.min(4, Number(row.total_rounds ?? 1) || 1));
  const roundsCompleted = Math.max(0, Math.min(4, Number(row.rounds_completed ?? 0) || 0));
  const { transcript, stageSummaries } = parseTranscriptAndStageNotes(
    row.transcript_json,
    row.stage_summaries_json,
  );

  return {
    id: String(row.id),
    plan_id: String(row.plan_id),
    difficulty: String(row.difficulty) as Difficulty,
    status: String(row.status) as RunStatus,
    overall_score: overallScore,
    readiness_score: readinessScore,
    scorecard,
    transcript_summary: String(row.transcript_summary ?? ''),
    transcript,
    stage_summaries: stageSummaries,
    started_at: String(row.started_at),
    completed_at: row.completed_at ? String(row.completed_at) : null,
    llm_provider: row.llm_provider ? String(row.llm_provider) : null,
    llm_model: row.llm_model ? String(row.llm_model) : null,
    total_rounds: totalRounds,
    rounds_completed: roundsCompleted,
    focus_area: row.focus_area ? String(row.focus_area) : null,
    rubric_version: row.rubric_version ? String(row.rubric_version) : 'v1',
  };
}

// ── Plan Queries ─────────────────────────────────────────────────────────────

export function getPlan(member: Member, planId: string): InterviewPlan | null {
  return withDatabase(member, (db) => {
    const row = db
      .prepare('SELECT plan_json FROM interview_plans WHERE id = ?')
      .get(planId) as { plan_json: string } | undefined;

    if (!row?.plan_json) return null;
    return parseJsonSafe<InterviewPlan | null>(row.plan_json, null);
  });
}

export function listPlansWithStats(member: Member): InterviewPlanSummary[] {
  return withDatabase(member, (db) => {
    const rows = db
      .prepare(
        `
        SELECT
          p.id,
          p.cache_key,
          p.role,
          p.experience_level,
          p.experience_summary,
          p.company,
          p.difficulty,
          p.recommended_rounds,
          p.plan_json,
          p.sources_json,
          p.created_at,
          p.expires_at,
          COUNT(r.id) AS run_count,
          COALESCE(SUM(CASE WHEN r.status = 'completed' THEN 1 ELSE 0 END), 0) AS completed_count,
          MAX(CASE WHEN r.status = 'completed' THEN r.overall_score END) AS best_overall_score,
          MAX(CASE WHEN r.status = 'completed' THEN r.readiness_score END) AS best_readiness_score,
          (
            SELECT r2.overall_score
            FROM interview_runs r2
            WHERE r2.plan_id = p.id AND r2.status = 'completed'
            ORDER BY COALESCE(r2.completed_at, r2.started_at) DESC, r2.rowid DESC
            LIMIT 1
          ) AS latest_score,
          EXISTS(
            SELECT 1 FROM interview_resumes res WHERE res.plan_id = p.id
          ) AS has_resume_row
        FROM interview_plans p
        LEFT JOIN interview_runs r ON r.plan_id = p.id
        GROUP BY p.id
        ORDER BY p.created_at DESC, p.rowid DESC
        `,
      )
      .all() as PlanWithStatsRow[];

    const summaries: InterviewPlanSummary[] = [];

    for (const row of rows) {
      const plan = parseJsonSafe<InterviewPlan | null>(row.plan_json, null);
      if (!plan) continue;

      const sources = parseJsonSafe<string[]>(row.sources_json, plan.sources ?? []);
      const hasResume = Boolean(row.has_resume_row) || (plan.resume_highlights?.length ?? 0) > 0;

      summaries.push({
        id: String(row.id),
        cacheKey: String(row.cache_key),
        role: String(row.role),
        experienceLevel: String(row.experience_level) as ExperienceLevel,
        experienceSummary: String(row.experience_summary ?? ''),
        company: row.company ? String(row.company) : null,
        difficulty: String(row.difficulty) as Difficulty,
        recommendedRounds: Number(row.recommended_rounds),
        sources,
        createdAt: String(row.created_at),
        expiresAt: String(row.expires_at),
        hasResume,
        runCount: Number(row.run_count ?? 0),
        completedCount: Number(row.completed_count ?? 0),
        bestOverallScore: toNumberOrNull(row.best_overall_score),
        bestReadinessScore: toNumberOrNull(row.best_readiness_score),
        latestScore: toNumberOrNull(row.latest_score),
        plan,
      });
    }

    return summaries;
  });
}

// ── Run Queries & Mutations ──────────────────────────────────────────────────

export type CreateRunOptions = {
  llmProvider?: string | null;
  llmModel?: string | null;
  totalRounds?: number;
  focusArea?: string | null;
  rubricVersion?: string;
};

export function createRun(
  member: Member,
  planId: string,
  difficulty: Difficulty,
  runId?: string,
  options?: CreateRunOptions,
): InterviewRunRecord {
  const id = runId ?? randomUUID();
  const startedAt = new Date().toISOString();
  const llmProvider = options?.llmProvider?.trim().toLowerCase() || null;
  const llmModel = options?.llmModel?.trim() || null;
  const totalRounds = Math.max(1, Math.min(4, Math.round(options?.totalRounds ?? 1)));
  const focusArea = options?.focusArea?.trim().slice(0, 200) || null;
  const rubricVersion = options?.rubricVersion?.trim() || 'v2';

  return withDatabase(member, (db) => {
    db.prepare(
      `
      INSERT INTO interview_runs (
        id,
        plan_id,
        difficulty,
        status,
        transcript_summary,
        transcript_json,
        started_at,
        llm_provider,
        llm_model,
        total_rounds,
        rounds_completed,
        focus_area,
        stage_summaries_json,
        rubric_version
      ) VALUES (?, ?, ?, 'in_progress', '', '[]', ?, ?, ?, ?, 0, ?, '[]', ?)
      `,
    ).run(id, planId, difficulty, startedAt, llmProvider, llmModel, totalRounds, focusArea, rubricVersion);

    return {
      id,
      plan_id: planId,
      difficulty,
      status: 'in_progress',
      overall_score: null,
      readiness_score: null,
      scorecard: null,
      transcript_summary: '',
      started_at: startedAt,
      completed_at: null,
      llm_provider: llmProvider,
      llm_model: llmModel,
      total_rounds: totalRounds,
      rounds_completed: 0,
      focus_area: focusArea,
      rubric_version: rubricVersion,
    };
  });
}

export function getRun(member: Member, runId: string): InterviewRunRecord | null {
  return withDatabase(member, (db) => {
    const row = db
      .prepare('SELECT * FROM interview_runs WHERE id = ?')
      .get(runId) as RunRow | undefined;

    return row ? mapRunRow(row) : null;
  });
}

export function listRuns(member: Member, planId?: string): InterviewRunRecord[] {
  return withDatabase(member, (db) => {
    const rows = planId
      ? (db
          .prepare(
            `
            SELECT * FROM interview_runs
            WHERE plan_id = ?
            ORDER BY started_at DESC, rowid DESC
            `,
          )
          .all(planId) as RunRow[])
      : (db
          .prepare(
            `
            SELECT * FROM interview_runs
            ORDER BY started_at DESC, rowid DESC
            `,
          )
          .all() as RunRow[]);

    return rows.map(mapRunRow);
  });
}
