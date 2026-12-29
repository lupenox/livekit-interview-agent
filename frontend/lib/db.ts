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
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  CATEGORY_SCORE_META,
  DIFFICULTY_LEVELS,
  DIFFICULTY_META,
  EXPERIENCE_LEVELS,
  type CategoryScoreKey,
  type CategoryScores,
  type ConcreteRoundBucket,
  type Difficulty,
  type ExperienceLevel,
  type HistoryExportBundle,
  type HistoryImportResult,
  type InterviewPlan,
  type InterviewPlanSummary,
  type InterviewRound,
  type InterviewRunRecord,
  type InterviewScorecard,
  type InterviewStage,
  type LeaderboardEntry,
  type LeaderboardPeriod,
  type LeaderboardResponse,
  type PersonalBestBucketRecord,
  type RoundBucket,
  type RunStatus,
  type ScoreSliceBreakdown,
  type StageSummaryNote,
  type StatsDashboardData,
  type StatsTrendPoint,
  type TranscriptTurn,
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

// ── Per-Member Local Settings ────────────────────────────────────────────────

export function getLocalSetting(member: Member, key: string): string | null {
  return withDatabase(member, (db) => {
    const row = db
      .prepare('SELECT value FROM local_settings WHERE key = ?')
      .get(key) as { value: string } | undefined;
    return row ? String(row.value) : null;
  });
}

export function setLocalSetting(member: Member, key: string, value: string): void {
  const now = new Date().toISOString();
  withDatabase(member, (db) => {
    db.prepare(
      `
      INSERT INTO local_settings (key, value, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET
        value = excluded.value,
        updated_at = excluded.updated_at
      `,
    ).run(key, value, now);
  });
}

export function deleteLocalSetting(member: Member, key: string): void {
  withDatabase(member, (db) => {
    db.prepare('DELETE FROM local_settings WHERE key = ?').run(key);
  });
}

// ── Phase 5 Private Leaderboard & Personal Bests ─────────────────────────────
// TODO(community-leaderboard): To ship an opt-in cross-member community board later,
// migrate from single-host per-member SQLite to a managed database with explicit user
// opt-in consent, server-verified aggregate score publishing, and zero audio/transcripts.

type LeaderboardQueryRow = {
  id: string;
  difficulty: string;
  overall_score: number | null;
  readiness_score: number | null;
  total_rounds: number | null;
  rounds_completed: number | null;
  rubric_version: string | null;
  started_at: string;
  completed_at: string | null;
  plan_role: string;
  plan_company: string | null;
  plan_experience_level: string;
};

function classifyRoundBucket(rounds: number): ConcreteRoundBucket {
  if (rounds >= 4) return 'gauntlet_4';
  if (rounds <= 1) return 'sprint_1';
  return 'loop_2_3';
}

function buildEntryBadges(
  difficulty: Difficulty,
  roundBucket: ConcreteRoundBucket,
  overallScore: number,
): string[] {
  const badges: string[] = [];
  if (difficulty === 'grill_me' && overallScore >= 60) badges.push('Survived Grill Me');
  if (roundBucket === 'gauntlet_4') badges.push('4-Round Gauntlet');
  if (roundBucket === 'sprint_1') badges.push('1-Round Sprint');
  if (overallScore >= 90) badges.push('90+ High Bar');
  return badges;
}

function pickBestEntry(entries: LeaderboardEntry[]): LeaderboardEntry | null {
  if (entries.length === 0) return null;
  return entries.reduce((best, candidate) => {
    if (candidate.overallScore !== best.overallScore) {
      return candidate.overallScore > best.overallScore ? candidate : best;
    }
    if (candidate.readinessScore !== best.readinessScore) {
      return candidate.readinessScore > best.readinessScore ? candidate : best;
    }
    return candidate.completedAt > best.completedAt ? candidate : best;
  });
}

export type LeaderboardFilters = {
  period?: LeaderboardPeriod;
  difficulty?: Difficulty | 'all';
  experienceLevel?: ExperienceLevel | 'all';
  roundBucket?: RoundBucket;
};

