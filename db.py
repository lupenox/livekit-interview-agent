"""Lightweight stdlib sqlite3 persistence, idempotent migrations, and JSON snapshots.

Schema lives in `migrations/001_initial_schema.sql` and is shared directly with
Next.js (`frontend/lib/db.ts` via Node 26 `node:sqlite`) using WAL mode.
"""

from __future__ import annotations

from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import tempfile
from typing import Any
import uuid

from models import (
    Difficulty,
    ExperienceLevel,
    InterviewPlan,
    InterviewRunRecord,
    InterviewScorecard,
)

REPO_ROOT = Path(__file__).resolve().parent
MIGRATIONS_DIR = REPO_ROOT / "migrations"
DEFAULT_DB_PATH = REPO_ROOT / "data" / "interviews.db"
DEFAULT_STAGE_DATA_PATH = REPO_ROOT / "data" / "stage-data.json"


# ── Timestamps & Paths ───────────────────────────────────────────────────────


def format_utc_iso(dt: datetime) -> str:
    """Format a datetime as JS-compatible UTC ISO-8601 (`YYYY-MM-DDTHH:MM:SS.sssZ`)."""
    utc_dt = dt.astimezone(timezone.utc) if dt.tzinfo else dt.replace(tzinfo=timezone.utc)
    return utc_dt.strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"


def utc_now_iso() -> str:
    """Return the current UTC timestamp as `YYYY-MM-DDTHH:MM:SS.sssZ`."""
    return format_utc_iso(datetime.now(timezone.utc))


def get_db_path() -> Path:
    """Resolve SQLite DB path from `INTERVIEW_DB_PATH` (default `<repo>/data/interviews.db`)."""
    raw = (os.getenv("INTERVIEW_DB_PATH") or "").strip()
    if raw:
        candidate = Path(raw)
        db_path = candidate if candidate.is_absolute() else (REPO_ROOT / candidate).resolve()
    else:
        db_path = DEFAULT_DB_PATH
    db_path.parent.mkdir(parents=True, exist_ok=True)
    return db_path


def connect(db_path: str | Path | None = None) -> sqlite3.Connection:
    """Open a WAL-mode SQLite connection with foreign keys and busy timeout enabled."""
    if db_path is None:
        target: str = str(get_db_path())
    elif str(db_path) == ":memory:":
        target = ":memory:"
    else:
        resolved = Path(db_path)
        resolved.parent.mkdir(parents=True, exist_ok=True)
        target = str(resolved)

    conn = sqlite3.connect(target, timeout=5.0)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL;")
    conn.execute("PRAGMA busy_timeout=5000;")
    conn.execute("PRAGMA foreign_keys=ON;")
    return conn


# ── Migrations ───────────────────────────────────────────────────────────────


