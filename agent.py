#!/usr/bin/env python3
"""
LiveKit Multi-Agent Voice Mock Interview Worker

Control Flow Map
----------------
Startup (`entrypoint`):
  Step 1: Resolve `LLM_PROVIDER` (`groq` or `grok`) & validate required API keys
  Step 2: Connect to room & read compact JWT metadata (`planId`, `runId`, `difficulty`,
          `targetRole`, `experienceLevel`, `totalRounds`, `company`)
          - If `planId` is present: load saved `InterviewPlan` from SQLite (`db.py`)
            with optional `totalRounds` trim & `difficulty` override
          - If `planId` is absent: keep classic Round 1 context unchanged
  Step 3: Build voice session (Silero VAD -> Deepgram STT -> Groq/Grok LLM -> ElevenLabs TTS)
  Step 4: Start initial agent:
          - Dynamic plan mode: `DynamicInterviewStageAgent` at `(round_index=0, stage_index=0)`
          - Classic mode: `SelfIntroductionAgent`

Dynamic Multi-Round Lifecycle (`DynamicInterviewStageAgent`):
  Round r / Stage s (timer = `stage_bp.duration_seconds`)
      --[`advance_stage` tool OR timeout watcher]-->
  Next stage in round -> First stage of next round (up to `max_rounds`) ->
  `_finalize_and_score_interview`:
      grade transcript via active LLM provider -> persist `InterviewScorecard` via
      `db.complete_run(...)` when `run_id` is set -> speak 2-sentence wrap-up -> Completed

Classic Lifecycle (when no `planId` is provided):
  Stage 1: SelfIntroductionAgent (60s)
      --[move_to_past_experience OR 60s timeout]-->
  Stage 2: PastExperienceAgent (90s)
      --[conclude_interview OR 90s timeout]-->
  Completed
"""

import asyncio
import inspect
import json
import logging
import os
import re
import time
import sys
from contextlib import suppress
from dataclasses import dataclass, field
from typing import Any, Optional

from dotenv import load_dotenv
import json_repair
from livekit.agents import (
    Agent,
    AgentSession,
    EndpointingOptions,
    InterruptionOptions,
    JobContext,
    RunContext,
    TurnHandlingOptions,
    WorkerOptions,
    cli,
    function_tool,
)
from livekit.plugins import deepgram, elevenlabs, openai, silero
from openai import AsyncOpenAI

import beta_access
import db
from models import (
    CategoryScores,
    DIFFICULTY_MODIFIERS,
    INTERVIEW_ROUNDS,
    LLM_PROVIDER_ALIASES,
    Difficulty,
    ExperienceLevel,
    InterviewPlan,
    InterviewRound,
    InterviewScorecard,
    InterviewStage,
    LLMProvider,
    RoundBlueprint,
    StageBlueprint,
)

load_dotenv()
logger = logging.getLogger("mock-interview")
logging.basicConfig(level=logging.INFO)


# ── Provider Registry & Constants ────────────────────────────────────────────

GROK_VOICE_BEHAVIOR_NOTE = (
    "VOICE STYLE FOR GROK: "
    "Speak in plain, natural conversational prose—1 to 3 concise sentences per turn. "
    "Never use markdown, bullet points, asterisks, emojis, or stage directions. "
    "Stay calm, sharp, and focused on interviewing; keep any dry wit subtle and brief, with no tangents or rambling. "
    "Once a stage goal is met, invoke the stage-transition tool promptly and never mention tool names aloud."
)

GEMINI_VOICE_BEHAVIOR_NOTE = (
    "VOICE STYLE FOR GEMINI: "
    "Speak in plain, natural conversational prose—1 to 3 concise sentences per turn. "
    "Never use markdown, bullet points, asterisks, emojis, or stage directions. "
    "Ask one clear question at a time and invoke the stage-transition tool promptly once the stage goal is met; "
    "never mention tool names aloud."
)


@dataclass(frozen=True)
class LLMProviderConfig:
    base_url: str
    default_model: str
    api_key_envs: tuple[str, ...]
    model_envs: tuple[str, ...] = ()
    voice_note: str = ""


LLM_PROVIDERS: dict[LLMProvider, LLMProviderConfig] = {
    LLMProvider.GROQ: LLMProviderConfig(
        base_url="https://api.groq.com/openai/v1",
        default_model="llama-3.3-70b-versatile",
        api_key_envs=("GROQ_API_KEY",),
        model_envs=("GROQ_MODEL",),
    ),
    LLMProvider.GROK: LLMProviderConfig(
        base_url="https://api.x.ai/v1",
        default_model="grok-4.7",
        api_key_envs=("XAI_API_KEY", "GROK_API_KEY"),
        model_envs=("GROK_MODEL", "XAI_MODEL"),
        voice_note=GROK_VOICE_BEHAVIOR_NOTE,
    ),
    LLMProvider.GEMINI: LLMProviderConfig(
        base_url="https://generativelanguage.googleapis.com/v1beta/openai/",
        default_model="gemini-4-neon",
        api_key_envs=("GEMINI_API_KEY", "GOOGLE_API_KEY"),
        model_envs=("GEMINI_MODEL",),
        voice_note=GEMINI_VOICE_BEHAVIOR_NOTE,
    ),
}

_MODEL_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:/-]{0,79}$")

INTRO_TIMEOUT = 60
PAST_TIMEOUT = 90

STAGE_PROGRESS_TOPIC = "mockmate.stage"

DEEPGRAM_MODEL = "nova-3"
ELEVENLABS_MODEL = "eleven_v4"

ENDPOINTING_MIN_DELAY = 2.0
ENDPOINTING_MAX_DELAY = 6.0
MIN_INTERRUPTION_DURATION = 1.0


# ── Helpers ──────────────────────────────────────────────────────────────────


def _require_env(name: str) -> str:
    """Return a required API key or raise a clear startup error."""
    value = (os.getenv(name) or "").strip()
    if not value:
        raise RuntimeError(f"Missing {name}. Add it to .env before starting the agent.")
    return value


def _require_any_env(names: tuple[str, ...]) -> str:
    """Return the first non-empty env var in `names`, or raise a clear startup error."""
    if len(names) == 1:
        return _require_env(names[0])
    for name in names:
        value = (os.getenv(name) or "").strip()
        if value:
            return value
    primary, *aliases = names
    alias_note = f" (or {' / '.join(aliases)})" if aliases else ""
    raise RuntimeError(
        f"Missing {primary}{alias_note}. Add it to .env before starting the agent."
    )


def _parse_llm_provider(raw: object) -> Optional[LLMProvider]:
    """Parse a provider name or alias into `LLMProvider`, returning `None` if invalid."""
    if isinstance(raw, LLMProvider):
        return raw
    if not isinstance(raw, str):
        return None
    normalized = raw.strip().lower()
    if not normalized:
        return None
    if normalized in LLM_PROVIDER_ALIASES:
        return LLM_PROVIDER_ALIASES[normalized]
    try:
        return LLMProvider(normalized)
    except ValueError:
        return None


def _clean_model_id(raw: object) -> Optional[str]:
    """Return a validated model identifier string, or `None` if blank/invalid."""
    if not isinstance(raw, str):
        return None
    cleaned = raw.strip()
    if not cleaned or not _MODEL_ID_RE.fullmatch(cleaned):
        return None
    return cleaned


def _has_any_llm_api_key() -> bool:
    """Return True if at least one supported LLM provider has a non-empty key in env."""
    for cfg in LLM_PROVIDERS.values():
        if any((os.getenv(name) or "").strip() for name in cfg.api_key_envs):
            return True
    return False


def _resolve_llm_provider() -> LLMProvider:
    """Return the active LLM provider (`groq`, `grok`, or `gemini`), defaulting to `groq`."""
    raw = (os.getenv("LLM_PROVIDER") or "").strip().lower()
    if not raw:
        return LLMProvider.GROQ
    parsed = _parse_llm_provider(raw)
    if parsed is not None:
        return parsed
    supported = ", ".join(LLMProvider)
    raise RuntimeError(
        f"Unsupported LLM_PROVIDER '{raw}'. Supported providers: {supported}."
    )