export function getPrivateLeaderboard(
  member: Member,
  filters: LeaderboardFilters = {},
): LeaderboardResponse {
  const period: LeaderboardPeriod = filters.period === 'weekly' ? 'weekly' : 'all_time';
  const roundBucket: RoundBucket =
    filters.roundBucket === 'sprint_1' ||
    filters.roundBucket === 'loop_2_3' ||
    filters.roundBucket === 'gauntlet_4'
      ? filters.roundBucket
      : 'all';
  const difficultyFilter =
    filters.difficulty && filters.difficulty !== 'all' ? filters.difficulty : null;
  const levelFilter =
    filters.experienceLevel && filters.experienceLevel !== 'all' ? filters.experienceLevel : null;

  return withDatabase(member, (db) => {
    // Privacy guardrail: query ONLY aggregate score metadata; never select audio or transcripts.
    const rows = db
      .prepare(
        `
        SELECT
          r.id,
          r.difficulty,
          r.overall_score,
          r.readiness_score,
          r.total_rounds,
          r.rounds_completed,
          r.rubric_version,
          r.started_at,
          r.completed_at,
          p.role AS plan_role,
          p.company AS plan_company,
          p.experience_level AS plan_experience_level
        FROM interview_runs r
        JOIN interview_plans p ON p.id = r.plan_id
        WHERE r.status = 'completed'
          AND r.overall_score IS NOT NULL
        ORDER BY r.overall_score DESC, COALESCE(r.readiness_score, 0) DESC,
                 COALESCE(r.completed_at, r.started_at) DESC
        `,
      )
      .all() as LeaderboardQueryRow[];

    const aliasRow = db
      .prepare('SELECT value FROM local_settings WHERE key = ?')
      .get('display_alias') as { value: string } | undefined;
    const displayAlias = aliasRow?.value?.trim() || 'You';

    const activeDays = new Set<string>();
    const allEntries: LeaderboardEntry[] = [];

    for (const row of rows) {
      const overallScore = clampScoreInt(row.overall_score);
      const readinessScore = clampScoreInt(row.readiness_score ?? row.overall_score);
      const difficulty = (
        VALID_DIFFICULTIES.has(row.difficulty) ? row.difficulty : 'medium'
      ) as Difficulty;
      const experienceLevel = (
        VALID_EXPERIENCE_LEVELS.has(row.plan_experience_level)
          ? row.plan_experience_level
          : 'entry_level'
      ) as ExperienceLevel;
      const roundCount = Math.max(
        1,
        Math.min(
          4,
          Number(row.rounds_completed && row.rounds_completed > 0 ? row.rounds_completed : row.total_rounds ?? 1) || 1,
        ),
      );
      const bucket = classifyRoundBucket(roundCount);
      const completedAt = String(row.completed_at ?? row.started_at);
      const dayKey = utcDateKey(completedAt);
      if (dayKey) activeDays.add(dayKey);

      allEntries.push({
        rank: 0,
        runId: String(row.id),
        alias: displayAlias,
        role: String(row.plan_role),
        company: row.plan_company ? String(row.plan_company) : null,
        difficulty,
        experienceLevel,
        roundCount,
        roundBucket: bucket,
        overallScore,
        readinessScore,
        rubricVersion: String(row.rubric_version || 'v1'),
        completedAt,
        badges: buildEntryBadges(difficulty, bucket, overallScore),
      });
    }

    const streaks = computeStudyStreaks(activeDays);
    const bucketRecords = new Map<string, PersonalBestBucketRecord>();
    for (const entry of allEntries) {
      const key = `${entry.difficulty}:${entry.experienceLevel}:${entry.roundBucket}`;
      const existing = bucketRecords.get(key);
      if (existing) {
        existing.bestOverall = Math.max(existing.bestOverall, entry.overallScore);
        existing.bestReadiness = Math.max(existing.bestReadiness, entry.readinessScore);
        existing.attempts += 1;
      } else {
        bucketRecords.set(key, {
          difficulty: entry.difficulty,
          experienceLevel: entry.experienceLevel,
          roundBucket: entry.roundBucket,
          bestOverall: entry.overallScore,
          bestReadiness: entry.readinessScore,
          attempts: 1,
        });
      }
    }

    const personalBests = {
      highestOverall: pickBestEntry(allEntries),
      bestGrillMe: pickBestEntry(allEntries.filter((e) => e.difficulty === 'grill_me')),
      bestFourRoundGauntlet: pickBestEntry(
        allEntries.filter((e) => e.roundBucket === 'gauntlet_4'),
      ),
      bestOneRoundSprint: pickBestEntry(allEntries.filter((e) => e.roundBucket === 'sprint_1')),
      longestStreakDays: streaks.longest,
      byBucket: Array.from(bucketRecords.values()).sort(
        (a, b) => b.bestOverall - a.bestOverall || b.attempts - a.attempts,
      ),
    };

    const weekCutoffMs = Date.now() - 7 * 86_400_000;
    const filtered = allEntries
      .filter((entry) => {
        if (period === 'weekly') {
          const ts = Date.parse(entry.completedAt);
          if (!Number.isFinite(ts) || ts < weekCutoffMs) return false;
        }
        if (roundBucket !== 'all' && entry.roundBucket !== roundBucket) return false;
        if (difficultyFilter && entry.difficulty !== difficultyFilter) return false;
        if (levelFilter && entry.experienceLevel !== levelFilter) return false;
        return true;
      })
      .map((entry, idx) => ({ ...entry, rank: idx + 1 }));

    return {
      scope: 'private_local',
      period,
      roundBucket,
      displayAlias,
      personalBests,
      entries: filtered,
      communitySyncAvailable: false,
    };
  });
}

