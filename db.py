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
    StageSummaryNote,
    TranscriptTurn,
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


def _row_value(row: sqlite3.Row, key: str, default: Any = None) -> Any:
    try:
        return row[key]
    except (IndexError, KeyError):
        return default


def _coerce_positive_int(value: Any, default: int = 1) -> int:
    try:
        parsed = int(value)
        return parsed if parsed >= 1 else default
    except (TypeError, ValueError):
        return default


def _parse_transcript_and_stage_notes(
    transcript_raw: str | None,
    stage_summaries_raw: str | None,
) -> tuple[list[TranscriptTurn], list[StageSummaryNote]]:
    """Parse verbatim `transcript_json` and `stage_summaries_json` safely, handling legacy rows."""
    turns: list[TranscriptTurn] = []
    legacy_notes: list[StageSummaryNote] = []

    if transcript_raw:
        try:
            decoded = json.loads(transcript_raw)
        except ValueError:
            decoded = []
        if isinstance(decoded, list):
            for entry in decoded:
                if not isinstance(entry, dict):
                    continue
                role = entry.get("role")
                text = entry.get("text")
                if role in ("user", "assistant") and isinstance(text, str) and text.strip():
                    turns.append(
                        TranscriptTurn(
                            role=role,
                            text=text.strip(),
                            timestamp=str(entry.get("timestamp") or ""),
                            round_index=_coerce_positive_int(entry.get("round_index"), 1),
                            stage=str(entry.get("stage") or ""),
                            stage_title=str(entry.get("stage_title") or ""),
                        )
                    )
                elif "summary" in entry or "stage" in entry:
                    legacy_notes.append(
                        StageSummaryNote(
                            round_index=_coerce_positive_int(entry.get("round_index"), 1),
                            round_title=str(entry.get("round_title") or ""),
                            round_type=str(entry.get("round_type") or ""),
                            stage_index=_coerce_positive_int(entry.get("stage_index"), 1),
                            stage=str(entry.get("stage") or ""),
                            stage_title=str(entry.get("stage_title") or ""),
                            ended_by=str(entry.get("ended_by") or ""),
                            summary=str(entry.get("summary") or ""),
                        )
                    )

    stage_notes: list[StageSummaryNote] = []
    if stage_summaries_raw:
        try:
            decoded_notes = json.loads(stage_summaries_raw)
        except ValueError:
            decoded_notes = []
        if isinstance(decoded_notes, list):
            for entry in decoded_notes:
                if not isinstance(entry, dict):
                    continue
                stage_notes.append(
                    StageSummaryNote(
                        round_index=_coerce_positive_int(entry.get("round_index"), 1),
                        round_title=str(entry.get("round_title") or ""),
                        round_type=str(entry.get("round_type") or ""),
                        stage_index=_coerce_positive_int(entry.get("stage_index"), 1),
                        stage=str(entry.get("stage") or ""),
                        stage_title=str(entry.get("stage_title") or ""),
                        ended_by=str(entry.get("ended_by") or ""),
                        summary=str(entry.get("summary") or ""),
                    )
                )

    if not stage_notes and legacy_notes:
        stage_notes = legacy_notes

    return turns, stage_notes


def _row_to_run_record(row: sqlite3.Row) -> InterviewRunRecord:
    scorecard_raw = row["scorecard_json"]
    scorecard = (
        InterviewScorecard.model_validate_json(scorecard_raw)
        if scorecard_raw
        else None
    )
    raw_total_rounds = _row_value(row, "total_rounds", 1)
    total_rounds = max(1, min(4, int(raw_total_rounds or 1)))
    raw_rounds_completed = _row_value(row, "rounds_completed", 0)
    rounds_completed = max(0, min(4, int(raw_rounds_completed or 0)))
    transcript, stage_summaries = _parse_transcript_and_stage_notes(
        _row_value(row, "transcript_json"),
        _row_value(row, "stage_summaries_json"),
    )
    return InterviewRunRecord(
        id=row["id"],
        plan_id=row["plan_id"],
        difficulty=Difficulty(row["difficulty"]),
        status=row["status"],
        scorecard=scorecard,
        transcript_summary=row["transcript_summary"] or "",
        transcript=transcript,
        stage_summaries=stage_summaries,
        started_at=row["started_at"],
        completed_at=row["completed_at"],
        llm_provider=_row_value(row, "llm_provider"),
        llm_model=_row_value(row, "llm_model"),
        total_rounds=total_rounds,
        rounds_completed=rounds_completed,
        focus_area=_row_value(row, "focus_area"),
        rubric_version=str(_row_value(row, "rubric_version") or "v1"),
    )


