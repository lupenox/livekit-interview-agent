"""Grok 4.7 web-search interview plan research engine + CLI entrypoint.

Calls xAI's `/v1/responses` endpoint with server-side `web_search` and strict
Pydantic v2 Structured Outputs (`ResearchedInterviewPlan`), caches plans in
SQLite (`db.py`), and exports the active snapshot to `data/stage-data.json`.

CLI usage (called by Next.js `/api/plans` and standalone testing):
    python -m research --stdin-json < payload.json
"""

from __future__ import annotations

import argparse
import asyncio
import base64
import binascii
from datetime import datetime, timedelta, timezone
import inspect
import json
import logging
import os
from pathlib import Path
import sys
from typing import Any
import uuid

from dotenv import load_dotenv
import json_repair
from openai import APIError, AsyncOpenAI
from pydantic import ValidationError

import db
from models import (
    Difficulty,
    ExperienceLevel,
    InterviewPlan,
    ResearchedInterviewPlan,
)
from resume_parser import extract_resume_text

REPO_ROOT = Path(__file__).resolve().parent
load_dotenv(REPO_ROOT / ".env")

XAI_BASE_URL = "https://api.x.ai/v1"
DEFAULT_GROK_MODEL = "grok-4.7"
DEFAULT_CACHE_TTL_DAYS = 14
DEFAULT_MAX_TURNS = 4
DEFAULT_REASONING_EFFORT = "medium"

logger = logging.getLogger("mock-interview.research")


# ── Env & Client Helpers ─────────────────────────────────────────────────────


def _resolve_xai_api_key() -> str:
    """Resolve `XAI_API_KEY` (or `GROK_API_KEY` alias), failing fast if missing."""
    for name in ("XAI_API_KEY", "GROK_API_KEY"):
        value = (os.getenv(name) or "").strip()
        if value:
            return value
    raise RuntimeError(
        "Missing XAI_API_KEY (or GROK_API_KEY). Add it to root .env before researching an interview plan."
    )


def _resolve_grok_model() -> str:
    """Resolve `GROK_MODEL` (or `XAI_MODEL`), defaulting to `grok-4.7`."""
    for name in ("GROK_MODEL", "XAI_MODEL"):
        value = (os.getenv(name) or "").strip()
        if value:
            return value
    return DEFAULT_GROK_MODEL


# ── Prompt Construction ──────────────────────────────────────────────────────


def _build_research_messages(
    *,
    role: str,
    experience_level: ExperienceLevel,
    experience_summary: str,
    company: str | None,
    difficulty: Difficulty,
    resume_text: str,
) -> list[dict[str, str]]:
    company_label = company or "General industry / leading tech & AI companies"
    summary_label = experience_summary or "Not specified"

    system_prompt = (
        "You are an expert technical recruiting researcher and interview architect. "
        "Use live web search to verify current (2025-2026) real-world hiring standards, "
        "interview loops, technical expectations, and evaluation criteria for the requested role, "
        "experience level, and optional company.\n\n"
        "Design a realistic, actionable multi-round voice mock interview blueprint:\n"
        "- Set `recommended_rounds` between 1 and 4 matching real hiring loops for this level "
        "(for example, interns/no-experience roles typically use 1-2 focused rounds emphasizing "
        "fundamentals, projects, and potential; mid/senior roles typically use 3-4 rounds).\n"
        "- Use ONLY these `round_type` values: `round_1_intro`, `round_2_technical`, "
        "`round_3_system_design`, `round_4_behavioral`.\n"
        "- Every round MUST contain at least 1 stage using playable `stage` values: "
        "`self_introduction`, `past_experience`, `ml_fundamentals`, `ai_system_design`, "
        "`behavioral_deep_dive` (do NOT include `scoring_feedback` or `completed` as round stages).\n"
        "- Keep every stage `duration_seconds` between 60 and 600 (allowed schema range 30-900) "
        "so voice mock sessions stay tight and engaging.\n"
        "- Populate `market_requirements` with concrete, current skills/expectations discovered in research.\n"
        "- If candidate resume text is provided, populate `resume_highlights` (concrete projects, "
        "skills, and metrics worth referencing) and `resume_questions` (targeted probing questions "
        "grounded directly in their resume). If NO resume text is provided, return empty arrays "
        "`[]` for both `resume_highlights` and `resume_questions`.\n"
        "- Return ONLY strict JSON conforming to the `ResearchedInterviewPlan` schema."
    )

    user_parts = [
        f"Target Role: {role}",
        f"Experience Level: {experience_level.value}",
        f"Experience Summary: {summary_label}",
        f"Target Company: {company_label}",
        f"Preferred Starting Difficulty: {difficulty.value}",
    ]
    if resume_text:
        user_parts.append(f"\n<candidate_resume>\n{resume_text}\n</candidate_resume>")
    else:
        user_parts.append("\nCandidate Resume: None provided.")

    return [
        {"role": "system", "content": system_prompt},
        {"role": "user", "content": "\n".join(user_parts)},
    ]