// ── Phase 4 Stats Dashboard Queries ──────────────────────────────────────────

type JoinedRunRow = RunRow & {
  plan_role: string;
  plan_company: string | null;
  plan_experience_level: string;
};

function utcDateKey(iso: string): string | null {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toISOString().slice(0, 10);
}

function computeStudyStreaks(dayKeys: Set<string>): { current: number; longest: number } {
  if (dayKeys.size === 0) return { current: 0, longest: 0 };

  const sortedDays = Array.from(dayKeys).sort();
  let longest = 1;
  let running = 1;

  for (let i = 1; i < sortedDays.length; i += 1) {
    const prev = Date.parse(`${sortedDays[i - 1]}T00:00:00.000Z`);
    const curr = Date.parse(`${sortedDays[i]}T00:00:00.000Z`);
    if (curr - prev === 86_400_000) {
      running += 1;
      if (running > longest) longest = running;
    } else {
      running = 1;
    }
  }

  // Current streak counts backward from today (or yesterday if not practiced today yet)
  const todayUtc = new Date();
  const todayStr = todayUtc.toISOString().slice(0, 10);
  const yesterdayStr = new Date(todayUtc.getTime() - 86_400_000).toISOString().slice(0, 10);

  let anchorMs: number | null = null;
  if (dayKeys.has(todayStr)) {
    anchorMs = Date.parse(`${todayStr}T00:00:00.000Z`);
  } else if (dayKeys.has(yesterdayStr)) {
    anchorMs = Date.parse(`${yesterdayStr}T00:00:00.000Z`);
  }

  let current = 0;
  while (anchorMs !== null) {
    const key = new Date(anchorMs).toISOString().slice(0, 10);
    if (!dayKeys.has(key)) break;
    current += 1;
    anchorMs -= 86_400_000;
  }

  return { current, longest };
}

function roundAvg(sum: number, count: number): number | null {
  return count > 0 ? Math.round(sum / count) : null;
}

