"""Shared data models, enums, and interview blueprints (Single Source of Truth).

Used by:
- `research.py` (Grok 4.7 `/v1/responses` strict Structured Outputs)
- `db.py` (SQLite persistence & `data/stage-data.json` snapshots)
- `agent.py` (LiveKit multi-round voice interviewer & scorecard grading)
"""

from __future__ import annotations

from enum import StrEnum
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field


# ── Core Enums (exact match with agent.py & frontend/lib/types.ts) ───────────


class InterviewRound(StrEnum):
    INTRO = "round_1_intro"
    TECHNICAL = "round_2_technical"
    SYSTEM_DESIGN = "round_3_system_design"
    BEHAVIORAL = "round_4_behavioral"


class InterviewStage(StrEnum):
    # Round 1 — Intro
    SELF_INTRO = "self_introduction"
    PAST_EXPERIENCE = "past_experience"

    # Rounds 2–4 — Technical, System Design, Behavioral
    ML_FUNDAMENTALS = "ml_fundamentals"
    AI_SYSTEM_DESIGN = "ai_system_design"
    BEHAVIORAL_DEEP_DIVE = "behavioral_deep_dive"

    # Wrap-up
    SCORING_FEEDBACK = "scoring_feedback"
    COMPLETED = "completed"


# Fallback blueprint when no researched InterviewPlan is attached
INTERVIEW_ROUNDS: dict[InterviewRound, tuple[InterviewStage, ...]] = {
    InterviewRound.INTRO: (
        InterviewStage.SELF_INTRO,
        InterviewStage.PAST_EXPERIENCE,
    ),
    InterviewRound.TECHNICAL: (
        InterviewStage.ML_FUNDAMENTALS,
    ),
    InterviewRound.SYSTEM_DESIGN: (
        InterviewStage.AI_SYSTEM_DESIGN,
    ),
    InterviewRound.BEHAVIORAL: (
        InterviewStage.BEHAVIORAL_DEEP_DIVE,
    ),
}


class Difficulty(StrEnum):
    EASY = "easy"
    MEDIUM = "medium"
    HARD = "hard"
    GRILL_ME = "grill_me"


class ExperienceLevel(StrEnum):
    INTERN = "intern"
    NEW_GRAD = "new_grad"
    ENTRY_LEVEL = "entry_level"
    JUNIOR = "junior"
    MID_LEVEL = "mid_level"
    SENIOR = "senior"


class LLMProvider(StrEnum):
    GROQ = "groq"
    GROK = "grok"
    GEMINI = "gemini"


LLM_PROVIDER_ALIASES: dict[str, LLMProvider] = {
    "xai": LLMProvider.GROK,
    "google": LLMProvider.GEMINI,
}


# Prompt modifiers injected into stage agents based on selected difficulty
DIFFICULTY_MODIFIERS: dict[Difficulty, str] = {
    Difficulty.EASY: (
        "DIFFICULTY STYLE (EASY): "
        "Keep the atmosphere warm, encouraging, and supportive. Ask clear, straightforward "
        "questions focused on core fundamentals. If the candidate hesitates or gets stuck, "
        "offer a brief gentle hint or scaffolding so they can build momentum and confidence."
    ),
    Difficulty.MEDIUM: (
        "DIFFICULTY STYLE (MEDIUM): "
        "Maintain a realistic, balanced industry interview bar. Ask clear primary questions "
        "and follow up constructively on trade-offs, reasoning, and concrete examples "
        "without being adversarial."
    ),
    Difficulty.HARD: (
        "DIFFICULTY STYLE (HARD): "
        "Hold a high technical bar with minimal hand-holding. Probe deeply into edge cases, "
        "failure modes, scalability bottlenecks, algorithmic complexity, and measurable impact. "
        "Challenge unstated assumptions directly and expect crisp, defensible reasoning."
    ),
    Difficulty.GRILL_ME: (
        "DIFFICULTY STYLE (GRILL ME): "
        "Run an intense, high-pressure stress-test interview while staying strictly professional. "
        "Relentlessly drill into weak spots, push back on hand-waving or buzzwords, demand "
        "concrete numbers, math, or architectural justification, and ask sharp skeptical "
        "follow-ups until the candidate proves real depth."
    ),
}


# ── Scorecard & Research Blueprints (Pydantic v2, strict extra="forbid") ─────