def _get_provider_config(provider: LLMProvider | str) -> LLMProviderConfig:
    """Return the registry entry for `provider`, failing fast if unknown."""
    parsed = _parse_llm_provider(provider)
    config = LLM_PROVIDERS.get(parsed) if parsed is not None else None
    if config is None:
        supported = ", ".join(LLMProvider)
        raise RuntimeError(
            f"Unsupported LLM_PROVIDER '{provider}'. Supported providers: {supported}."
        )
    return config


def _resolve_llm_model(
    provider: LLMProvider | str,
    model_override: Optional[str] = None,
) -> str:
    """Resolve the active model name from an explicit override, env vars, or registry default."""
    config = _get_provider_config(provider)
    cleaned_override = _clean_model_id(model_override)
    if cleaned_override:
        return cleaned_override
    return next(
        (val for env in config.model_envs if (val := (os.getenv(env) or "").strip())),
        config.default_model,
    )


async def _call_maybe_async(obj: object, method_name: str, *args):
    """Call `obj.<method_name>(*args)` if present, awaiting the result when async."""
    fn = getattr(obj, method_name, None)
    if not callable(fn):
        return None
    result = fn(*args)
    if inspect.isawaitable(result):
        return await result
    return result


def _parse_metadata_dict(raw: object) -> dict[str, Any]:
    """Decode a JSON object metadata string, returning `{}` when missing or invalid."""
    if not isinstance(raw, str) or not raw.strip():
        return {}
    try:
        parsed = json.loads(raw)
    except (ValueError, TypeError):
        return {}
    return parsed if isinstance(parsed, dict) else {}


def _clean_optional_str(value: object) -> Optional[str]:
    if not isinstance(value, str):
        return None
    return value.strip() or None


def _parse_positive_int(value: object) -> Optional[int]:
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value if value >= 1 else None
    if isinstance(value, str):
        cleaned = value.strip()
        if cleaned.isdigit():
            parsed = int(cleaned)
            return parsed if parsed >= 1 else None
    return None


def _parse_non_negative_int(value: object) -> Optional[int]:
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value if value >= 0 else None
    if isinstance(value, str):
        cleaned = value.strip()
        if cleaned.isdigit():
            return int(cleaned)
    return None


def _extract_session_config(room: object, participant: object = None) -> dict[str, Any]:
    """Read compact JWT metadata across priority order: participant -> remote_participants -> room.

    Recognized keys: `planId`, `runId`, `difficulty`, `targetRole`,
    `experienceLevel`, `totalRounds`, `company`.
    """
    remote_map = getattr(room, "remote_participants", None)
    remotes = remote_map.values() if isinstance(remote_map, dict) else ()
    config: dict[str, Any] = {}

    str_fields = (
        ("planId", ("planId", "plan_id")),
        ("runId", ("runId", "run_id")),
        ("targetRole", ("targetRole", "target_role")),
        ("company", ("company",)),
    )

    for source in (participant, *remotes, room):
        parsed = _parse_metadata_dict(getattr(source, "metadata", None))
        if not parsed:
            continue

        for canonical_key, aliases in str_fields:
            if canonical_key in config:
                continue
            for alias in aliases:
                value = _clean_optional_str(parsed.get(alias))
                if value:
                    config[canonical_key] = value
                    break

        if "difficulty" not in config:
            raw_diff = _clean_optional_str(parsed.get("difficulty"))
            if raw_diff:
                try:
                    config["difficulty"] = Difficulty(raw_diff.lower())
                except ValueError:
                    pass

        if "experienceLevel" not in config:
            for alias in ("experienceLevel", "experience_level"):
                raw_level = _clean_optional_str(parsed.get(alias))
                if raw_level:
                    try:
                        config["experienceLevel"] = ExperienceLevel(raw_level.lower())
                        break
                    except ValueError:
                        pass

        if "totalRounds" not in config:
            for alias in ("totalRounds", "total_rounds"):
                parsed_rounds = _parse_positive_int(parsed.get(alias))
                if parsed_rounds is not None:
                    config["totalRounds"] = parsed_rounds
                    break

        if "llmProvider" not in config:
            for alias in ("llmProvider", "llm_provider"):
                parsed_provider = _parse_llm_provider(parsed.get(alias))
                if parsed_provider is not None:
                    config["llmProvider"] = parsed_provider
                    break

        if "llmModel" not in config:
            for alias in ("llmModel", "llm_model"):
                cleaned_model = _clean_model_id(parsed.get(alias))
                if cleaned_model is not None:
                    config["llmModel"] = cleaned_model
                    break

        if "focusArea" not in config:
            for alias in ("focusArea", "focus_area"):
                focus_val = _clean_optional_str(parsed.get(alias))
                if focus_val:
                    config["focusArea"] = focus_val[:200]
                    break

        if "startRoundIndex" not in config:
            for alias in ("startRoundIndex", "start_round_index"):
                parsed_idx = _parse_non_negative_int(parsed.get(alias))
                if parsed_idx is not None:
                    config["startRoundIndex"] = parsed_idx
                    break

    return config


def _extract_target_role(room: object, participant: object = None) -> Optional[str]:
    """Look up `targetRole` in priority order: joined participant -> remote participants -> room."""
    return _extract_session_config(room, participant=participant).get("targetRole")


def _active_rounds(interview_ctx: "InterviewContext") -> list[RoundBlueprint]:
    """Return playable rounds from `interview_ctx.plan`, sliced by `start_round_index` and `max_rounds`."""
    if interview_ctx.plan is None:
        return []
    playable = [round_bp for round_bp in interview_ctx.plan.rounds if round_bp.stages]
    if not playable:
        return []
    start_idx = max(0, min(int(interview_ctx.start_round_index or 0), len(playable) - 1))
    sliced = playable[start_idx:]
    if interview_ctx.max_rounds is not None and interview_ctx.max_rounds > 0:
        return sliced[: interview_ctx.max_rounds]
    return sliced


def _load_plan_from_db(plan_id: str, assignment: beta_access.Assignment | None = None) -> Optional[InterviewPlan]:
    """Hydrate a saved `InterviewPlan` from SQLite by ID, returning `None` if unavailable."""
    conn = None
    try:
        conn = db.connect(assignment.db_path if assignment else None)
        db.migrate(conn)
        return db.get_plan(conn, plan_id)
    except Exception as exc:
        logger.warning("Could not load assigned plan (%s).", type(exc).__name__)
        return None
    finally:
        if conn is not None:
            conn.close()


def _load_run_from_db(
    run_id: str,
    assignment: beta_access.Assignment | None = None,
) -> Optional[Any]:
    """Hydrate a saved `InterviewRunRecord` from the member's SQLite DB, returning `None` if unavailable."""
    conn = None
    try:
        conn = db.connect(assignment.db_path if assignment else None)
        db.migrate(conn)
        return db.get_run(conn, run_id)
    except Exception as exc:
        logger.warning("Could not load assigned run (%s).", type(exc).__name__)
        return None
    finally:
        if conn is not None:
            conn.close()


def _persist_completed_run(
    run_id: str,
    scorecard: InterviewScorecard,
    transcript_summary: str,
    transcript: list[dict[str, Any]],
    assignment: beta_access.Assignment | None = None,
    *,
    stage_summaries: list[dict[str, Any]] | None = None,
    rounds_completed: int | None = None,
    rubric_version: str | None = None,
) -> None:
    """Save the completed scorecard, verbatim transcript, and stage summaries to SQLite."""
    conn = None
    try:
        conn = db.connect(assignment.db_path if assignment else None)
        db.migrate(conn)
        if assignment and (assignment.run_id != run_id or not assignment.active()):
            raise PermissionError("Interview assignment has ended.")
        updated = db.complete_run(
            conn,
            run_id,
            scorecard,
            transcript_summary=transcript_summary,
            transcript=transcript,
            stage_summaries=stage_summaries,
            rounds_completed=rounds_completed,
            rubric_version=rubric_version,
        )
        if updated is None:
            logger.warning("Interview run '%s' was not found in SQLite during completion.", run_id)
        else:
            logger.info(
                "Persisted scorecard for run '%s' (overall=%s, readiness=%s).",
                run_id,
                scorecard.overall_score,
                scorecard.readiness_score,
            )
    except Exception as exc:
        logger.warning("Could not save assigned scorecard (%s).", type(exc).__name__)
    finally:
        if conn is not None:
            conn.close()