export function getStatsDashboard(member: Member): StatsDashboardData {
  return withDatabase(member, (db) => {
    const rows = db
      .prepare(
        `
        SELECT
          r.*,
          p.role AS plan_role,
          p.company AS plan_company,
          p.experience_level AS plan_experience_level
        FROM interview_runs r
        JOIN interview_plans p ON p.id = r.plan_id
        ORDER BY COALESCE(r.completed_at, r.started_at) ASC, r.rowid ASC
        `,
      )
      .all() as JoinedRunRow[];

    const nowMs = Date.now();
    const weekAgoMs = nowMs - 7 * 86_400_000;

    let completedSessions = 0;
    let sessionsThisWeek = 0;
    let roundsCompleted = 0;
    let totalOverall = 0;
    let totalReadiness = 0;
    let scoredCount = 0;

    const activeDays = new Set<string>();
    const trend: StatsTrendPoint[] = [];

    const categoryTotals: Record<CategoryScoreKey, { sum: number; count: number }> = {
      technical_depth: { sum: 0, count: 0 },
      ai_system_design: { sum: 0, count: 0 },
      communication_structure: { sum: 0, count: 0 },
      debugging_problem_solving: { sum: 0, count: 0 },
      ownership_impact: { sum: 0, count: 0 },
    };

    const areaCounts = new Map<string, { label: string; count: number }>();

    const diffAgg = new Map<
      Difficulty,
      { count: number; sumOverall: number; sumReadiness: number; best: number | null }
    >();
    for (const d of DIFFICULTY_LEVELS) {
      diffAgg.set(d, { count: 0, sumOverall: 0, sumReadiness: 0, best: null });
    }

    const levelAgg = new Map<
      ExperienceLevel,
      { count: number; sumOverall: number; sumReadiness: number; best: number | null }
    >();
    for (const item of EXPERIENCE_LEVELS) {
      levelAgg.set(item.value, { count: 0, sumOverall: 0, sumReadiness: 0, best: null });
    }

    for (const row of rows) {
      const run = mapRunRow(row);
      if (run.status !== 'completed') continue;

      completedSessions += 1;
      const effectiveRounds =
        run.rounds_completed && run.rounds_completed > 0
          ? run.rounds_completed
          : Math.max(1, run.total_rounds ?? 1);
      roundsCompleted += effectiveRounds;

      const timestamp = run.completed_at ?? run.started_at;
      const tsMs = Date.parse(timestamp);
      if (Number.isFinite(tsMs) && tsMs >= weekAgoMs) {
        sessionsThisWeek += 1;
      }
      const dayKey = utcDateKey(timestamp);
      if (dayKey) activeDays.add(dayKey);

      const overall = run.scorecard?.overall_score ?? run.overall_score;
      const readiness = run.scorecard?.readiness_score ?? run.readiness_score;
      const expLevel = String(row.plan_experience_level) as ExperienceLevel;

      if (overall !== null && readiness !== null) {
        scoredCount += 1;
        totalOverall += overall;
        totalReadiness += readiness;

        trend.push({
          runId: run.id,
          planId: run.plan_id,
          date: timestamp,
          role: String(row.plan_role),
          company: row.plan_company ? String(row.plan_company) : null,
          difficulty: run.difficulty,
          experienceLevel: expLevel,
          overallScore: Math.round(overall),
          readinessScore: Math.round(readiness),
        });

        const diffBucket = diffAgg.get(run.difficulty);
        if (diffBucket) {
          diffBucket.count += 1;
          diffBucket.sumOverall += overall;
          diffBucket.sumReadiness += readiness;
          diffBucket.best = diffBucket.best === null ? overall : Math.max(diffBucket.best, overall);
        }

        const levelBucket = levelAgg.get(expLevel);
        if (levelBucket) {
          levelBucket.count += 1;
          levelBucket.sumOverall += overall;
          levelBucket.sumReadiness += readiness;
          levelBucket.best =
            levelBucket.best === null ? overall : Math.max(levelBucket.best, overall);
        }
      }

      const cats = run.scorecard?.category_scores;
      if (cats) {
        for (const meta of CATEGORY_SCORE_META) {
          const val = cats[meta.key];
          if (typeof val === 'number' && Number.isFinite(val)) {
            categoryTotals[meta.key].sum += val;
            categoryTotals[meta.key].count += 1;
          }
        }
      }

      for (const area of run.scorecard?.areas_to_improve ?? []) {
        const cleaned = area.trim();
        if (!cleaned) continue;
        const normalized = cleaned.toLowerCase().replace(/\s+/g, ' ');
        const existing = areaCounts.get(normalized);
        if (existing) {
          existing.count += 1;
        } else {
          areaCounts.set(normalized, { label: cleaned, count: 1 });
        }
      }
    }

    const streaks = computeStudyStreaks(activeDays);

    const categoryAverages = CATEGORY_SCORE_META.filter(
      (meta) => categoryTotals[meta.key].count > 0,
    )
      .map((meta) => ({
        key: meta.key,
        label: meta.label,
        averageScore: Math.round(categoryTotals[meta.key].sum / categoryTotals[meta.key].count),
        sampleCount: categoryTotals[meta.key].count,
      }))
      .sort((a, b) => a.averageScore - b.averageScore);

    const recurringAreas = Array.from(areaCounts.values())
      .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label))
      .slice(0, 8)
      .map((item) => ({ area: item.label, count: item.count }));

    const byDifficulty: ScoreSliceBreakdown<Difficulty>[] = DIFFICULTY_LEVELS.map((d) => {
      const bucket = diffAgg.get(d)!;
      return {
        key: d,
        label: DIFFICULTY_META[d].label,
        count: bucket.count,
        avgOverall: roundAvg(bucket.sumOverall, bucket.count),
        avgReadiness: roundAvg(bucket.sumReadiness, bucket.count),
        bestOverall: bucket.best === null ? null : Math.round(bucket.best),
      };
    });

    const byExperienceLevel: ScoreSliceBreakdown<ExperienceLevel>[] = EXPERIENCE_LEVELS.map(
      (item) => {
        const bucket = levelAgg.get(item.value)!;
        return {
          key: item.value,
          label: item.label,
          count: bucket.count,
          avgOverall: roundAvg(bucket.sumOverall, bucket.count),
          avgReadiness: roundAvg(bucket.sumReadiness, bucket.count),
          bestOverall: bucket.best === null ? null : Math.round(bucket.best),
        };
      },
    );

    return {
      totalSessions: rows.length,
      completedSessions,
      sessionsThisWeek,
      roundsCompleted,
      currentStreakDays: streaks.current,
      longestStreakDays: streaks.longest,
      averageOverallScore: roundAvg(totalOverall, scoredCount),
      averageReadinessScore: roundAvg(totalReadiness, scoredCount),
      trend,
      categoryAverages,
      recurringAreas,
      byDifficulty,
      byExperienceLevel,
    };
  });
}

// ── Per-Member History JSON Export & Validated Import ────────────────────────

const VALID_DIFFICULTIES = new Set<string>(DIFFICULTY_LEVELS);
const VALID_EXPERIENCE_LEVELS = new Set<string>(EXPERIENCE_LEVELS.map((item) => item.value));
const VALID_RUN_STATUSES = new Set<string>(['in_progress', 'completed', 'abandoned']);
const VALID_ROUNDS = new Set<string>([
  'round_1_intro',
  'round_2_technical',
  'round_3_system_design',
  'round_4_behavioral',
]);
const VALID_STAGES = new Set<string>([
  'self_introduction',
  'past_experience',
  'ml_fundamentals',
  'ai_system_design',
  'behavioral_deep_dive',
  'scoring_feedback',
  'completed',
]);