def create_run(
    conn: sqlite3.Connection,
    plan_id: str,
    difficulty: Difficulty | str,
    run_id: str | None = None,
    *,
    llm_provider: str | None = None,
    llm_model: str | None = None,
    total_rounds: int = 1,
    focus_area: str | None = None,
    rubric_version: str = "v2",
) -> InterviewRunRecord:
    """Create a new `in_progress` interview run record linked to `plan_id`."""
    diff_enum = Difficulty(difficulty)
    rid = run_id or str(uuid.uuid4())
    started_at = utc_now_iso()
    clamped_rounds = max(1, min(4, int(total_rounds or 1)))
    clean_provider = llm_provider.strip().lower() if isinstance(llm_provider, str) and llm_provider.strip() else None
    clean_model = llm_model.strip() if isinstance(llm_model, str) and llm_model.strip() else None
    clean_focus = focus_area.strip()[:200] if isinstance(focus_area, str) and focus_area.strip() else None
    clean_rubric = rubric_version.strip() if isinstance(rubric_version, str) and rubric_version.strip() else "v2"

    conn.execute(
        """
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
        """,
        (
            rid,
            plan_id,
            diff_enum.value,
            started_at,
            clean_provider,
            clean_model,
            clamped_rounds,
            clean_focus,
            clean_rubric,
        ),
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
        llm_provider=clean_provider,
        llm_model=clean_model,
        total_rounds=clamped_rounds,
        rounds_completed=0,
        focus_area=clean_focus,
        rubric_version=clean_rubric,
    )


def complete_run(
    conn: sqlite3.Connection,
    run_id: str,
    scorecard: InterviewScorecard,
    transcript_summary: str = "",
    transcript: list[dict[str, Any]] | None = None,
    *,
    stage_summaries: list[dict[str, Any]] | None = None,
    rounds_completed: int | None = None,
    rubric_version: str | None = None,
) -> InterviewRunRecord | None:
    """Mark a run `completed`, storing its scorecard and optional transcript."""
    completed_at = utc_now_iso()
    sets = [
        "status = 'completed'",
        "overall_score = ?",
        "readiness_score = ?",
        "scorecard_json = ?",
        "transcript_summary = ?",
        "transcript_json = ?",
        "completed_at = ?",
    ]
    params: list[Any] = [
        scorecard.overall_score,
        scorecard.readiness_score,
        scorecard.model_dump_json(),
        transcript_summary,
        json.dumps(transcript if transcript is not None else []),
        completed_at,
    ]
    if stage_summaries is not None:
        sets.append("stage_summaries_json = ?")
        params.append(json.dumps(stage_summaries))
    if rounds_completed is not None:
        sets.append("rounds_completed = ?")
        params.append(max(0, min(4, int(rounds_completed))))
    if rubric_version is not None:
        sets.append("rubric_version = ?")
        params.append(rubric_version)
    params.append(run_id)

    cursor = conn.execute(
        f"UPDATE interview_runs SET {', '.join(sets)} WHERE id = ?",
        tuple(params),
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


def get_setting(conn: sqlite3.Connection, key: str) -> str | None:
    """Read a per-member local setting value by key from `local_settings`."""
    row = conn.execute(
        "SELECT value FROM local_settings WHERE key = ?",
        (key,),
    ).fetchone()
    return str(row["value"]) if row is not None else None


def set_setting(conn: sqlite3.Connection, key: str, value: str) -> None:
    """Persist a per-member local setting value in `local_settings`."""
    conn.execute(
        """
        INSERT INTO local_settings (key, value, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET
            value = excluded.value,
            updated_at = excluded.updated_at
        """,
        (key, value, utc_now_iso()),
    )
    conn.commit()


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