# ── Context & Post-Interview Scoring ─────────────────────────────────────────


@dataclass
class InterviewContext:
    """Shared interview state passed across stages."""

    stage_start_time: float = field(default_factory=time.time)
    current_stage: Optional[InterviewStage] = None
    target_role: Optional[str] = None
    room: Optional[object] = field(default=None, repr=False)
    timeout_task: Optional[asyncio.Task] = field(default=None, repr=False)
    llm_provider: LLMProvider = LLMProvider.GROQ
    llm_model: Optional[str] = None
    difficulty: Difficulty = Difficulty.MEDIUM
    experience_level: ExperienceLevel = ExperienceLevel.ENTRY_LEVEL
    total_rounds: int = 1
    current_round: int = 1
    round_scores: list[InterviewScorecard] = field(default_factory=list)
    # Dynamic multi-round plan & run state
    plan: Optional[InterviewPlan] = None
    plan_id: Optional[str] = None
    assignment: beta_access.Assignment | None = field(default=None, repr=False)
    run_id: Optional[str] = None
    company: Optional[str] = None
    round_index: int = 0
    stage_index: int = 0
    start_round_index: int = 0
    max_rounds: Optional[int] = None
    focus_area: Optional[str] = None
    current_stage_title: str = ""
    transcript: list[dict[str, str]] = field(default_factory=list)
    verbatim_transcript: list[dict[str, Any]] = field(default_factory=list)
    api_keys: dict[str, str] = field(default_factory=dict, repr=False)

    def cancel_timeout(self) -> None:
        """Cancel any active stage timeout task so stale timers never fire after handoff."""
        task = self.timeout_task
        self.timeout_task = None
        if task is not None and hasattr(task, "done") and not task.done():
            task.cancel()

    def transition_to(self, stage: InterviewStage) -> None:
        """Atomically cancel the active stage timer and record the new stage."""
        self.cancel_timeout()
        self.current_stage = stage


def build_placeholder_scorecard(interview_ctx: InterviewContext) -> InterviewScorecard:
    """Deterministic fallback scorecard when LLM grading is skipped or unavailable."""
    role_label = interview_ctx.target_role or "AI Engineering"
    return InterviewScorecard(
        overall_score=0,
        readiness_score=0,
        strengths=[],
        areas_to_improve=[],
        next_steps=[
            f"Enable Phase 3 rubric scoring for {role_label} "
            f"({interview_ctx.experience_level}, {interview_ctx.difficulty})."
        ],
    )


def _resolve_grading_api_key(
    interview_ctx: InterviewContext,
    api_keys: Optional[dict[str, str]] = None,
) -> Optional[str]:
    """Find the LLM API key from explicit `api_keys`, `interview_ctx.api_keys`, or env."""
    for source in (api_keys, interview_ctx.api_keys):
        if isinstance(source, dict):
            key = _clean_optional_str(source.get("llm"))
            if key:
                return key
    config = _get_provider_config(interview_ctx.llm_provider)
    for env_name in config.api_key_envs:
        val = (os.getenv(env_name) or "").strip()
        if val:
            return val
    return None


def _format_transcript_summary(transcript: list[dict[str, str]]) -> str:
    """Render concise plain-text summary lines from recorded stage notes."""
    lines: list[str] = []
    for entry in transcript:
        round_label = entry.get("round_index", "?")
        stage_title = entry.get("stage_title") or entry.get("stage") or "Stage"
        summary = (entry.get("summary") or "").strip()
        if summary:
            lines.append(f"Round {round_label} — {stage_title}: {summary}")
    return "\n".join(lines)


def _extract_message_text(item: object) -> str:
    """Extract clean plain text from a LiveKit `ChatMessage` or history item (never audio)."""
    text_content = getattr(item, "text_content", None)
    if callable(text_content):
        text_content = text_content()
    if not isinstance(text_content, str):
        raw_content = getattr(item, "content", None)
        if isinstance(raw_content, str):
            text_content = raw_content
        elif isinstance(raw_content, list):
            text_content = " ".join(part for part in raw_content if isinstance(part, str))
    return (text_content or "").strip() if isinstance(text_content, str) else ""


def _record_verbatim_turn(
    interview_ctx: InterviewContext,
    *,
    role: str,
    text: str,
    timestamp: Optional[str] = None,
) -> None:
    """Append a finalized user/assistant spoken text turn to `interview_ctx.verbatim_transcript`."""
    if role not in ("user", "assistant"):
        return
    cleaned = " ".join(text.strip().split())
    if not cleaned:
        return
    if interview_ctx.verbatim_transcript:
        last = interview_ctx.verbatim_transcript[-1]
        if last.get("role") == role and last.get("text") == cleaned:
            return
    interview_ctx.verbatim_transcript.append(
        {
            "role": role,
            "text": cleaned[:4000],
            "timestamp": timestamp or db.utc_now_iso(),
            "round_index": max(1, int(interview_ctx.current_round or 1)),
            "stage": str(interview_ctx.current_stage or ""),
            "stage_title": interview_ctx.current_stage_title,
        }
    )


def _attach_transcript_listeners(session: object, interview_ctx: InterviewContext) -> None:
    """Subscribe to finalized LiveKit `AgentSession` conversation events to capture verbatim text."""
    on_fn = getattr(session, "on", None)
    if not callable(on_fn):
        return

    def _on_conversation_item_added(event: object) -> None:
        item = getattr(event, "item", None)
        if item is None:
            return
        role = getattr(item, "role", None)
        if role not in ("user", "assistant"):
            return
        text = _extract_message_text(item)
        if text:
            _record_verbatim_turn(interview_ctx, role=role, text=text)

    try:
        on_fn("conversation_item_added", _on_conversation_item_added)
    except Exception as exc:
        logger.debug("Could not attach conversation transcript listener (%s).", type(exc).__name__)


def _collect_session_dialogue(session: Optional[object]) -> list[dict[str, Any]]:
    """Safely extract spoken turns from `session.history.items` when present (fallback/backfill)."""
    history = getattr(session, "history", None)
    items = getattr(history, "items", None)
    if not isinstance(items, (list, tuple)):
        return []

    turns: list[dict[str, Any]] = []
    for item in items:
        role = getattr(item, "role", None)
        if role not in ("user", "assistant"):
            continue
        cleaned = " ".join(_extract_message_text(item).split())
        if cleaned:
            turns.append(
                {
                    "role": role,
                    "text": cleaned[:4000],
                    "timestamp": "",
                    "round_index": 1,
                    "stage": "",
                    "stage_title": "",
                }
            )
    return turns


def _format_verbatim_for_grading(
    turns: list[dict[str, Any]],
    max_chars: int = 24_000,
) -> str:
    """Render turn-by-turn verbatim dialogue for LLM grading within a safe prompt budget."""
    lines: list[str] = []
    total_chars = 0
    for turn in turns:
        role = turn.get("role")
        text = (turn.get("text") or "").strip()
        if role not in ("user", "assistant") or not text:
            continue
        speaker = "Candidate" if role == "user" else "Interviewer"
        stage_title = (turn.get("stage_title") or "").strip()
        round_idx = turn.get("round_index")
        prefix = f"[R{round_idx} · {stage_title}] " if stage_title and round_idx else ""
        line = f"{prefix}{speaker}: {text}"
        if total_chars + len(line) + 1 > max_chars:
            lines.append("[... transcript truncated for prompt budget ...]")
            break
        lines.append(line)
        total_chars += len(line) + 1
    return "\n".join(lines)