const MAX_IMPORT_PLANS = 200;
const MAX_IMPORT_RUNS = 1000;

export class HistoryImportError extends Error {}

function cleanStringArray(value: unknown, maxItems = 40, maxLen = 500): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item === 'string' && item.trim()) {
      out.push(item.trim().slice(0, maxLen));
      if (out.length >= maxItems) break;
    }
  }
  return out;
}

function clampScoreInt(value: unknown): number {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  return Math.max(0, Math.min(100, Math.round(num)));
}

function sanitizeIso(value: unknown, fallback: string): string {
  if (typeof value === 'string' && value.trim()) {
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime())) {
      return parsed.toISOString();
    }
  }
  return fallback;
}

function computePlanCacheKey(
  role: string,
  level: ExperienceLevel,
  summary: string,
  company: string | null,
  hasResume: boolean,
): string {
  const norm = (val: string | null) => (val ? val.trim().toLowerCase().replace(/\s+/g, ' ') : '');
  const canonical = JSON.stringify({
    company: norm(company),
    experience_level: norm(level),
    experience_summary: norm(summary),
    resume: hasResume ? 'present' : 'none',
    role: norm(role),
  });
  return createHash('sha256').update(canonical, 'utf-8').digest('hex');
}

function sanitizeScorecard(raw: unknown): InterviewScorecard | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  let categoryScores: CategoryScores | null = null;
  if (obj.category_scores && typeof obj.category_scores === 'object' && !Array.isArray(obj.category_scores)) {
    const rawCats = obj.category_scores as Record<string, unknown>;
    const parsed: Partial<CategoryScores> = {};
    let complete = true;
    for (const meta of CATEGORY_SCORE_META) {
      if (rawCats[meta.key] === undefined || rawCats[meta.key] === null) {
        complete = false;
        break;
      }
      parsed[meta.key] = clampScoreInt(rawCats[meta.key]);
    }
    if (complete) {
      categoryScores = parsed as CategoryScores;
    }
  }

  return {
    overall_score: clampScoreInt(obj.overall_score),
    readiness_score: clampScoreInt(obj.readiness_score),
    category_scores: categoryScores,
    strengths: cleanStringArray(obj.strengths, 20, 400),
    areas_to_improve: cleanStringArray(obj.areas_to_improve, 20, 400),
    next_steps: cleanStringArray(obj.next_steps, 20, 400),
  };
}

export function exportMemberHistory(member: Member): HistoryExportBundle {
  return withDatabase(member, (db) => {
    const planRows = db
      .prepare('SELECT plan_json FROM interview_plans ORDER BY created_at DESC, rowid DESC')
      .all() as Array<{ plan_json: string }>;
    const plans: InterviewPlan[] = [];
    for (const row of planRows) {
      const parsed = parseJsonSafe<InterviewPlan | null>(row.plan_json, null);
      if (parsed) plans.push(parsed);
    }

    const runRows = db
      .prepare('SELECT * FROM interview_runs ORDER BY started_at DESC, rowid DESC')
      .all() as RunRow[];
    const runs = runRows.map(mapRunRow);

    const aliasRow = db
      .prepare('SELECT value FROM local_settings WHERE key = ?')
      .get('display_alias') as { value: string } | undefined;

    return {
      schemaVersion: 1,
      exportedAt: new Date().toISOString(),
      settings: {
        displayAlias: aliasRow ? String(aliasRow.value) : null,
      },
      plans,
      runs,
    };
  });
}

/**
 * Validate and import a JSON history bundle strictly into `member.dbPath`.
 * Always allocates brand-new server UUIDs for imported plans and runs so imports
 * can never overwrite existing rows or reference another member's identifiers.
 */