# ── Response Parsing & Citation Extraction ───────────────────────────────────


def _get_field(obj: Any, key: str, default: Any = None) -> Any:
    if isinstance(obj, dict):
        return obj.get(key, default)
    return getattr(obj, key, default)


def _clean_url(raw: Any) -> str | None:
    if not isinstance(raw, str):
        return None
    url = raw.strip().rstrip(".,;)")
    if url.startswith(("http://", "https://")) and len(url) > 10:
        return url
    return None


def _extract_sources(response: Any) -> list[str]:
    """Collect and deduplicate cited web URLs from Grok `/v1/responses` outputs."""
    urls: list[str] = []
    seen: set[str] = set()

    def add_url(candidate: Any) -> None:
        cleaned = _clean_url(candidate)
        if cleaned and cleaned not in seen:
            seen.add(cleaned)
            urls.append(cleaned)

    # 1. Top-level `citations` list (strings or citation objects/dicts with `.url`)
    top_citations = _get_field(response, "citations") or []
    for item in top_citations:
        if isinstance(item, str):
            add_url(item)
        else:
            add_url(_get_field(item, "url"))

    # 2. Output items: message content `annotations` + `web_search_call` results
    output_items = _get_field(response, "output") or []
    for item in output_items:
        # Direct url/sources on web_search_call / action objects
        add_url(_get_field(item, "url"))
        action = _get_field(item, "action")
        if action is not None:
            for src in _get_field(action, "sources") or []:
                add_url(src if isinstance(src, str) else _get_field(src, "url"))

        for result in _get_field(item, "results") or []:
            add_url(result if isinstance(result, str) else _get_field(result, "url"))

        for content in _get_field(item, "content") or []:
            for ann in _get_field(content, "annotations") or []:
                add_url(_get_field(ann, "url"))
                url_citation = _get_field(ann, "url_citation")
                if url_citation is not None:
                    add_url(_get_field(url_citation, "url"))

    return urls


def _extract_raw_output_text(response: Any) -> str:
    """Pull raw assistant text from a Responses API object for fallback JSON repair."""
    output_text = _get_field(response, "output_text")
    if isinstance(output_text, str) and output_text.strip():
        return output_text.strip()

    chunks: list[str] = []
    for item in _get_field(response, "output") or []:
        for content in _get_field(item, "content") or []:
            text = _get_field(content, "text")
            if isinstance(text, str) and text.strip():
                chunks.append(text.strip())
    return "\n".join(chunks).strip()


def _repair_and_validate_json(raw_text: str) -> ResearchedInterviewPlan:
    """Validate raw JSON text directly or repair minor formatting glitches with `json_repair`."""
    cleaned = raw_text.strip()
    if not cleaned:
        raise RuntimeError("Grok research returned an empty response; unable to build interview plan.")

    # Fast path: valid strict JSON as-is
    try:
        return ResearchedInterviewPlan.model_validate_json(cleaned)
    except (ValidationError, ValueError):
        pass

    # Fallback: repair markdown fences, trailing commas, or minor truncation
    try:
        repaired = json_repair.loads(cleaned)
    except Exception as exc:
        raise RuntimeError(
            f"Grok research returned malformed JSON that could not be repaired: {exc}"
        ) from exc

    if not isinstance(repaired, dict):
        raise RuntimeError(
            "Grok research returned JSON that did not decode to an interview plan object."
        )

    try:
        return ResearchedInterviewPlan.model_validate(repaired)
    except ValidationError as exc:
        raise RuntimeError(
            f"Grok research output did not match the expected interview plan schema: {exc}"
        ) from exc