def _build_grading_messages(
    interview_ctx: InterviewContext,
    dialogue_turns: Optional[list[dict[str, Any]]] = None,
) -> list[dict[str, str]]:
    """Build system and user messages requesting a strict JSON `InterviewScorecard`."""
    role = interview_ctx.target_role or (
        interview_ctx.plan.role if interview_ctx.plan else "Software / AI Engineer"
    )
    company = interview_ctx.company or (
        interview_ctx.plan.company if interview_ctx.plan else None
    )
    system_prompt = (
        "You are an objective, calibrated technical interview evaluator. "
        "Grade the candidate's mock interview performance against the target role, "
        "experience level, difficulty bar, and stage evaluation criteria. "
        "When a verbatim turn-by-turn transcript is provided, ground your evaluation primarily "
        "in the candidate's actual spoken answers and cite concrete evidence. "
        "Respond with ONLY a single JSON object containing exactly these keys:\n"
        '{\n'
        '  "overall_score": <integer 0-100>,\n'
        '  "readiness_score": <integer 0-100>,\n'
        '  "category_scores": {\n'
        '    "technical_depth": <integer 0-100>,\n'
        '    "ai_system_design": <integer 0-100>,\n'
        '    "communication_structure": <integer 0-100>,\n'
        '    "debugging_problem_solving": <integer 0-100>,\n'
        '    "ownership_impact": <integer 0-100>\n'
        '  },\n'
        '  "strengths": [<2 to 4 concise concrete strengths>],\n'
        '  "areas_to_improve": [<2 to 4 concrete technical or communication gaps>],\n'
        '  "next_steps": [<2 to 4 actionable next study or practice steps>]\n'
        '}'
    )

    user_sections = [
        f"Target Role: {role}",
        f"Company: {company or 'General industry'}",
        f"Experience Level: {interview_ctx.experience_level}",
        f"Difficulty Bar: {interview_ctx.difficulty}",
    ]
    if interview_ctx.focus_area:
        user_sections.append(f"Focused Drill Target: {interview_ctx.focus_area}")

    if interview_ctx.plan is not None:
        if interview_ctx.plan.market_requirements:
            user_sections.append(
                "Market Requirements:\n- "
                + "\n- ".join(interview_ctx.plan.market_requirements[:6])
            )
        criteria_lines: list[str] = []
        for idx, round_bp in enumerate(_active_rounds(interview_ctx), start=1):
            for stage_bp in round_bp.stages:
                if stage_bp.evaluation_criteria:
                    criteria_lines.append(
                        f"Round {idx} ({stage_bp.title}): "
                        + "; ".join(stage_bp.evaluation_criteria)
                    )
        if criteria_lines:
            user_sections.append("Stage Evaluation Criteria:\n- " + "\n- ".join(criteria_lines))

    verbatim_turns = (
        dialogue_turns
        if dialogue_turns is not None
        else interview_ctx.verbatim_transcript
    )
    if verbatim_turns:
        formatted_dialogue = _format_verbatim_for_grading(verbatim_turns)
        if formatted_dialogue:
            user_sections.append(f"Verbatim Interview Transcript:\n{formatted_dialogue}")

    stage_notes = _format_transcript_summary(interview_ctx.transcript)
    if stage_notes:
        user_sections.append(f"Stage Notes & Candidate Summaries:\n{stage_notes}")

    return [
        {"role": "system", "content": system_prompt},
        {"role": "user", "content": "\n\n".join(user_sections)},
    ]


def _clamp_score(value: Any) -> int:
    if isinstance(value, bool):
        raise ValueError("Boolean is not a valid score")
    return max(0, min(100, int(round(float(value)))))


def _clean_str_list(value: Any) -> list[str]:
    if not isinstance(value, list):
        return []
    return [cleaned for item in value if isinstance(item, str) and (cleaned := item.strip())]


_CATEGORY_SCORE_ALIASES: dict[str, tuple[str, ...]] = {
    "technical_depth": ("technical_depth", "Technical Depth"),
    "ai_system_design": ("ai_system_design", "AI System Design & Trade-offs", "AI System Design"),
    "communication_structure": ("communication_structure", "Communication & Structure"),
    "debugging_problem_solving": ("debugging_problem_solving", "Debugging & Problem Solving"),
    "ownership_impact": ("ownership_impact", "Ownership & Impact"),
}


def _parse_category_scores(raw: Any) -> Optional[dict[str, int]]:
    if not isinstance(raw, dict) or not raw:
        return None
    normalized: dict[str, int] = {}
    for canonical, aliases in _CATEGORY_SCORE_ALIASES.items():
        value = None
        for alias in aliases:
            if alias in raw and raw[alias] is not None:
                value = raw[alias]
                break
        if value is None:
            return None
        try:
            normalized[canonical] = _clamp_score(value)
        except (TypeError, ValueError):
            return None
    return normalized


def _parse_scorecard_response(raw_text: str) -> InterviewScorecard:
    """Parse & validate an LLM JSON response into `InterviewScorecard` (with `json_repair`)."""
    cleaned = (raw_text or "").strip()
    if not cleaned:
        raise ValueError("Empty grading response")
    try:
        parsed = json.loads(cleaned)
    except ValueError:
        parsed = json_repair.loads(cleaned)

    if not isinstance(parsed, dict):
        raise ValueError("Grading response is not a JSON object")

    payload: dict[str, Any] = {
        "overall_score": _clamp_score(parsed.get("overall_score", 0)),
        "readiness_score": _clamp_score(parsed.get("readiness_score", 0)),
        "strengths": _clean_str_list(parsed.get("strengths")),
        "areas_to_improve": _clean_str_list(parsed.get("areas_to_improve")),
        "next_steps": _clean_str_list(parsed.get("next_steps")),
    }
    parsed_categories = _parse_category_scores(parsed.get("category_scores"))
    if parsed_categories is not None:
        payload["category_scores"] = parsed_categories

    return InterviewScorecard.model_validate(payload)


async def _grade_interview_transcript(
    interview_ctx: InterviewContext,
    api_keys: Optional[dict[str, str]] = None,
    *,
    dialogue_turns: Optional[list[dict[str, Any]]] = None,
    client: Optional[AsyncOpenAI] = None,
) -> InterviewScorecard:
    """Grade the interview transcript via the active LLM provider, with deterministic fallback."""
    effective_dialogue = (
        dialogue_turns
        if dialogue_turns is not None
        else interview_ctx.verbatim_transcript
    )
    if not interview_ctx.transcript and not effective_dialogue:
        return build_placeholder_scorecard(interview_ctx)

    llm_key = _resolve_grading_api_key(interview_ctx, api_keys)
    if client is None and not llm_key:
        logger.warning("No LLM API key available for scorecard grading; using fallback.")
        return build_placeholder_scorecard(interview_ctx)

    provider_cfg = _get_provider_config(interview_ctx.llm_provider)
    model = _resolve_llm_model(interview_ctx.llm_provider, interview_ctx.llm_model)
    messages = _build_grading_messages(interview_ctx, dialogue_turns=effective_dialogue)

    owns_client = client is None
    api_client = client or AsyncOpenAI(api_key=llm_key, base_url=provider_cfg.base_url)
    try:
        response = await api_client.chat.completions.create(
            model=model,
            messages=messages,
            response_format={"type": "json_object"},
            temperature=0.2,
        )
        choices = getattr(response, "choices", None) or []
        raw_content = getattr(getattr(choices[0], "message", None), "content", "") if choices else ""
        return _parse_scorecard_response(raw_content)
    except Exception as exc:
        logger.warning("Scorecard grading failed (%s). Using fallback.", type(exc).__name__)
        return build_placeholder_scorecard(interview_ctx)
    finally:
        if owns_client and hasattr(api_client, "close"):
            close_result = api_client.close()
            if inspect.isawaitable(close_result):
                await close_result


def _format_wrap_up_speech(scorecard: InterviewScorecard) -> str:
    """Format a concise 2-sentence voice wrap-up referencing the scorecard highlight."""
    if scorecard.strengths and scorecard.overall_score > 0:
        highlight = scorecard.strengths[0].rstrip(".")
        return (
            f"That wraps up our mock interview, and one standout highlight was {highlight}. "
            "Your written scorecard with detailed feedback and next steps is ready in the app."
        )
    if scorecard.overall_score > 0:
        return (
            f"That wraps up our mock interview, and you earned an overall score of "
            f"{scorecard.overall_score} out of 100. "
            "Check your written scorecard in the app for your full breakdown and next steps."
        )
    return (
        "That wraps up our mock interview, and thank you for working through each stage with me. "
        "You can review your written scorecard and next steps in the app now."
    )


