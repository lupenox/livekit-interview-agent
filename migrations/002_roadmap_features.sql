-- Additive schema updates for MockMate roadmap features (Phases 1-6).
-- Shared between Python (db.py) and Next.js (frontend/lib/db.ts via node:sqlite).
-- Applied idempotently per isolated member database via schema_migrations.

ALTER TABLE interview_runs ADD COLUMN llm_provider TEXT;
ALTER TABLE interview_runs ADD COLUMN llm_model TEXT;
ALTER TABLE interview_runs ADD COLUMN total_rounds INTEGER NOT NULL DEFAULT 1;
ALTER TABLE interview_runs ADD COLUMN rounds_completed INTEGER NOT NULL DEFAULT 0;
ALTER TABLE interview_runs ADD COLUMN focus_area TEXT;
ALTER TABLE interview_runs ADD COLUMN stage_summaries_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE interview_runs ADD COLUMN rubric_version TEXT NOT NULL DEFAULT 'v1';

CREATE INDEX IF NOT EXISTS idx_interview_runs_status_completed
    ON interview_runs (status, completed_at DESC);

CREATE TABLE IF NOT EXISTS local_settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