def _parse_researched_plan(response: Any) -> ResearchedInterviewPlan:
    """Extract `ResearchedInterviewPlan` from `output_parsed`, falling back to `json_repair`."""
    parsed = _get_field(response, "output_parsed")
    if isinstance(parsed, ResearchedInterviewPlan):
        return parsed
    if isinstance(parsed, dict):
        try:
            return ResearchedInterviewPlan.model_validate(parsed)
        except ValidationError as exc:
            raise RuntimeError(
                f"Grok structured output failed schema validation: {exc}"
            ) from exc

    raw_text = _extract_raw_output_text(response)
    return _repair_and_validate_json(raw_text)


def _extract_raw_text_from_exception(exc: Exception) -> str:
    """Check if a parse/truncation exception carried raw text we can repair locally."""
    for attr in ("raw_text", "output_text", "text"):
        val = getattr(exc, attr, None)
        if isinstance(val, str) and val.strip():
            return val.strip()

    for attr in ("response", "completion"):
        nested = getattr(exc, attr, None)
        if nested is not None:
            extracted = _extract_raw_output_text(nested)
            if extracted:
                return extracted
    return ""


# ── Core Research Workflow ───────────────────────────────────────────────────


async def research_interview_plan(
    *,
    role: str,
    experience_level: ExperienceLevel | str = ExperienceLevel.ENTRY_LEVEL,
    experience_summary: str = "",
    company: str | None = None,
    difficulty: Difficulty | str = Difficulty.MEDIUM,
    resume_text: str | None = None,
    resume_file_bytes: bytes | None = None,
    resume_filename: str | None = None,
    force_refresh: bool = False,
    db_path: str | Path | None = None,
    stage_data_path: Path | None = None,
    export_stage: bool = True,
    cache_ttl_days: int = DEFAULT_CACHE_TTL_DAYS,
    client: AsyncOpenAI | None = None,
) -> tuple[InterviewPlan, bool]:
    """Research (or load cached) interview plan for the target role/level/company/resume.

    Returns `(plan, from_cache)`. Persists newly researched plans to SQLite and exports
    the active plan snapshot to `data/stage-data.json`.
    """
    clean_role = (role or "").strip()
    if not clean_role:
        raise ValueError("Target role is required to research an interview plan.")

    try:
        level_enum = ExperienceLevel(str(experience_level).strip().lower())
    except ValueError:
        valid = ", ".join(ExperienceLevel)
        raise ValueError(
            f"Invalid experience_level '{experience_level}'. Expected one of: {valid}."
        ) from None

    try:
        difficulty_enum = Difficulty(str(difficulty).strip().lower())
    except ValueError:
        valid = ", ".join(Difficulty)
        raise ValueError(
            f"Invalid difficulty '{difficulty}'. Expected one of: {valid}."
        ) from None

    clean_summary = (experience_summary or "").strip()
    clean_company = (company or "").strip() or None

    extracted_resume = ""
    if resume_text or resume_file_bytes is not None:
        extracted_resume = extract_resume_text(
            raw_text=resume_text,
            file_bytes=resume_file_bytes,
            filename=resume_filename,
        )

    cache_key = db.make_cache_key(
        role=clean_role,
        experience_level=level_enum,
        experience_summary=clean_summary,
        company=clean_company,
        has_resume=bool(extracted_resume),
        resume_text=extracted_resume or None,
    )

    conn = db.connect(db_path)
    try:
        db.migrate(conn)

        if not force_refresh:
            cached_plan = db.find_cached_plan(conn, cache_key)
            if cached_plan is not None:
                if export_stage:
                    db.export_stage_data_json(cached_plan, path=stage_data_path)
                return cached_plan, True

        api_key = _resolve_xai_api_key() if client is None else "injected-client"
        model = _resolve_grok_model()
        messages = _build_research_messages(
            role=clean_role,
            experience_level=level_enum,
            experience_summary=clean_summary,
            company=clean_company,
            difficulty=difficulty_enum,
            resume_text=extracted_resume,
        )

        owns_client = client is None
        api_client = client or AsyncOpenAI(api_key=api_key, base_url=XAI_BASE_URL)
        try:
            response: Any = None
            researched: ResearchedInterviewPlan | None = None

            try:
                # Pass xAI's `max_turns` via `extra_body` because openai>=3.x's
                # `responses.parse()` validates direct kwargs against OpenAI's schema.
                response = await api_client.responses.parse(
                    model=model,
                    input=messages,
                    tools=[{"type": "web_search"}],
                    reasoning={"effort": DEFAULT_REASONING_EFFORT},
                    extra_body={"max_turns": DEFAULT_MAX_TURNS},
                    store=False,
                    text_format=ResearchedInterviewPlan,
                )
            except APIError as exc:
                raise RuntimeError(f"Grok web-search research request failed: {exc}") from exc
            except (ValidationError, json.JSONDecodeError, ValueError) as parse_exc:
                raw_from_exc = _extract_raw_text_from_exception(parse_exc)
                if raw_from_exc:
                    researched = _repair_and_validate_json(raw_from_exc)
                    response = getattr(parse_exc, "response", None)
                else:
                    # One defensive fallback to unstructured `responses.create` + `json_repair`
                    create_fn = getattr(getattr(api_client, "responses", None), "create", None)
                    if callable(create_fn):
                        try:
                            response = await create_fn(
                                model=model,
                                input=messages,
                                tools=[{"type": "web_search"}],
                                reasoning={"effort": DEFAULT_REASONING_EFFORT},
                                extra_body={"max_turns": DEFAULT_MAX_TURNS},
                                store=False,
                            )
                        except Exception as fallback_exc:
                            raise RuntimeError(
                                f"Grok research failed after structured output parse error: {fallback_exc}"
                            ) from fallback_exc
                    else:
                        raise RuntimeError(
                            f"Failed to parse Grok structured interview plan: {parse_exc}"
                        ) from parse_exc
            except Exception as exc:
                raise RuntimeError(f"Grok web-search research failed: {exc}") from exc

            if researched is None:
                researched = _parse_researched_plan(response)

            sources = _extract_sources(response) if response is not None else []
        finally:
            if owns_client and hasattr(api_client, "close"):
                close_res = api_client.close()
                if inspect.isawaitable(close_res):
                    await close_res

        if not researched.rounds:
            raise RuntimeError("Grok research returned zero interview rounds.")
        for idx, round_bp in enumerate(researched.rounds, start=1):
            if not round_bp.stages:
                raise RuntimeError(
                    f"Grok research returned round #{idx} ('{round_bp.title}') with zero stages."
                )

        clamped_rounds = max(1, min(researched.recommended_rounds, len(researched.rounds)))
        now = datetime.now(timezone.utc)
        expires_at = now + timedelta(days=max(1, cache_ttl_days))

        plan = InterviewPlan(
            id=str(uuid.uuid4()),
            cache_key=cache_key,
            role=clean_role,
            experience_level=level_enum,
            experience_summary=clean_summary,
            company=clean_company,
            difficulty=difficulty_enum,
            recommended_rounds=clamped_rounds,
            market_requirements=researched.market_requirements,
            rounds=researched.rounds,
            resume_highlights=researched.resume_highlights,
            resume_questions=researched.resume_questions,
            sources=sources,
            created_at=db.format_utc_iso(now),
            expires_at=db.format_utc_iso(expires_at),
        )

        resume_summary: dict[str, Any] | None = None
        if extracted_resume:
            resume_summary = {
                "highlights": plan.resume_highlights,
                "questions": plan.resume_questions,
                "char_count": len(extracted_resume),
            }

        db.save_plan(
            conn,
            plan,
            resume_filename=resume_filename if extracted_resume else None,
            resume_summary=resume_summary,
        )
        if export_stage:
            db.export_stage_data_json(plan, path=stage_data_path)
        return plan, False
    finally:
        conn.close()