async def _publish_stage_progress(
    interview_ctx: "InterviewContext",
    *,
    event: str,
    current_stage: str,
    stage_title: str,
    round_title: str = "",
    stage_index: int = 1,
    total_stages_in_round: int = 1,
    status: str = "active",
) -> None:
    """Publish a lightweight, secret-free stage progress update over the LiveKit data channel."""
    room = interview_ctx.room
    local_participant = getattr(room, "local_participant", None)
    publish_data = getattr(local_participant, "publish_data", None)
    if not callable(publish_data):
        return

    payload = {
        "type": "stage_update",
        "event": event,
        "current_round": max(1, int(interview_ctx.current_round or 1)),
        "total_rounds": max(1, int(interview_ctx.total_rounds or 1)),
        "round_title": round_title,
        "current_stage": str(current_stage),
        "stage_title": stage_title,
        "stage_index": max(1, int(stage_index or 1)),
        "total_stages_in_round": max(1, int(total_stages_in_round or 1)),
        "status": status,
    }
    encoded = json.dumps(payload, separators=(",", ":")).encode("utf-8")
    try:
        result = publish_data(encoded, reliable=True, topic=STAGE_PROGRESS_TOPIC)
        if inspect.isawaitable(result):
            await result
    except Exception as exc:
        logger.debug("Skipping stage progress publish (%s).", type(exc).__name__)


async def _finalize_and_score_interview(
    interview_ctx: InterviewContext,
    session: Optional[object] = None,
) -> InterviewScorecard:
    """Grade the completed interview, persist run results to SQLite, and speak a brief wrap-up."""
    if interview_ctx.current_stage in (
        InterviewStage.SCORING_FEEDBACK,
        InterviewStage.COMPLETED,
    ):
        if interview_ctx.round_scores:
            return interview_ctx.round_scores[-1]

    interview_ctx.transition_to(InterviewStage.SCORING_FEEDBACK)
    await _publish_stage_progress(
        interview_ctx,
        event="scoring",
        current_stage=str(InterviewStage.SCORING_FEEDBACK),
        stage_title="Scoring & Feedback",
        status="scoring",
    )
    verbatim_turns = (
        list(interview_ctx.verbatim_transcript)
        if interview_ctx.verbatim_transcript
        else _collect_session_dialogue(session)
    )
    scorecard = await _grade_interview_transcript(
        interview_ctx,
        interview_ctx.api_keys,
        dialogue_turns=verbatim_turns,
    )
    interview_ctx.round_scores.append(scorecard)

    transcript_summary = _format_transcript_summary(interview_ctx.transcript)
    completed_rounds = {
        entry.get("round_index")
        for entry in interview_ctx.transcript
        if entry.get("round_index")
    }
    rounds_completed = max(
        len(completed_rounds),
        min(interview_ctx.total_rounds, interview_ctx.current_round),
    )
    if interview_ctx.run_id:
        _persist_completed_run(
            run_id=interview_ctx.run_id,
            scorecard=scorecard,
            transcript_summary=transcript_summary,
            transcript=verbatim_turns,
            assignment=interview_ctx.assignment,
            stage_summaries=list(interview_ctx.transcript),
            rounds_completed=rounds_completed,
            rubric_version="v2" if scorecard.category_scores is not None else "v1",
        )

    interview_ctx.transition_to(InterviewStage.COMPLETED)
    await _publish_stage_progress(
        interview_ctx,
        event="complete",
        current_stage=str(InterviewStage.COMPLETED),
        stage_title="Interview Complete",
        status="completed",
    )
    if session is not None:
        await _call_maybe_async(session, "say", _format_wrap_up_speech(scorecard))
    return scorecard


# ── Base Stage ───────────────────────────────────────────────────────────────


class BaseInterviewStageAgent(Agent):
    """Shared stage plumbing: role-aware instructions, stage entry, and guarded safety timers."""

    STAGE_NAME: InterviewStage
    BASE_INSTRUCTIONS: str = ""

    def __init__(self, ctx: InterviewContext):
        self.ctx = ctx
        super().__init__(instructions=self._build_instructions())

    def _build_instructions(self) -> str:
        parts = [self.BASE_INSTRUCTIONS]
        if self.ctx.target_role:
            parts.append(f"The candidate is interviewing for a {self.ctx.target_role} role.")
        voice_note = _get_provider_config(self.ctx.llm_provider).voice_note
        if voice_note:
            parts.append(voice_note)
        return " ".join(parts)

    async def _sync_target_role_from_room(self) -> None:
        """Populate `target_role` from room metadata if it wasn't known at startup."""
        if self.ctx.target_role or self.ctx.room is None:
            return
        discovered_role = _extract_target_role(self.ctx.room)
        if not discovered_role:
            return

        self.ctx.target_role = discovered_role
        new_instructions = self._build_instructions()
        if callable(getattr(self, "update_instructions", None)):
            await _call_maybe_async(self, "update_instructions", new_instructions)
        else:
            self.instructions = new_instructions

    async def _enter_stage(self, stage_label: str, timeout_seconds: int) -> None:
        """Common stage entry: log banner, refresh role metadata, and start the safety timer."""
        logger.info("=== %s stage ===", stage_label)
        await self._sync_target_role_from_room()
        self._start_stage_timer(timeout_seconds)

    def _start_stage_timer(self, timeout: int) -> None:
        self.ctx.transition_to(self.STAGE_NAME)
        self.ctx.stage_start_time = time.time()
        self.ctx.timeout_task = asyncio.create_task(self._timeout_watcher(timeout))

    def _is_timer_still_valid(self, expected_start_time: float, timeout: int) -> bool:
        """Return True only if we are still in this stage and the full timeout elapsed."""
        if self.ctx.current_stage not in (None, self.STAGE_NAME):
            return False
        if self.ctx.stage_start_time != expected_start_time:
            return False
        return self.ctx.stage_start_time + timeout <= time.time()

    async def _timeout_watcher(self, timeout: int) -> None:
        """Sleep for `timeout` seconds, then trigger fallback if still in this stage."""
        expected_start = self.ctx.stage_start_time
        await asyncio.sleep(timeout)
        if not self._is_timer_still_valid(expected_start, timeout):
            return
        await self._on_stage_timeout()

    async def _on_stage_timeout(self) -> None:
        raise NotImplementedError


# ── Dynamic Multi-Round Stage Runner ─────────────────────────────────────────