class CategoryScores(BaseModel):
    """Granular 0-100 rubric breakdown across five AI engineering dimensions."""

    model_config = ConfigDict(extra="forbid")

    technical_depth: int = Field(default=0, ge=0, le=100)
    ai_system_design: int = Field(default=0, ge=0, le=100)
    communication_structure: int = Field(default=0, ge=0, le=100)
    debugging_problem_solving: int = Field(default=0, ge=0, le=100)
    ownership_impact: int = Field(default=0, ge=0, le=100)


class InterviewScorecard(BaseModel):
    """End-of-interview evaluation rubric (strict Pydantic v2 model)."""

    model_config = ConfigDict(extra="forbid")

    overall_score: int = Field(default=0, ge=0, le=100)
    readiness_score: int = Field(default=0, ge=0, le=100)
    category_scores: CategoryScores | None = None
    strengths: list[str] = Field(default_factory=list)
    areas_to_improve: list[str] = Field(default_factory=list)
    next_steps: list[str] = Field(default_factory=list)


class StageBlueprint(BaseModel):
    """One timed interview stage inside a round."""

    model_config = ConfigDict(extra="forbid")

    stage: InterviewStage
    title: str
    duration_seconds: int = Field(ge=30, le=900)
    focus_topics: list[str]
    sample_questions: list[str]
    evaluation_criteria: list[str]


class RoundBlueprint(BaseModel):
    """One interview round (composed of one or more stages)."""

    model_config = ConfigDict(extra="forbid")

    round_type: InterviewRound
    title: str
    rationale: str
    stages: list[StageBlueprint]


class ResearchedInterviewPlan(BaseModel):
    """Strict Structured Outputs target schema for Grok 4.7 web-search research."""

    model_config = ConfigDict(extra="forbid")

    recommended_rounds: int = Field(ge=1, le=4)
    market_requirements: list[str]
    rounds: list[RoundBlueprint]
    resume_highlights: list[str]
    resume_questions: list[str]


class InterviewPlan(BaseModel):
    """Persisted interview plan combining user inputs, Grok research, and sources."""

    model_config = ConfigDict(extra="forbid")

    id: str
    cache_key: str
    role: str
    experience_level: ExperienceLevel
    experience_summary: str
    company: str | None = None
    difficulty: Difficulty = Difficulty.MEDIUM
    recommended_rounds: int = Field(ge=1, le=4)
    market_requirements: list[str]
    rounds: list[RoundBlueprint]
    resume_highlights: list[str] = Field(default_factory=list)
    resume_questions: list[str] = Field(default_factory=list)
    sources: list[str] = Field(default_factory=list)
    created_at: str
    expires_at: str


class TranscriptTurn(BaseModel):
    """Single verbatim text turn spoken during a voice interview (never audio)."""

    model_config = ConfigDict(extra="forbid")

    role: Literal["user", "assistant"]
    text: str
    timestamp: str = ""
    round_index: int = Field(default=1, ge=1)
    stage: str = ""
    stage_title: str = ""


class StageSummaryNote(BaseModel):
    """Structured per-stage interviewer summary note recorded on stage transition."""

    model_config = ConfigDict(extra="forbid")

    round_index: int = Field(default=1, ge=1)
    round_title: str = ""
    round_type: str = ""
    stage_index: int = Field(default=1, ge=1)
    stage: str = ""
    stage_title: str = ""
    ended_by: str = ""
    summary: str = ""


class InterviewRunRecord(BaseModel):
    """Single practice attempt tied to an InterviewPlan."""

    model_config = ConfigDict(extra="forbid")

    id: str
    plan_id: str
    difficulty: Difficulty
    status: Literal["in_progress", "completed", "abandoned"]
    scorecard: InterviewScorecard | None = None
    transcript_summary: str = ""
    transcript: list[TranscriptTurn] = Field(default_factory=list)
    stage_summaries: list[StageSummaryNote] = Field(default_factory=list)
    started_at: str
    completed_at: str | None = None
    llm_provider: str | None = None
    llm_model: str | None = None
    total_rounds: int = Field(default=1, ge=1, le=4)
    rounds_completed: int = Field(default=0, ge=0, le=4)
    focus_area: str | None = None
    rubric_version: str = "v1"


__all__ = [
    "CategoryScores",
    "DIFFICULTY_MODIFIERS",
    "Difficulty",
    "ExperienceLevel",
    "INTERVIEW_ROUNDS",
    "InterviewPlan",
    "InterviewRound",
    "InterviewRunRecord",
    "InterviewScorecard",
    "InterviewStage",
    "LLMProvider",
    "LLM_PROVIDER_ALIASES",
    "ResearchedInterviewPlan",
    "RoundBlueprint",
    "StageBlueprint",
    "StageSummaryNote",
    "TranscriptTurn",
]