# ── CLI Entrypoint (`python -m research --stdin-json`) ───────────────────────


def _parse_cli_payload(raw_stdin: str) -> dict[str, Any]:
    if not raw_stdin.strip():
        raise ValueError("Empty JSON payload on stdin.")
    try:
        payload = json.loads(raw_stdin)
    except json.JSONDecodeError as exc:
        raise ValueError(f"Invalid JSON input: {exc}") from exc
    if not isinstance(payload, dict):
        raise ValueError("JSON input must be an object.")
    return payload


def _decode_resume_base64(encoded: Any) -> bytes | None:
    if encoded is None or encoded == "":
        return None
    if not isinstance(encoded, str):
        raise ValueError("resumeFileBase64 must be a base64-encoded string.")
    # Allow optional data URL prefix (e.g. "data:application/pdf;base64,...")
    raw_b64 = encoded.split(",", 1)[1] if "," in encoded and encoded.startswith("data:") else encoded
    try:
        return base64.b64decode(raw_b64, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise ValueError(f"Invalid base64 in resumeFileBase64: {exc}") from exc


async def _run_cli(args: argparse.Namespace) -> int:
    if not args.stdin_json:
        raise ValueError("Pass --stdin-json and provide a JSON payload on stdin.")

    payload = _parse_cli_payload(sys.stdin.read())

    role = payload.get("role")
    experience_level = (
        payload.get("experienceLevel")
        or payload.get("experience_level")
        or ExperienceLevel.ENTRY_LEVEL.value
    )
    experience_summary = (
        payload.get("experienceSummary")
        if payload.get("experienceSummary") is not None
        else payload.get("experience_summary", "")
    )
    company = payload.get("company")
    difficulty = payload.get("difficulty") or Difficulty.MEDIUM.value
    resume_text = (
        payload.get("resumeText")
        if payload.get("resumeText") is not None
        else payload.get("resume_text")
    )
    resume_file_b64 = (
        payload.get("resumeFileBase64")
        if payload.get("resumeFileBase64") is not None
        else payload.get("resume_file_base64")
    )
    resume_filename = (
        payload.get("resumeFilename")
        if payload.get("resumeFilename") is not None
        else payload.get("resume_filename")
    )
    force_refresh = bool(
        payload.get("forceRefresh")
        if payload.get("forceRefresh") is not None
        else payload.get("force_refresh", False)
    )

    resume_bytes = _decode_resume_base64(resume_file_b64)
    stage_path = Path(args.stage_data_path) if args.stage_data_path else db.DEFAULT_STAGE_DATA_PATH

    plan, cached = await research_interview_plan(
        role=str(role or ""),
        experience_level=str(experience_level),
        experience_summary=str(experience_summary or ""),
        company=str(company) if company is not None else None,
        difficulty=str(difficulty),
        resume_text=str(resume_text) if resume_text is not None else None,
        resume_file_bytes=resume_bytes,
        resume_filename=str(resume_filename) if resume_filename is not None else None,
        force_refresh=force_refresh,
        db_path=args.db_path,
        stage_data_path=stage_path,
        export_stage=not args.no_stage_export,
    )

    output = {
        "plan": plan.model_dump(),
        "cached": cached,
        **({} if args.no_stage_export else {"stageDataPath": str(stage_path.resolve())}),
    }
    sys.stdout.write(json.dumps(output) + "\n")
    sys.stdout.flush()
    return 0


def main(argv: list[str] | None = None) -> int:
    # Keep library warnings out of stdout/stderr so CLI emits strictly valid JSON.
    logging.basicConfig(stream=sys.stderr, level=logging.CRITICAL)
    logging.getLogger("pypdf").setLevel(logging.CRITICAL)
    parser = argparse.ArgumentParser(
        prog="python -m research",
        description="Research a role-specific mock interview plan with Grok 4.7 web search.",
    )
    parser.add_argument(
        "--stdin-json",
        action="store_true",
        help="Read JSON request payload from stdin and emit JSON result to stdout.",
    )
    parser.add_argument(
        "--db-path",
        default=None,
        help="Optional override for SQLite database path (defaults to INTERVIEW_DB_PATH).",
    )
    parser.add_argument(
        "--stage-data-path",
        default=None,
        help="Optional override for exported stage-data.json snapshot path.",
    )
    parser.add_argument("--no-stage-export", action="store_true",
                        help="Do not write or return a snapshot for a private web request.")
    args = parser.parse_args(argv)

    try:
        return asyncio.run(_run_cli(args))
    except Exception as exc:
        sys.stderr.write(json.dumps({"error": str(exc)}) + "\n")
        sys.stderr.flush()
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