class DynamicInterviewStageAgent(BaseInterviewStageAgent):
    """Executes one researched `StageBlueprint` inside a multi-round `InterviewPlan`."""

    def __init__(
        self,
        ctx: InterviewContext,
        *,
        round_index: Optional[int] = None,
        stage_index: Optional[int] = None,
    ):
        if ctx.plan is None:
            raise ValueError("DynamicInterviewStageAgent requires `ctx.plan` to be loaded.")
        active_rounds = _active_rounds(ctx)
        if not active_rounds:
            raise ValueError("InterviewPlan contains no playable rounds with stages.")

        resolved_round = ctx.round_index if round_index is None else round_index
        resolved_stage = ctx.stage_index if stage_index is None else stage_index
        if not (0 <= resolved_round < len(active_rounds)):
            raise IndexError(
                f"round_index {resolved_round} out of bounds for {len(active_rounds)} active round(s)."
            )
        round_bp = active_rounds[resolved_round]
        if not (0 <= resolved_stage < len(round_bp.stages)):
            raise IndexError(
                f"stage_index {resolved_stage} out of bounds for round {resolved_round} "
                f"({len(round_bp.stages)} stage(s))."
            )

        self.round_index = resolved_round
        self.stage_index = resolved_stage
        self.round_bp: RoundBlueprint = round_bp
        self.stage_bp: StageBlueprint = round_bp.stages[resolved_stage]
        self.STAGE_NAME = self.stage_bp.stage

        ctx.round_index = resolved_round
        ctx.stage_index = resolved_stage
        ctx.current_round = resolved_round + 1
        ctx.total_rounds = len(active_rounds)
        ctx.current_stage_title = self.stage_bp.title

        super().__init__(ctx)

    def _build_instructions(self) -> str:
        assert self.ctx.plan is not None
        plan = self.ctx.plan
        active_rounds = _active_rounds(self.ctx)
        role = self.ctx.target_role or plan.role
        company = self.ctx.company or plan.company
        level_label = str(self.ctx.experience_level).replace("_", " ")

        try:
            difficulty_enum = Difficulty(self.ctx.difficulty)
        except ValueError:
            difficulty_enum = Difficulty.MEDIUM
        difficulty_note = DIFFICULTY_MODIFIERS[difficulty_enum]

        role_clause = f"{role} at {company}" if company else role
        parts = [
            f"You are an expert AI voice interviewer conducting a live mock interview for a {role_clause} role "
            f"(candidate experience level: {level_label}).",
            f"CURRENT POSITION: Round {self.round_index + 1} of {len(active_rounds)} ({self.round_bp.title}) — "
            f"Stage {self.stage_index + 1} of {len(self.round_bp.stages)}: {self.stage_bp.title}.",
        ]
        if self.round_bp.rationale:
            parts.append(f"Round focus: {self.round_bp.rationale}")

        parts.append(difficulty_note)

        if self.ctx.focus_area:
            parts.append(
                f"FOCUSED DRILL TARGET: The candidate explicitly requested targeted practice on "
                f"'{self.ctx.focus_area}'. Prioritize probing this exact area with concrete scenarios, "
                "follow-ups, and constructive pressure before advancing."
            )

        if self.stage_bp.focus_topics:
            parts.append("Focus topics: " + "; ".join(self.stage_bp.focus_topics) + ".")
        if self.stage_bp.sample_questions:
            parts.append(
                "Sample questions to draw from: " + " | ".join(self.stage_bp.sample_questions) + "."
            )
        if self.stage_bp.evaluation_criteria:
            parts.append(
                "Evaluation criteria: " + "; ".join(self.stage_bp.evaluation_criteria) + "."
            )
        if plan.resume_highlights:
            parts.append(
                "Candidate resume highlights (weave naturally when relevant): "
                + "; ".join(plan.resume_highlights)
                + "."
            )
        if plan.resume_questions:
            parts.append(
                "Resume-grounded follow-up questions (use when relevant to this stage): "
                + " | ".join(plan.resume_questions)
                + "."
            )

        parts.append(
            "Ask one concise question at a time, listen patiently for complete answers, and never interrupt "
            "while the candidate is thinking. Once you have enough signal for this stage or the candidate "
            "is ready to move on, invoke the advance_stage tool with a concise candidate_summary capturing "
            "strengths and gaps. Never mention tool names aloud."
        )

        voice_note = _get_provider_config(self.ctx.llm_provider).voice_note
        if voice_note:
            parts.append(voice_note)

        return " ".join(parts)

    def _is_timer_still_valid(self, expected_start_time: float, timeout: int) -> bool:
        if (self.ctx.round_index, self.ctx.stage_index) != (self.round_index, self.stage_index):
            return False
        return super()._is_timer_still_valid(expected_start_time, timeout)

    def _next_position(self) -> Optional[tuple[int, int]]:
        """Return `(next_round_index, next_stage_index)` or `None` when the interview ends."""
        active_rounds = _active_rounds(self.ctx)
        if self.stage_index + 1 < len(self.round_bp.stages):
            return self.round_index, self.stage_index + 1
        if self.round_index + 1 < len(active_rounds):
            return self.round_index + 1, 0
        return None

    def _record_stage_note(self, candidate_summary: str, ended_by: str) -> None:
        summary = (candidate_summary or "").strip() or (
            "Stage time limit reached." if ended_by == "timeout" else "Stage completed."
        )
        self.ctx.transcript.append(
            {
                "round_index": str(self.round_index + 1),
                "round_title": self.round_bp.title,
                "round_type": str(self.round_bp.round_type),
                "stage_index": str(self.stage_index + 1),
                "stage": str(self.stage_bp.stage),
                "stage_title": self.stage_bp.title,
                "ended_by": ended_by,
                "summary": summary,
            }
        )

    def _build_entry_greeting(self) -> str:
        assert self.ctx.plan is not None
        active_rounds = _active_rounds(self.ctx)
        role = self.ctx.target_role or self.ctx.plan.role
        company = self.ctx.company or self.ctx.plan.company
        company_phrase = f" at {company}" if company else ""
        first_q = self.stage_bp.sample_questions[0] if self.stage_bp.sample_questions else ""
        prompt = f" {first_q}" if first_q else " Whenever you're ready, let's dive in."

        if self.round_index == 0 and self.stage_index == 0:
            if self.ctx.focus_area:
                return (
                    f"Hello! Welcome to your focused drill for the {role} role{company_phrase}, "
                    f"targeting {self.ctx.focus_area}. "
                    f"We'll dive straight into {self.stage_bp.title}.{prompt}"
                )
            if self.stage_bp.stage == InterviewStage.SELF_INTRO:
                return (
                    f"Hello! Welcome to your mock interview for the {role} role{company_phrase}. "
                    f"We'll begin Round 1 with {self.stage_bp.title}. "
                    "Could you start by introducing yourself and sharing a quick overview of your background?"
                )
            return (
                f"Hello! Welcome to your mock interview for the {role} role{company_phrase}. "
                f"We're starting Round 1, {self.stage_bp.title}.{prompt}"
            )

        if self.stage_index == 0:
            return (
                f"Welcome to Round {self.round_index + 1} of {len(active_rounds)}, "
                f"{self.round_bp.title}, focusing on {self.stage_bp.title}.{prompt}"
            )

        return f"Now let's focus on {self.stage_bp.title}.{prompt}"

    async def on_enter(self):
        active_rounds = _active_rounds(self.ctx)
        stage_label = (
            f"ROUND {self.round_index + 1}/{len(active_rounds)} ({self.round_bp.title}) — "
            f"STAGE {self.stage_index + 1}/{len(self.round_bp.stages)}: "
            f"{self.stage_bp.title} [{self.stage_bp.stage}]"
        )
        await self._enter_stage(stage_label, self.stage_bp.duration_seconds)
        await _publish_stage_progress(
            self.ctx,
            event="enter",
            current_stage=str(self.stage_bp.stage),
            stage_title=self.stage_bp.title,
            round_title=self.round_bp.title,
            stage_index=self.stage_index + 1,
            total_stages_in_round=len(self.round_bp.stages),
            status="active",
        )
        await _call_maybe_async(self.session, "say", self._build_entry_greeting())

    def _advance_context_to(self, next_round_idx: int, next_stage_idx: int) -> "DynamicInterviewStageAgent":
        active_rounds = _active_rounds(self.ctx)
        next_stage_bp = active_rounds[next_round_idx].stages[next_stage_idx]
        self.ctx.round_index = next_round_idx
        self.ctx.stage_index = next_stage_idx
        self.ctx.current_round = next_round_idx + 1
        self.ctx.transition_to(next_stage_bp.stage)
        return DynamicInterviewStageAgent(
            self.ctx,
            round_index=next_round_idx,
            stage_index=next_stage_idx,
        )

    @function_tool
    async def advance_stage(
        self,
        context: RunContext[InterviewContext],
        candidate_summary: str = "",
    ):
        """Advance to the next interview stage or round, or conclude and grade the interview."""
        self._record_stage_note(candidate_summary, ended_by="tool")
        next_pos = self._next_position()
        if next_pos is None:
            await _finalize_and_score_interview(self.ctx, getattr(self, "session", None))
            return None

        next_round_idx, next_stage_idx = next_pos
        next_agent = self._advance_context_to(next_round_idx, next_stage_idx)
        await _publish_stage_progress(
            self.ctx,
            event="advance",
            current_stage=str(next_agent.stage_bp.stage),
            stage_title=next_agent.stage_bp.title,
            round_title=next_agent.round_bp.title,
            stage_index=next_stage_idx + 1,
            total_stages_in_round=len(next_agent.round_bp.stages),
            status="active",
        )
        return (
            next_agent,
            f"Transitioning to Round {next_round_idx + 1}, {next_agent.stage_bp.title}.",
        )

    async def _on_stage_timeout(self):
        logger.warning(
            "Time-based fallback triggered for Round %d Stage %d (%s)",
            self.round_index + 1,
            self.stage_index + 1,
            self.stage_bp.title,
        )
        self._record_stage_note("", ended_by="timeout")
        next_pos = self._next_position()
        if next_pos is None:
            await _publish_stage_progress(
                self.ctx,
                event="timeout",
                current_stage=str(self.stage_bp.stage),
                stage_title=self.stage_bp.title,
                round_title=self.round_bp.title,
                stage_index=self.stage_index + 1,
                total_stages_in_round=len(self.round_bp.stages),
                status="active",
            )
            await _finalize_and_score_interview(self.ctx, getattr(self, "session", None))
            return

        next_round_idx, next_stage_idx = next_pos
        next_agent = self._advance_context_to(next_round_idx, next_stage_idx)
        await _publish_stage_progress(
            self.ctx,
            event="timeout",
            current_stage=str(next_agent.stage_bp.stage),
            stage_title=next_agent.stage_bp.title,
            round_title=next_agent.round_bp.title,
            stage_index=next_stage_idx + 1,
            total_stages_in_round=len(next_agent.round_bp.stages),
            status="active",
        )
        await _call_maybe_async(
            self.session,
            "say",
            "To keep us on schedule, let's wrap up this section and move forward.",
        )
        await _call_maybe_async(self.session, "update_agent", next_agent)