def migrate(
    conn: sqlite3.Connection,
    migrations_dir: Path | None = None,
) -> list[str]:
    """Apply ordered `migrations/*.sql` files idempotently via `schema_migrations`."""
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS schema_migrations (
            version TEXT PRIMARY KEY,
            applied_at TEXT NOT NULL
        )
        """
    )
    conn.commit()

    applied_rows = conn.execute("SELECT version FROM schema_migrations").fetchall()
    already_applied = {row["version"] for row in applied_rows}

    directory = migrations_dir or MIGRATIONS_DIR
    if not directory.is_dir():
        return []

    newly_applied: list[str] = []
    for sql_file in sorted(directory.glob("*.sql")):
        version = sql_file.name
        if version in already_applied:
            continue
        sql_script = sql_file.read_text(encoding="utf-8")
        conn.executescript(sql_script)
        conn.execute("PRAGMA foreign_keys=ON;")
        conn.execute(
            "INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)",
            (version, utc_now_iso()),
        )
        conn.commit()
        newly_applied.append(version)

    return newly_applied


# ── Cache Key & Plan CRUD ────────────────────────────────────────────────────


def _normalize_text(value: str | None) -> str:
    if not value:
        return ""
    return " ".join(value.strip().lower().split())


def make_cache_key(
    role: str,
    experience_level: ExperienceLevel | str,
    experience_summary: str = "",
    company: str | None = None,
    has_resume: bool = False,
    resume_text: str | None = None,
) -> str:
    """Build a deterministic SHA-256 cache key for an interview plan request.

    When `resume_text` is provided, its normalized SHA-256 digest is mixed into the
    key so plans tailored to different resumes never collide in cache.
    """
    level_str = (
        experience_level.value
        if isinstance(experience_level, ExperienceLevel)
        else str(experience_level)
    )
    normalized_resume = _normalize_text(resume_text)
    if normalized_resume:
        resume_token = "hash:" + hashlib.sha256(normalized_resume.encode("utf-8")).hexdigest()
    elif has_resume:
        resume_token = "present"
    else:
        resume_token = "none"

    canonical = json.dumps(
        {
            "role": _normalize_text(role),
            "experience_level": _normalize_text(level_str),
            "experience_summary": _normalize_text(experience_summary),
            "company": _normalize_text(company),
            "resume": resume_token,
        },
        sort_keys=True,
        separators=(",", ":"),
    )
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def find_cached_plan(
    conn: sqlite3.Connection,
    cache_key: str,
    *,
    now: datetime | None = None,
) -> InterviewPlan | None:
    """Return the freshest unexpired `InterviewPlan` matching `cache_key`, if any."""
    now_iso = format_utc_iso(now) if now is not None else utc_now_iso()
    row = conn.execute(
        """
        SELECT plan_json
        FROM interview_plans
        WHERE cache_key = ? AND expires_at > ?
        ORDER BY created_at DESC, rowid DESC
        LIMIT 1
        """,
        (cache_key, now_iso),
    ).fetchone()
    if row is None:
        return None
    return InterviewPlan.model_validate_json(row["plan_json"])


def save_plan(
    conn: sqlite3.Connection,
    plan: InterviewPlan,
    resume_filename: str | None = None,
    resume_summary: dict[str, Any] | None = None,
) -> InterviewPlan:
    """Persist an `InterviewPlan` (and optional resume summary) to SQLite."""
    plan_json = plan.model_dump_json()
    sources_json = json.dumps(plan.sources)

    conn.execute(
        """
        INSERT INTO interview_plans (
            id,
            cache_key,
            role,
            experience_level,
            experience_summary,
            company,
            difficulty,
            recommended_rounds,
            plan_json,
            sources_json,
            created_at,
            expires_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
            cache_key = excluded.cache_key,
            role = excluded.role,
            experience_level = excluded.experience_level,
            experience_summary = excluded.experience_summary,
            company = excluded.company,
            difficulty = excluded.difficulty,
            recommended_rounds = excluded.recommended_rounds,
            plan_json = excluded.plan_json,
            sources_json = excluded.sources_json,
            created_at = excluded.created_at,
            expires_at = excluded.expires_at
        """,
        (
            plan.id,
            plan.cache_key,
            plan.role,
            plan.experience_level.value,
            plan.experience_summary,
            plan.company,
            plan.difficulty.value,
            plan.recommended_rounds,
            plan_json,
            sources_json,
            plan.created_at,
            plan.expires_at,
        ),
    )

    if resume_filename is not None or resume_summary is not None:
        conn.execute(
            """
            INSERT INTO interview_resumes (id, plan_id, filename, summary_json, created_at)
            VALUES (?, ?, ?, ?, ?)
            """,
            (
                str(uuid.uuid4()),
                plan.id,
                resume_filename,
                json.dumps(resume_summary or {}),
                utc_now_iso(),
            ),
        )

    conn.commit()
    return plan


def get_plan(conn: sqlite3.Connection, plan_id: str) -> InterviewPlan | None:
    """Fetch a saved `InterviewPlan` by primary key `plan_id`."""
    row = conn.execute(
        "SELECT plan_json FROM interview_plans WHERE id = ?",
        (plan_id,),
    ).fetchone()
    if row is None:
        return None
    return InterviewPlan.model_validate_json(row["plan_json"])


def list_plans_with_stats(conn: sqlite3.Connection) -> list[dict[str, Any]]:
    """List saved plans newest first with run counts and score progression stats."""
    rows = conn.execute(
        """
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
        """
    ).fetchall()

    results: list[dict[str, Any]] = []
    for row in rows:
        plan_obj = InterviewPlan.model_validate_json(row["plan_json"])
        plan_dict = plan_obj.model_dump()
        results.append(
            {
                "id": row["id"],
                "cache_key": row["cache_key"],
                "role": row["role"],
                "experience_level": row["experience_level"],
                "experience_summary": row["experience_summary"],
                "company": row["company"],
                "difficulty": row["difficulty"],
                "recommended_rounds": row["recommended_rounds"],
                "sources": json.loads(row["sources_json"] or "[]"),
                "created_at": row["created_at"],
                "expires_at": row["expires_at"],
                "run_count": int(row["run_count"] or 0),
                "completed_count": int(row["completed_count"] or 0),
                "best_overall_score": row["best_overall_score"],
                "best_readiness_score": row["best_readiness_score"],
                "latest_score": row["latest_score"],
                "has_resume": bool(row["has_resume_row"] or plan_obj.resume_highlights),
                "plan": plan_dict,
            }
        )
    return results


# ── Run CRUD ─────────────────────────────────────────────────────────────────


def _row_to_run_record(row: sqlite3.Row) -> InterviewRunRecord:
    scorecard_raw = row["scorecard_json"]
    scorecard = (
        InterviewScorecard.model_validate_json(scorecard_raw)
        if scorecard_raw
        else None
    )
    return InterviewRunRecord(
        id=row["id"],
        plan_id=row["plan_id"],
        difficulty=Difficulty(row["difficulty"]),
        status=row["status"],
        scorecard=scorecard,
        transcript_summary=row["transcript_summary"] or "",
        started_at=row["started_at"],
        completed_at=row["completed_at"],
    )


def create_run(
    conn: sqlite3.Connection,
    plan_id: str,
    difficulty: Difficulty | str,
    run_id: str | None = None,
) -> InterviewRunRecord:
    """Create a new `in_progress` interview run record linked to `plan_id`."""
    diff_enum = Difficulty(difficulty)
    rid = run_id or str(uuid.uuid4())
    started_at = utc_now_iso()

    conn.execute(
        """
        INSERT INTO interview_runs (
            id,
            plan_id,
            difficulty,
            status,
            transcript_summary,
            transcript_json,
            started_at
        ) VALUES (?, ?, ?, 'in_progress', '', '[]', ?)
        """,
        (rid, plan_id, diff_enum.value, started_at),
    )
    conn.commit()

    return InterviewRunRecord(
        id=rid,
        plan_id=plan_id,
        difficulty=diff_enum,
        status="in_progress",
        scorecard=None,
        transcript_summary="",
        started_at=started_at,
        completed_at=None,
    )


def complete_run(
    conn: sqlite3.Connection,
    run_id: str,
    scorecard: InterviewScorecard,
    transcript_summary: str = "",
    transcript: list[dict[str, Any]] | None = None,
) -> InterviewRunRecord | None:
    """Mark a run `completed`, storing its scorecard and optional transcript."""
    completed_at = utc_now_iso()
    cursor = conn.execute(
        """
        UPDATE interview_runs
        SET
            status = 'completed',
            overall_score = ?,
            readiness_score = ?,
            scorecard_json = ?,
            transcript_summary = ?,
            transcript_json = ?,
            completed_at = ?
        WHERE id = ?
        """,
        (
            scorecard.overall_score,
            scorecard.readiness_score,
            scorecard.model_dump_json(),
            transcript_summary,
            json.dumps(transcript if transcript is not None else []),
            completed_at,
            run_id,
        ),
    )
    conn.commit()
    if cursor.rowcount == 0:
        return None
    return get_run(conn, run_id)


def get_run(conn: sqlite3.Connection, run_id: str) -> InterviewRunRecord | None:
    """Fetch a single `InterviewRunRecord` by ID."""
    row = conn.execute(
        "SELECT * FROM interview_runs WHERE id = ?",
        (run_id,),
    ).fetchone()
    if row is None:
        return None
    return _row_to_run_record(row)


def list_runs(
    conn: sqlite3.Connection,
    plan_id: str | None = None,
) -> list[InterviewRunRecord]:
    """List interview runs newest first, optionally filtered to one `plan_id`."""
    if plan_id is not None:
        rows = conn.execute(
            """
            SELECT * FROM interview_runs
            WHERE plan_id = ?
            ORDER BY started_at DESC, rowid DESC
            """,
            (plan_id,),
        ).fetchall()
    else:
        rows = conn.execute(
            """
            SELECT * FROM interview_runs
            ORDER BY started_at DESC, rowid DESC
            """
        ).fetchall()
    return [_row_to_run_record(row) for row in rows]


# ── Runtime Snapshot Export ──────────────────────────────────────────────────


def export_stage_data_json(
    plan: InterviewPlan,
    path: Path | None = None,
) -> Path:
    """Atomically write the active `InterviewPlan` JSON to `data/stage-data.json`."""
    target = Path(path) if path is not None else DEFAULT_STAGE_DATA_PATH
    target.parent.mkdir(parents=True, exist_ok=True)
    payload = plan.model_dump_json(indent=2) + "\n"

    tmp_path: Path | None = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w",
            encoding="utf-8",
            dir=target.parent,
            prefix=f".{target.name}.",
            suffix=".tmp",
            delete=False,
        ) as tmp:
            tmp_path = Path(tmp.name)
            tmp.write(payload)
            tmp.flush()
            os.fsync(tmp.fileno())
        os.replace(tmp_path, target)
    except Exception:
        if tmp_path is not None and tmp_path.exists():
            tmp_path.unlink(missing_ok=True)
        raise

    return target
