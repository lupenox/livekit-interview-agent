-- Initial SQLite schema for LiveKit Interview Agent
-- Shared between Python (db.py) and Next.js (frontend/lib/db.ts via node:sqlite).
-- All timestamps use UTC ISO-8601 format (YYYY-MM-DDTHH:MM:SS.sssZ) for clean
-- lexicographical ordering and TTL comparisons across Python and Node.

CREATE TABLE IF NOT EXISTS schema_migrations (
    version TEXT PRIMARY KEY,
    applied_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS interview_plans (
    id TEXT PRIMARY KEY,
    cache_key TEXT NOT NULL,
    role TEXT NOT NULL,
    experience_level TEXT NOT NULL,
    experience_summary TEXT NOT NULL DEFAULT '',
    company TEXT,
    difficulty TEXT NOT NULL DEFAULT 'medium',
    recommended_rounds INTEGER NOT NULL,
    plan_json TEXT NOT NULL,
    sources_json TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_interview_plans_cache_key_expires
    ON interview_plans (cache_key, expires_at DESC);

CREATE INDEX IF NOT EXISTS idx_interview_plans_created_at
    ON interview_plans (created_at DESC);

CREATE TABLE IF NOT EXISTS interview_resumes (
    id TEXT PRIMARY KEY,
    plan_id TEXT NOT NULL,
    filename TEXT,
    summary_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    FOREIGN KEY (plan_id) REFERENCES interview_plans (id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_interview_resumes_plan_id
    ON interview_resumes (plan_id);

CREATE TABLE IF NOT EXISTS interview_runs (
    id TEXT PRIMARY KEY,
    plan_id TEXT NOT NULL,
    difficulty TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('in_progress', 'completed', 'abandoned')),
    overall_score INTEGER,
    readiness_score INTEGER,
    scorecard_json TEXT,
    transcript_summary TEXT NOT NULL DEFAULT '',
    transcript_json TEXT NOT NULL DEFAULT '[]',
    started_at TEXT NOT NULL,
    completed_at TEXT,
    FOREIGN KEY (plan_id) REFERENCES interview_plans (id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_interview_runs_plan_id_started
    ON interview_runs (plan_id, started_at DESC);