# ── Classic Stage 1: Self-Introduction ───────────────────────────────────────


class SelfIntroductionAgent(BaseInterviewStageAgent):
    STAGE_NAME = InterviewStage.SELF_INTRO
    BASE_INSTRUCTIONS = (
        "You are a professional and friendly AI mock interviewer. "
        "CURRENT STAGE: SELF-INTRODUCTION. "
        "Greet the candidate warmly and ask them to introduce themselves and give a quick overview of their background. "
        "Keep responses encouraging but concise. Do not dive deep into specific experiences yet. "
        "If the candidate gives only a short introduction, ask one brief follow-up before transitioning. "
        "Only call the move_to_past_experience tool after the candidate has clearly finished their self-introduction. "
        "Never interrupt while the candidate is still speaking or collecting their thoughts."
    )

    async def on_enter(self):
        self.ctx.current_stage_title = "Self Introduction"
        await self._enter_stage("SELF-INTRODUCTION", INTRO_TIMEOUT)
        await _publish_stage_progress(
            self.ctx,
            event="enter",
            current_stage=str(InterviewStage.SELF_INTRO),
            stage_title="Self Introduction",
            round_title="Intro & Background",
            stage_index=1,
            total_stages_in_round=2,
            status="active",
        )
        await self.session.say(
            "Hello! Thank you for joining this mock interview. "
            "Could you start by introducing yourself and telling me a bit about your background?"
        )

    @function_tool
    async def move_to_past_experience(self, context: RunContext[InterviewContext]):
        self.ctx.transition_to(InterviewStage.PAST_EXPERIENCE)
        await _publish_stage_progress(
            self.ctx,
            event="advance",
            current_stage=str(InterviewStage.PAST_EXPERIENCE),
            stage_title="Past Experience",
            round_title="Intro & Background",
            stage_index=2,
            total_stages_in_round=2,
            status="active",
        )
        next_agent = PastExperienceAgent(self.ctx)
        return next_agent, "Thank you. Now let's talk about a past project or role you're proud of."

    async def _on_stage_timeout(self):
        logger.warning("Time-based fallback triggered")
        await _publish_stage_progress(
            self.ctx,
            event="timeout",
            current_stage=str(InterviewStage.PAST_EXPERIENCE),
            stage_title="Past Experience",
            round_title="Intro & Background",
            stage_index=2,
            total_stages_in_round=2,
            status="active",
        )
        await self.session.say("To keep us on time, let's move into your past experience.")
        await _call_maybe_async(self.session, "update_agent", PastExperienceAgent(self.ctx))


# ── Classic Stage 2: Past Experience ─────────────────────────────────────────


class PastExperienceAgent(BaseInterviewStageAgent):
    STAGE_NAME = InterviewStage.PAST_EXPERIENCE
    BASE_INSTRUCTIONS = (
        "You are in the PAST EXPERIENCE stage. "
        "Have a natural conversation about one of the candidate's past projects or roles. "
        "Ask about their role, challenges they faced, what they learned, and the impact. "
        "Wait for complete answers before responding, especially if the candidate pauses mid-thought. "
        "Keep it conversational."
    )

    async def on_enter(self):
        self.ctx.current_stage_title = "Past Experience"
        await self._enter_stage("PAST EXPERIENCE", PAST_TIMEOUT)
        await _publish_stage_progress(
            self.ctx,
            event="enter",
            current_stage=str(InterviewStage.PAST_EXPERIENCE),
            stage_title="Past Experience",
            round_title="Intro & Background",
            stage_index=2,
            total_stages_in_round=2,
            status="active",
        )

    @function_tool
    async def conclude_interview(self, context: RunContext[InterviewContext]):
        self.ctx.transition_to(InterviewStage.COMPLETED)
        await _publish_stage_progress(
            self.ctx,
            event="complete",
            current_stage=str(InterviewStage.COMPLETED),
            stage_title="Interview Complete",
            round_title="Intro & Background",
            stage_index=2,
            total_stages_in_round=2,
            status="completed",
        )
        await self.session.say(
            "Thank you for your time. You shared some great examples. Good luck with your interviews!"
        )

    async def _on_stage_timeout(self):
        self.ctx.current_stage = InterviewStage.COMPLETED
        await _publish_stage_progress(
            self.ctx,
            event="timeout",
            current_stage=str(InterviewStage.COMPLETED),
            stage_title="Interview Complete",
            round_title="Intro & Background",
            stage_index=2,
            total_stages_in_round=2,
            status="completed",
        )
        await self.session.say(
            "We've had a good discussion. Thank you for sharing your experience. "
            "That wraps up our mock interview. You did well."
        )


# ── Entrypoint ───────────────────────────────────────────────────────────────


async def _monitor_assignment(ctx: JobContext, assignment: beta_access.Assignment):
    while True:
        await asyncio.sleep(10)
        try:
            if await asyncio.to_thread(assignment.active):
                continue
        except Exception:
            logger.warning("Unable to confirm beta access. Ending the session.")
        ctx.shutdown(reason="Interview access ended.")
        return


async def entrypoint(ctx: JobContext):
    """LiveKit always uses registered, single-use assignments for network rooms."""
    await _start_interview(ctx, hosted=True)


async def console_entrypoint(ctx: JobContext):
    """Only for the SDK's local, offline console mode."""
    await _start_interview(ctx, hosted=False)