export function importMemberHistory(member: Member, raw: unknown): HistoryImportResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new HistoryImportError('Import payload must be a JSON object.');
  }
  const bundle = raw as Record<string, unknown>;
  if (bundle.schemaVersion !== undefined && bundle.schemaVersion !== 1) {
    throw new HistoryImportError('Unsupported export schemaVersion (expected 1).');
  }
  if (!Array.isArray(bundle.plans) || !Array.isArray(bundle.runs)) {
    throw new HistoryImportError('Import payload must include "plans" and "runs" arrays.');
  }
  if (bundle.plans.length > MAX_IMPORT_PLANS) {
    throw new HistoryImportError(`Import exceeds maximum of ${MAX_IMPORT_PLANS} plans.`);
  }
  if (bundle.runs.length > MAX_IMPORT_RUNS) {
    throw new HistoryImportError(`Import exceeds maximum of ${MAX_IMPORT_RUNS} runs.`);
  }

  const nowIso = new Date().toISOString();
  const defaultExpiry = new Date(Date.now() + 14 * 86_400_000).toISOString();
  const planIdMap = new Map<string, string>();
  const sanitizedPlans: InterviewPlan[] = [];

  for (const item of bundle.plans) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new HistoryImportError('Invalid plan entry in import file.');
    }
    const rawPlan = item as Record<string, unknown>;
    const role = typeof rawPlan.role === 'string' ? rawPlan.role.trim().slice(0, 160) : '';
    if (!role) {
      throw new HistoryImportError('Every imported plan must include a non-empty role.');
    }
    const rawLevel =
      typeof rawPlan.experience_level === 'string'
        ? rawPlan.experience_level.trim().toLowerCase()
        : 'entry_level';
    const experienceLevel = (
      VALID_EXPERIENCE_LEVELS.has(rawLevel) ? rawLevel : 'entry_level'
    ) as ExperienceLevel;
    const rawDiff =
      typeof rawPlan.difficulty === 'string'
        ? rawPlan.difficulty.trim().toLowerCase()
        : 'medium';
    const difficulty = (VALID_DIFFICULTIES.has(rawDiff) ? rawDiff : 'medium') as Difficulty;
    const experienceSummary =
      typeof rawPlan.experience_summary === 'string'
        ? rawPlan.experience_summary.trim().slice(0, 500)
        : '';
    const company =
      typeof rawPlan.company === 'string' && rawPlan.company.trim()
        ? rawPlan.company.trim().slice(0, 120)
        : null;

    if (!Array.isArray(rawPlan.rounds) || rawPlan.rounds.length === 0) {
      throw new HistoryImportError(`Imported plan '${role}' must contain at least one round.`);
    }

    const rounds = rawPlan.rounds.slice(0, 4).map((rawRound, rIdx) => {
      if (!rawRound || typeof rawRound !== 'object' || Array.isArray(rawRound)) {
        throw new HistoryImportError('Invalid round entry inside imported plan.');
      }
      const rObj = rawRound as Record<string, unknown>;
      const rType =
        typeof rObj.round_type === 'string' && VALID_ROUNDS.has(rObj.round_type)
          ? (rObj.round_type as InterviewRound)
          : ('round_1_intro' as InterviewRound);
      const rawStages = Array.isArray(rObj.stages) ? rObj.stages : [];
      if (rawStages.length === 0) {
        throw new HistoryImportError('Each imported round must include at least one stage.');
      }
      const stages = rawStages.slice(0, 6).map((rawStage, sIdx) => {
        if (!rawStage || typeof rawStage !== 'object' || Array.isArray(rawStage)) {
          throw new HistoryImportError('Invalid stage entry inside imported plan.');
        }
        const sObj = rawStage as Record<string, unknown>;
        const stageType =
          typeof sObj.stage === 'string' && VALID_STAGES.has(sObj.stage)
            ? (sObj.stage as InterviewStage)
            : ('self_introduction' as InterviewStage);
        const rawDuration = Number(sObj.duration_seconds ?? 120);
        const durationSeconds = Number.isFinite(rawDuration)
          ? Math.max(30, Math.min(900, Math.round(rawDuration)))
          : 120;
        return {
          stage: stageType,
          title:
            typeof sObj.title === 'string' && sObj.title.trim()
              ? sObj.title.trim().slice(0, 140)
              : `Stage ${sIdx + 1}`,
          duration_seconds: durationSeconds,
          focus_topics: cleanStringArray(sObj.focus_topics, 12, 160),
          sample_questions: cleanStringArray(sObj.sample_questions, 10, 400),
          evaluation_criteria: cleanStringArray(sObj.evaluation_criteria, 10, 300),
        };
      });

      return {
        round_type: rType,
        title:
          typeof rObj.title === 'string' && rObj.title.trim()
            ? rObj.title.trim().slice(0, 140)
            : `Round ${rIdx + 1}`,
        rationale:
          typeof rObj.rationale === 'string' ? rObj.rationale.trim().slice(0, 400) : '',
        stages,
      };
    });

    const newPlanId = randomUUID();
    if (typeof rawPlan.id === 'string' && rawPlan.id.trim()) {
      planIdMap.set(rawPlan.id.trim(), newPlanId);
    }

    const resumeHighlights = cleanStringArray(rawPlan.resume_highlights, 15, 300);
    const resumeQuestions = cleanStringArray(rawPlan.resume_questions, 15, 400);
    const sources = cleanStringArray(rawPlan.sources, 25, 500).filter(
      (u) => u.startsWith('https://') || u.startsWith('http://'),
    );
    const recommendedRounds = Math.max(
      1,
      Math.min(rounds.length, Math.round(Number(rawPlan.recommended_rounds ?? rounds.length) || rounds.length)),
    );

    const sanitizedPlan: InterviewPlan = {
      id: newPlanId,
      cache_key: computePlanCacheKey(
        role,
        experienceLevel,
        experienceSummary,
        company,
        resumeHighlights.length > 0,
      ),
      role,
      experience_level: experienceLevel,
      experience_summary: experienceSummary,
      company,
      difficulty,
      recommended_rounds: recommendedRounds,
      market_requirements: cleanStringArray(rawPlan.market_requirements, 20, 400),
      rounds,
      resume_highlights: resumeHighlights,
      resume_questions: resumeQuestions,
      sources,
      created_at: sanitizeIso(rawPlan.created_at, nowIso),
      expires_at: sanitizeIso(rawPlan.expires_at, defaultExpiry),
    };
    sanitizedPlans.push(sanitizedPlan);
  }

  type SanitizedRunInsert = {
    id: string;
    planId: string;
    difficulty: Difficulty;
    status: RunStatus;
    overallScore: number | null;
    readinessScore: number | null;
    scorecardJson: string | null;
    transcriptSummary: string;
    transcriptJson: string;
    stageSummariesJson: string;
    startedAt: string;
    completedAt: string | null;
    llmProvider: string | null;
    llmModel: string | null;
    totalRounds: number;
    roundsCompleted: number;
    focusArea: string | null;
    rubricVersion: string;
  };

  const sanitizedRuns: SanitizedRunInsert[] = [];

  for (const item of bundle.runs) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rawRun = item as Record<string, unknown>;
    const oldPlanId = typeof rawRun.plan_id === 'string' ? rawRun.plan_id.trim() : '';
    const mappedPlanId = planIdMap.get(oldPlanId);
    if (!mappedPlanId) {
      // Never link imported runs to pre-existing or external plan IDs
      continue;
    }

    const rawDiff =
      typeof rawRun.difficulty === 'string' ? rawRun.difficulty.trim().toLowerCase() : 'medium';
    const difficulty = (VALID_DIFFICULTIES.has(rawDiff) ? rawDiff : 'medium') as Difficulty;
    const rawStatus =
      typeof rawRun.status === 'string' ? rawRun.status.trim().toLowerCase() : 'completed';
    const status = (VALID_RUN_STATUSES.has(rawStatus) ? rawStatus : 'completed') as RunStatus;
    const scorecard = sanitizeScorecard(rawRun.scorecard);
    const overallScore =
      scorecard !== null
        ? scorecard.overall_score
        : rawRun.overall_score !== undefined && rawRun.overall_score !== null
          ? clampScoreInt(rawRun.overall_score)
          : null;
    const readinessScore =
      scorecard !== null
        ? scorecard.readiness_score
        : rawRun.readiness_score !== undefined && rawRun.readiness_score !== null
          ? clampScoreInt(rawRun.readiness_score)
          : null;

    const rawTranscript = Array.isArray(rawRun.transcript) ? rawRun.transcript : [];
    const transcript: TranscriptTurn[] = [];
    for (const turn of rawTranscript.slice(0, 400)) {
      if (!turn || typeof turn !== 'object' || Array.isArray(turn)) continue;
      const tObj = turn as Record<string, unknown>;
      if (
        (tObj.role === 'user' || tObj.role === 'assistant') &&
        typeof tObj.text === 'string' &&
        tObj.text.trim()
      ) {
        transcript.push({
          role: tObj.role,
          text: tObj.text.trim().slice(0, 4000),
          timestamp: typeof tObj.timestamp === 'string' ? tObj.timestamp.slice(0, 40) : '',
          round_index: parsePositiveInt(tObj.round_index, 1),
          stage: typeof tObj.stage === 'string' ? tObj.stage.slice(0, 80) : '',
          stage_title: typeof tObj.stage_title === 'string' ? tObj.stage_title.slice(0, 140) : '',
        });
      }
    }

    const rawNotes = Array.isArray(rawRun.stage_summaries) ? rawRun.stage_summaries : [];
    const stageNotes: StageSummaryNote[] = [];
    for (const note of rawNotes.slice(0, 40)) {
      if (!note || typeof note !== 'object' || Array.isArray(note)) continue;
      const nObj = note as Record<string, unknown>;
      stageNotes.push({
        round_index: parsePositiveInt(nObj.round_index, 1),
        round_title: typeof nObj.round_title === 'string' ? nObj.round_title.slice(0, 140) : '',
        round_type: typeof nObj.round_type === 'string' ? nObj.round_type.slice(0, 60) : '',
        stage_index: parsePositiveInt(nObj.stage_index, 1),
        stage: typeof nObj.stage === 'string' ? nObj.stage.slice(0, 80) : '',
        stage_title: typeof nObj.stage_title === 'string' ? nObj.stage_title.slice(0, 140) : '',
        ended_by: typeof nObj.ended_by === 'string' ? nObj.ended_by.slice(0, 40) : '',
        summary: typeof nObj.summary === 'string' ? nObj.summary.slice(0, 1000) : '',
      });
    }

    const startedAt = sanitizeIso(rawRun.started_at, nowIso);
    const completedAt =
      status === 'completed' ? sanitizeIso(rawRun.completed_at, startedAt) : null;
    const totalRounds = Math.max(1, Math.min(4, parsePositiveInt(rawRun.total_rounds, 1)));
    const roundsCompleted = Math.max(
      0,
      Math.min(4, Number.isFinite(Number(rawRun.rounds_completed)) ? Math.round(Number(rawRun.rounds_completed)) : status === 'completed' ? totalRounds : 0),
    );

    sanitizedRuns.push({
      id: randomUUID(),
      planId: mappedPlanId,
      difficulty,
      status,
      overallScore,
      readinessScore,
      scorecardJson: scorecard ? JSON.stringify(scorecard) : null,
      transcriptSummary:
        typeof rawRun.transcript_summary === 'string'
          ? rawRun.transcript_summary.trim().slice(0, 4000)
          : '',
      transcriptJson: JSON.stringify(transcript),
      stageSummariesJson: JSON.stringify(stageNotes),
      startedAt,
      completedAt,
      llmProvider:
        typeof rawRun.llm_provider === 'string' && rawRun.llm_provider.trim()
          ? rawRun.llm_provider.trim().toLowerCase().slice(0, 40)
          : null,
      llmModel:
        typeof rawRun.llm_model === 'string' && rawRun.llm_model.trim()
          ? rawRun.llm_model.trim().slice(0, 80)
          : null,
      totalRounds,
      roundsCompleted,
      focusArea:
        typeof rawRun.focus_area === 'string' && rawRun.focus_area.trim()
          ? rawRun.focus_area.trim().slice(0, 200)
          : null,
      rubricVersion:
        typeof rawRun.rubric_version === 'string' && rawRun.rubric_version.trim()
          ? rawRun.rubric_version.trim().slice(0, 20)
          : scorecard?.category_scores
            ? 'v2'
            : 'v1',
    });
  }

  let incomingAlias: string | null = null;
  if (bundle.settings && typeof bundle.settings === 'object' && !Array.isArray(bundle.settings)) {
    const rawAlias = (bundle.settings as Record<string, unknown>).displayAlias;
    if (typeof rawAlias === 'string' && rawAlias.trim()) {
      incomingAlias = rawAlias.trim().slice(0, 40);
    }
  }

  return withDatabase(member, (db) => {
    db.exec('BEGIN IMMEDIATE;');
    try {
      const insertPlan = db.prepare(
        `
        INSERT INTO interview_plans (
          id, cache_key, role, experience_level, experience_summary,
          company, difficulty, recommended_rounds, plan_json, sources_json,
          created_at, expires_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `,
      );
      for (const plan of sanitizedPlans) {
        insertPlan.run(
          plan.id,
          plan.cache_key,
          plan.role,
          plan.experience_level,
          plan.experience_summary,
          plan.company,
          plan.difficulty,
          plan.recommended_rounds,
          JSON.stringify(plan),
          JSON.stringify(plan.sources),
          plan.created_at,
          plan.expires_at,
        );
      }

      const insertRun = db.prepare(
        `
        INSERT INTO interview_runs (
          id, plan_id, difficulty, status, overall_score, readiness_score,
          scorecard_json, transcript_summary, transcript_json, stage_summaries_json,
          started_at, completed_at, llm_provider, llm_model, total_rounds,
          rounds_completed, focus_area, rubric_version
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `,
      );
      for (const run of sanitizedRuns) {
        insertRun.run(
          run.id,
          run.planId,
          run.difficulty,
          run.status,
          run.overallScore,
          run.readinessScore,
          run.scorecardJson,
          run.transcriptSummary,
          run.transcriptJson,
          run.stageSummariesJson,
          run.startedAt,
          run.completedAt,
          run.llmProvider,
          run.llmModel,
          run.totalRounds,
          run.roundsCompleted,
          run.focusArea,
          run.rubricVersion,
        );
      }

      let updatedSettings = false;
      if (incomingAlias) {
        db.prepare(
          `
          INSERT INTO local_settings (key, value, updated_at)
          VALUES ('display_alias', ?, ?)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
          `,
        ).run(incomingAlias, nowIso);
        updatedSettings = true;
      }

      db.exec('COMMIT;');
      return {
        importedPlans: sanitizedPlans.length,
        importedRuns: sanitizedRuns.length,
        updatedSettings,
      };
    } catch (error) {
      db.exec('ROLLBACK;');
      throw error;
    }
  });
}