async def _start_interview(ctx: JobContext, *, hosted: bool):
    # Step 1: Fail fast on invalid LLM_PROVIDER syntax, missing speech keys, or explicit env provider key.
    default_provider = _resolve_llm_provider()
    _require_env("DEEPGRAM_API_KEY")
    _require_env("ELEVENLABS_API_KEY")
    explicit_env_provider = bool((os.getenv("LLM_PROVIDER") or "").strip())
    if explicit_env_provider or not _has_any_llm_api_key():
        _load_api_keys(default_provider)

    # Step 2: Connect to the room, read compact metadata, and hydrate any saved plan/run from SQLite.
    session_config = await _connect_and_read_config(ctx, hosted=hosted)
    assignment = session_config.get("_assignment")
    if hosted and not assignment:
        raise PermissionError("An assigned room is required.")

    run_id = session_config.get("runId")
    run_record = _load_run_from_db(run_id, assignment) if run_id else None

    effective_provider = (
        session_config.get("llmProvider")
        or _parse_llm_provider(getattr(run_record, "llm_provider", None))
        or default_provider
    )
    effective_model = (
        session_config.get("llmModel")
        or _clean_model_id(getattr(run_record, "llm_model", None))
        or _resolve_llm_model(effective_provider)
    )
    effective_focus_area = (
        session_config.get("focusArea")
        or _clean_optional_str(getattr(run_record, "focus_area", None))
    )
    if effective_focus_area:
        session_config["focusArea"] = effective_focus_area[:200]

    api_keys = _load_api_keys(effective_provider)

    interview_ctx = _build_interview_context(
        session_config=session_config,
        room=ctx.room,
        llm_provider=effective_provider,
        llm_model=effective_model,
        api_keys=api_keys,
    )

    # Step 3: Build the voice pipeline session and attach verbatim transcript capture.
    session = _build_session(interview_ctx, api_keys)
    _attach_transcript_listeners(session, interview_ctx)

    # Step 4: Hand off to the dynamic researched plan runner or classic Stage 1 flow.
    initial_agent = _create_initial_agent(interview_ctx)
    if assignment:
        monitor = asyncio.create_task(_monitor_assignment(ctx, assignment))

        async def stop_monitor():
            monitor.cancel()
            with suppress(asyncio.CancelledError):
                await monitor

        ctx.add_shutdown_callback(stop_monitor)
    await session.start(agent=initial_agent, room=ctx.room, record=False)


def _load_api_keys(provider: LLMProvider = LLMProvider.GROQ) -> dict[str, str]:
    """Step 1: Fail fast if any required provider API key is missing."""
    config = _get_provider_config(provider)
    return {
        "llm": _require_any_env(config.api_key_envs),
        "deepgram": _require_env("DEEPGRAM_API_KEY"),
        "elevenlabs": _require_env("ELEVENLABS_API_KEY"),
    }


async def _connect_and_read_config(ctx: JobContext, *, hosted: bool = True) -> dict[str, Any]:
    """Step 2: Join the room, wait for the candidate, and parse compact session metadata."""
    await _call_maybe_async(ctx, "connect")
    participant = await _call_maybe_async(ctx, "wait_for_participant")
    if not hosted:
        return _extract_session_config(ctx.room, participant=participant)
    # Never combine fields from other participants or the room in hosted mode.
    config = _extract_session_config(None, participant=participant)
    config["_assignment"] = beta_access.claim_room(
        getattr(ctx.room, "name", ""), getattr(participant, "identity", ""),
        config.get("planId"), config.get("runId"),
    )
    return config


async def _connect_and_find_role(ctx: JobContext) -> Optional[str]:
    """Backwards-compatible wrapper returning only `targetRole` after connecting."""
    return (await _connect_and_read_config(ctx)).get("targetRole")


def _build_interview_context(
    *,
    session_config: dict[str, Any],
    room: object,
    llm_provider: LLMProvider,
    llm_model: Optional[str] = None,
    api_keys: dict[str, str],
) -> InterviewContext:
    """Hydrate `InterviewContext` from compact metadata and optional SQLite `InterviewPlan`."""
    plan_id = session_config.get("planId")
    run_id = session_config.get("runId")
    assignment = session_config.get("_assignment")
    plan = _load_plan_from_db(plan_id, assignment) if plan_id else None
    if assignment and plan_id and (not plan or plan.id != plan_id or not plan.rounds):
        raise PermissionError("The assigned interview is unavailable.")

    if plan is not None:
        playable_rounds = [round_bp for round_bp in plan.rounds if round_bp.stages]
        if playable_rounds:
            raw_start_idx = session_config.get("startRoundIndex")
            start_round_index = (
                max(0, min(int(raw_start_idx), len(playable_rounds) - 1))
                if raw_start_idx is not None
                else 0
            )
            remaining_rounds = len(playable_rounds) - start_round_index
            requested_rounds = session_config.get("totalRounds")
            if requested_rounds is not None:
                effective_rounds = max(1, min(requested_rounds, remaining_rounds))
            else:
                effective_rounds = max(1, min(plan.recommended_rounds, remaining_rounds))

            return InterviewContext(
                target_role=session_config.get("targetRole") or plan.role,
                room=room,
                assignment=assignment,
                llm_provider=llm_provider,
                llm_model=llm_model,
                difficulty=session_config.get("difficulty") or plan.difficulty,
                experience_level=session_config.get("experienceLevel") or plan.experience_level,
                total_rounds=effective_rounds,
                current_round=1,
                plan=plan,
                plan_id=plan.id,
                run_id=run_id,
                company=session_config.get("company") or plan.company,
                round_index=0,
                stage_index=0,
                start_round_index=start_round_index,
                max_rounds=effective_rounds,
                focus_area=session_config.get("focusArea"),
                api_keys=dict(api_keys),
            )
        if assignment:
            raise PermissionError("The assigned interview is unavailable.")
        logger.warning(
            "Loaded plan '%s' has no playable stages; falling back to classic intro flow.",
            plan_id,
        )
    elif plan_id:
        logger.warning(
            "Interview plan '%s' not found in SQLite; falling back to classic intro flow.",
            plan_id,
        )

    return InterviewContext(
        target_role=session_config.get("targetRole"),
        room=room,
        assignment=assignment,
        llm_provider=llm_provider,
        llm_model=llm_model,
        difficulty=session_config.get("difficulty") or Difficulty.MEDIUM,
        experience_level=session_config.get("experienceLevel") or ExperienceLevel.ENTRY_LEVEL,
        total_rounds=session_config.get("totalRounds") or 1,
        current_round=1,
        plan_id=plan_id,
        run_id=run_id,
        company=session_config.get("company"),
        focus_area=session_config.get("focusArea"),
        api_keys=dict(api_keys),
    )


def _create_initial_agent(interview_ctx: InterviewContext) -> BaseInterviewStageAgent:
    """Return `DynamicInterviewStageAgent` when a playable plan is hydrated, else classic Stage 1."""
    if interview_ctx.plan is not None and _active_rounds(interview_ctx):
        return DynamicInterviewStageAgent(interview_ctx, round_index=0, stage_index=0)
    return SelfIntroductionAgent(interview_ctx)


def _build_llm(
    provider: LLMProvider,
    api_keys: dict[str, str],
    model: Optional[str] = None,
) -> openai.LLM:
    """Build the OpenAI-compatible LLM client for the selected provider."""
    config = _get_provider_config(provider)
    resolved_model = _resolve_llm_model(provider, model)
    return openai.LLM(
        model=resolved_model,
        base_url=config.base_url,
        api_key=api_keys["llm"],
    )


def _build_session(interview_ctx: InterviewContext, api_keys: dict[str, str]) -> AgentSession:
    """Step 3: Wire the VAD -> STT -> LLM -> TTS pipeline with patient turn handling."""
    voice_id = (os.getenv("ELEVENLABS_VOICE_ID") or "").strip()
    tts_model = (os.getenv("ELEVENLABS_MODEL") or "").strip() or ELEVENLABS_MODEL
    tts_kwargs: dict[str, str] = {
        "model": tts_model,
        "api_key": api_keys["elevenlabs"],
    }
    if voice_id:
        tts_kwargs["voice_id"] = voice_id

    return AgentSession(
        userdata=interview_ctx,
        vad=silero.VAD.load(),
        stt=deepgram.STT(
            model=DEEPGRAM_MODEL,
            language="en-US",
            api_key=api_keys["deepgram"],
        ),
        llm=_build_llm(interview_ctx.llm_provider, api_keys, model=interview_ctx.llm_model),
        tts=elevenlabs.TTS(**tts_kwargs),
        turn_handling=TurnHandlingOptions(
            endpointing=EndpointingOptions(
                mode="fixed",
                min_delay=ENDPOINTING_MIN_DELAY,
                max_delay=ENDPOINTING_MAX_DELAY,
            ),
            interruption=InterruptionOptions(
                enabled=False,
                min_duration=MIN_INTERRUPTION_DURATION,
            ),
            preemptive_generation={"enabled": False},
        ),
    )


if __name__ == "__main__":
    run = console_entrypoint if sys.argv[1:2] == ["console"] else entrypoint
    cli.run_app(WorkerOptions(entrypoint_fnc=run))
