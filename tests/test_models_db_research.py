"""Unit tests for models.py, db.py, resume_parser.py, and research.py.

Uses temporary SQLite databases, in-memory PDF generation via pypdf, and mocked
AsyncOpenAI responses — zero network calls and zero API spend.
"""

from __future__ import annotations

import base64
from datetime import datetime, timedelta, timezone
from enum import StrEnum
import io
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import types
import unittest
from unittest.mock import AsyncMock, patch

from openai.lib._pydantic import to_strict_json_schema
from pydantic import ValidationError
import pypdf
from pypdf.generic import DecodedStreamObject, DictionaryObject, NameObject

REPO_ROOT = Path(__file__).resolve().parents[1]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

import db
import models
from models import (
    CategoryScores,
    DIFFICULTY_MODIFIERS,
    Difficulty,
    ExperienceLevel,
    INTERVIEW_ROUNDS,
    InterviewPlan,
    InterviewRound,
    InterviewRunRecord,
    InterviewScorecard,
    InterviewStage,
    LLMProvider,
    LLM_PROVIDER_ALIASES,
    ResearchedInterviewPlan,
    RoundBlueprint,
    StageBlueprint,
    StageSummaryNote,
    TranscriptTurn,
)
import research
from resume_parser import extract_resume_text


# ── Helpers ──────────────────────────────────────────────────────────────────


def _make_sample_researched_plan(
    *,
    recommended_rounds: int = 2,
    include_resume: bool = False,
) -> ResearchedInterviewPlan:
    return ResearchedInterviewPlan(
        recommended_rounds=recommended_rounds,
        market_requirements=[
            "Strong Python and PyTorch fundamentals",
            "Practical LLM evaluation and retrieval-augmented generation (RAG) experience",
            "Clear communication of engineering trade-offs",
        ],
        rounds=[
            RoundBlueprint(
                round_type=InterviewRound.INTRO,
                title="Introduction & Project Background",
                rationale="Assess communication clarity and hands-on engineering ownership.",
                stages=[
                    StageBlueprint(
                        stage=InterviewStage.SELF_INTRO,
                        title="Self Introduction",
                        duration_seconds=90,
                        focus_topics=["Background", "Motivation for AI Engineering"],
                        sample_questions=[
                            "Tell me about yourself and why you are excited about AI engineering."
                        ],
                        evaluation_criteria=["Clarity", "Conciseness", "Role alignment"],
                    ),
                    StageBlueprint(
                        stage=InterviewStage.PAST_EXPERIENCE,
                        title="Past Project Deep Dive",
                        duration_seconds=180,
                        focus_topics=["Project ownership", "Iteration & debugging"],
                        sample_questions=[
                            "Walk me through an AI or software project you built from scratch."
                        ],
                        evaluation_criteria=["Technical ownership", "Learning velocity"],
                    ),
                ],
            ),
            RoundBlueprint(
                round_type=InterviewRound.TECHNICAL,
                title="Applied ML & AI Fundamentals",
                rationale="Verify core ML/LLM concepts appropriate for the candidate level.",
                stages=[
                    StageBlueprint(
                        stage=InterviewStage.ML_FUNDAMENTALS,
                        title="ML & LLM Fundamentals",
                        duration_seconds=240,
                        focus_topics=["Overfitting", "Embeddings", "RAG evaluation"],
                        sample_questions=[
                            "How would you evaluate whether a RAG pipeline is hallucinating?"
                        ],
                        evaluation_criteria=["Conceptual accuracy", "Structured reasoning"],
                    )
                ],
            ),
        ],
        resume_highlights=(
            ["Built RAG pipeline with 99.2% retrieval accuracy", "Published FastAPI service"]
            if include_resume
            else []
        ),
        resume_questions=(
            ["How did you measure 99.2% retrieval accuracy and avoid data leakage?"]
            if include_resume
            else []
        ),
    )


def _make_sample_plan(
    *,
    plan_id: str = "plan-1",
    cache_key: str = "cache-key-1",
    role: str = "AI Engineer",
    experience_level: ExperienceLevel = ExperienceLevel.INTERN,
    experience_summary: str = "No experience",
    company: str | None = "OpenAI",
    difficulty: Difficulty = Difficulty.MEDIUM,
    created_at: datetime | None = None,
    ttl_days: int = 14,
    include_resume: bool = False,
) -> InterviewPlan:
    now = created_at or datetime.now(timezone.utc)
    researched = _make_sample_researched_plan(include_resume=include_resume)
    return InterviewPlan(
        id=plan_id,
        cache_key=cache_key,
        role=role,
        experience_level=experience_level,
        experience_summary=experience_summary,
        company=company,
        difficulty=difficulty,
        recommended_rounds=researched.recommended_rounds,
        market_requirements=researched.market_requirements,
        rounds=researched.rounds,
        resume_highlights=researched.resume_highlights,
        resume_questions=researched.resume_questions,
        sources=["https://example.com/ai-interview-guide"],
        created_at=db.format_utc_iso(now),
        expires_at=db.format_utc_iso(now + timedelta(days=ttl_days)),
    )


def _build_in_memory_pdf(text: str) -> bytes:
    """Create a real, valid PDF document containing readable text using pypdf.PdfWriter."""
    writer = pypdf.PdfWriter()
    page = writer.add_blank_page(width=612, height=792)
    font = DictionaryObject(
        {
            NameObject("/Type"): NameObject("/Font"),
            NameObject("/Subtype"): NameObject("/Type1"),
            NameObject("/BaseFont"): NameObject("/Helvetica"),
        }
    )
    font_ref = writer._add_object(font)
    page[NameObject("/Resources")] = DictionaryObject(
        {NameObject("/Font"): DictionaryObject({NameObject("/F1"): font_ref})}
    )

    escaped = text.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")
    stream = DecodedStreamObject()
    stream.set_data(f"BT /F1 12 Tf 72 720 Td ({escaped}) Tj ET".encode("latin-1"))
    page[NameObject("/Contents")] = writer._add_object(stream)

    buffer = io.BytesIO()
    writer.write(buffer)
    return buffer.getvalue()


# ── Models Tests ─────────────────────────────────────────────────────────────


class ModelsTests(unittest.TestCase):
    def test_enums_and_constants_match_agent_contract_verbatim(self):
        for enum_cls in (
            InterviewStage,
            InterviewRound,
            Difficulty,
            ExperienceLevel,
            LLMProvider,
        ):
            self.assertTrue(issubclass(enum_cls, StrEnum))

        self.assertEqual(
            tuple(InterviewStage),
            (
                "self_introduction",
                "past_experience",
                "ml_fundamentals",
                "ai_system_design",
                "behavioral_deep_dive",
                "scoring_feedback",
                "completed",
            ),
        )
        self.assertEqual(
            tuple(InterviewRound),
            (
                "round_1_intro",
                "round_2_technical",
                "round_3_system_design",
                "round_4_behavioral",
            ),
        )
        self.assertEqual(tuple(Difficulty), ("easy", "medium", "hard", "grill_me"))
        self.assertEqual(
            tuple(ExperienceLevel),
            ("intern", "new_grad", "entry_level", "junior", "mid_level", "senior"),
        )
        self.assertEqual(tuple(LLMProvider), ("groq", "grok", "gemini"))
        self.assertEqual(
            LLM_PROVIDER_ALIASES,
            {"xai": LLMProvider.GROK, "google": LLMProvider.GEMINI},
        )
        self.assertEqual(set(INTERVIEW_ROUNDS), set(InterviewRound))
        self.assertEqual(set(DIFFICULTY_MODIFIERS), set(Difficulty))
        for diff, modifier in DIFFICULTY_MODIFIERS.items():
            self.assertTrue(modifier.strip(), f"Empty modifier for {diff}")

    def test_scorecard_defaults_and_strict_schemas(self):
        sc_a = InterviewScorecard()
        sc_b = InterviewScorecard()
        self.assertEqual(sc_a.overall_score, 0)
        self.assertEqual(sc_a.readiness_score, 0)
        self.assertEqual(sc_a.strengths, [])
        self.assertEqual(sc_a.areas_to_improve, [])
        self.assertEqual(sc_a.next_steps, [])
        self.assertIsNot(sc_a.strengths, sc_b.strengths)

        # Strict extra="forbid" produces additionalProperties: false for xAI strict mode
        for model_cls in (
            CategoryScores,
            StageBlueprint,
            RoundBlueprint,
            ResearchedInterviewPlan,
            InterviewPlan,
            InterviewScorecard,
            TranscriptTurn,
            StageSummaryNote,
            InterviewRunRecord,
        ):
            schema = to_strict_json_schema(model_cls)
            self.assertIs(schema.get("additionalProperties"), False)

        # Unknown fields rejected by strict models
        with self.assertRaises(ValidationError):
            InterviewScorecard(overall_score=80, unexpected_field="nope")  # type: ignore[call-arg]

        # Legacy scorecards without category_scores validate cleanly; new scorecards store all 5
        legacy_sc = InterviewScorecard.model_validate_json(
            '{"overall_score": 77, "readiness_score": 74, "strengths": ["Clear"], "areas_to_improve": [], "next_steps": []}'
        )
        self.assertIsNone(legacy_sc.category_scores)

        upgraded_sc = InterviewScorecard(
            overall_score=84,
            readiness_score=82,
            category_scores=CategoryScores(
                technical_depth=88,
                ai_system_design=72,
                communication_structure=90,
                debugging_problem_solving=80,
                ownership_impact=85,
            ),
        )
        self.assertEqual(upgraded_sc.category_scores.ai_system_design, 72)

        # Duration & bounds validation
        with self.assertRaises(ValidationError):
            StageBlueprint(
                stage=InterviewStage.SELF_INTRO,
                title="Too short",
                duration_seconds=10,
                focus_topics=[],
                sample_questions=[],
                evaluation_criteria=[],
            )
        with self.assertRaises(ValidationError):
            ResearchedInterviewPlan(
                recommended_rounds=5,
                market_requirements=[],
                rounds=[],
                resume_highlights=[],
                resume_questions=[],
            )


# ── Database & Migrations Tests ──────────────────────────────────────────────


class DatabaseTests(unittest.TestCase):
    def setUp(self):
        self.tmp_dir = tempfile.TemporaryDirectory()
        self.db_path = Path(self.tmp_dir.name) / "test_interviews.db"
        self.conn = db.connect(self.db_path)

    def tearDown(self):
        self.conn.close()
        self.tmp_dir.cleanup()

    def test_migrations_are_idempotent_and_wal_fk_enabled(self):
        first = db.migrate(self.conn)
        self.assertEqual(first, ["001_initial_schema.sql", "002_roadmap_features.sql"])

        second = db.migrate(self.conn)
        self.assertEqual(second, [])

        journal_mode = self.conn.execute("PRAGMA journal_mode;").fetchone()[0]
        self.assertEqual(journal_mode.lower(), "wal")
        fk_enabled = self.conn.execute("PRAGMA foreign_keys;").fetchone()[0]
        self.assertEqual(fk_enabled, 1)

        # Foreign key constraint prevents orphan runs
        with self.assertRaises(sqlite3.IntegrityError):
            db.create_run(self.conn, "nonexistent-plan-id", Difficulty.MEDIUM)

    def test_cache_key_normalization_and_resume_isolation(self):
        k1 = db.make_cache_key(
            "  AI   Engineer ", ExperienceLevel.INTERN, "No  Experience", " OpenAI ", False
        )
        k2 = db.make_cache_key(
            "ai engineer", "intern", "no experience", "openai", False
        )
        self.assertEqual(k1, k2)

        k_res_flag = db.make_cache_key(
            "AI Engineer", ExperienceLevel.INTERN, "No experience", "OpenAI", True
        )
        self.assertNotEqual(k1, k_res_flag)

        k_res_a = db.make_cache_key(
            "AI Engineer",
            ExperienceLevel.INTERN,
            "No experience",
            "OpenAI",
            True,
            resume_text="Built PyTorch vision model",
        )
        k_res_b = db.make_cache_key(
            "AI Engineer",
            ExperienceLevel.INTERN,
            "No experience",
            "OpenAI",
            True,
            resume_text="Built Rust compiler and CUDA kernels",
        )
        self.assertNotEqual(k_res_a, k_res_b)
        self.assertNotEqual(k_res_a, k_res_flag)

    def test_plan_crud_cache_ttl_and_upsert_preserves_runs(self):
        db.migrate(self.conn)
        now = datetime(2026, 12, 11, 20, 0, 0, tzinfo=timezone.utc)
        cache_key = db.make_cache_key("AI Engineer", ExperienceLevel.INTERN, "No experience", "OpenAI", False)

        plan = _make_sample_plan(
            plan_id="plan-ttl",
            cache_key=cache_key,
            created_at=now,
            ttl_days=7,
            include_resume=True,
        )
        db.save_plan(
            self.conn,
            plan,
            resume_filename="jane_resume.pdf",
            resume_summary={"highlights": plan.resume_highlights, "char_count": 420},
        )

        loaded = db.get_plan(self.conn, "plan-ttl")
        self.assertEqual(loaded, plan)
        self.assertIsNone(db.get_plan(self.conn, "missing-plan"))

        # Cache hit before expiry, miss after expiry
        hit = db.find_cached_plan(self.conn, cache_key, now=now + timedelta(days=6))
        self.assertEqual(hit, plan)
        miss = db.find_cached_plan(self.conn, cache_key, now=now + timedelta(days=8))
        self.assertIsNone(miss)

        # Updating an existing plan ID via save_plan must NOT cascade-delete child runs
        run = db.create_run(self.conn, plan.id, Difficulty.HARD, run_id="run-keep")
        updated_plan = plan.model_copy(update={"difficulty": Difficulty.GRILL_ME})
        db.save_plan(self.conn, updated_plan)
        self.assertIsNotNone(db.get_run(self.conn, run.id))

        # Explicit DELETE cascades cleanly to runs & resumes
        self.conn.execute("DELETE FROM interview_plans WHERE id = ?", (plan.id,))
        self.conn.commit()
        self.assertIsNone(db.get_run(self.conn, run.id))
        resume_count = self.conn.execute(
            "SELECT COUNT(*) FROM interview_resumes WHERE plan_id = ?", (plan.id,)
        ).fetchone()[0]
        self.assertEqual(resume_count, 0)

    def test_runs_lifecycle_and_list_plans_with_stats(self):
        db.migrate(self.conn)
        t1 = datetime(2026, 12, 10, 12, 0, 0, tzinfo=timezone.utc)
        t2 = datetime(2026, 12, 11, 12, 0, 0, tzinfo=timezone.utc)

        older_plan = _make_sample_plan(plan_id="plan-old", cache_key="k-old", role="ML Intern", created_at=t1)
        newer_plan = _make_sample_plan(
            plan_id="plan-new",
            cache_key="k-new",
            role="Senior AI Engineer",
            experience_level=ExperienceLevel.SENIOR,
            created_at=t2,
            include_resume=True,
        )
        db.save_plan(self.conn, older_plan)
        db.save_plan(
            self.conn,
            newer_plan,
            resume_filename="cv.md",
            resume_summary={"highlights": newer_plan.resume_highlights},
        )

        # Create 3 runs on newer_plan: 2 completed (score 88 then 79) + 1 in_progress
        r1 = db.create_run(
            self.conn,
            newer_plan.id,
            Difficulty.MEDIUM,
            run_id="run-1",
            llm_provider="gemini",
            llm_model="gemini-4-neon",
            total_rounds=2,
        )
        self.assertEqual(r1.status, "in_progress")
        self.assertIsNone(r1.scorecard)
        self.assertEqual(r1.llm_provider, "gemini")
        self.assertEqual(r1.llm_model, "gemini-4-neon")
        self.assertEqual(r1.total_rounds, 2)

        sc1 = InterviewScorecard(
            overall_score=88,
            readiness_score=84,
            strengths=["Clear explanations"],
            areas_to_improve=["Latency math"],
            next_steps=["Practice estimation"],
        )
        completed1 = db.complete_run(
            self.conn,
            r1.id,
            sc1,
            transcript_summary="Strong round 1 and 2.",
            transcript=[
                {
                    "role": "assistant",
                    "text": "Tell me about your RAG project.",
                    "timestamp": "2026-12-11T12:00:00.000Z",
                    "round_index": 1,
                    "stage": "self_introduction",
                    "stage_title": "Self Introduction",
                },
                {
                    "role": "user",
                    "text": "I built a hybrid retrieval system with BM25 and dense vectors.",
                    "timestamp": "2026-12-11T12:00:15.000Z",
                    "round_index": 1,
                    "stage": "self_introduction",
                    "stage_title": "Self Introduction",
                },
            ],
            stage_summaries=[{"round_index": 1, "stage": "self_introduction", "summary": "Concise intro"}],
            rounds_completed=2,
        )
        self.assertIsNotNone(completed1)
        assert completed1 is not None
        self.assertEqual(completed1.status, "completed")
        self.assertEqual(completed1.scorecard, sc1)
        self.assertIsNotNone(completed1.completed_at)
        self.assertEqual(len(completed1.transcript), 2)
        self.assertEqual(completed1.transcript[0].role, "assistant")
        self.assertEqual(completed1.transcript[1].role, "user")
        self.assertEqual(len(completed1.stage_summaries), 1)
        self.assertEqual(completed1.stage_summaries[0].summary, "Concise intro")
        self.assertEqual(completed1.rounds_completed, 2)

        r2 = db.create_run(self.conn, newer_plan.id, Difficulty.GRILL_ME, run_id="run-2")
        sc2 = InterviewScorecard(
            overall_score=79,
            readiness_score=91,
            strengths=["Stayed calm under pressure"],
            areas_to_improve=["Edge cases"],
            next_steps=["Review distributed caches"],
        )
        db.complete_run(self.conn, r2.id, sc2, transcript_summary="Tough grill_me session.")
        r3 = db.create_run(self.conn, newer_plan.id, Difficulty.EASY, run_id="run-3")

        # Unknown run returns None cleanly
        self.assertIsNone(db.complete_run(self.conn, "no-such-run", sc1))

        # list_runs returns newest first
        runs = db.list_runs(self.conn, plan_id=newer_plan.id)
        self.assertEqual([r.id for r in runs], [r3.id, r2.id, r1.id])
        self.assertEqual(len(db.list_runs(self.conn)), 3)

        # list_plans_with_stats orders newest plan first with accurate aggregates
        stats = db.list_plans_with_stats(self.conn)
        self.assertEqual([s["id"] for s in stats], ["plan-new", "plan-old"])

        new_stats = stats[0]
        self.assertEqual(new_stats["run_count"], 3)
        self.assertEqual(new_stats["completed_count"], 2)
        self.assertEqual(new_stats["best_overall_score"], 88)
        self.assertEqual(new_stats["best_readiness_score"], 91)
        self.assertEqual(new_stats["latest_score"], 79)
        self.assertTrue(new_stats["has_resume"])
        self.assertEqual(new_stats["plan"]["id"], newer_plan.id)

        old_stats = stats[1]
        self.assertEqual(old_stats["run_count"], 0)
        self.assertEqual(old_stats["completed_count"], 0)
        self.assertIsNone(old_stats["best_overall_score"])
        self.assertIsNone(old_stats["latest_score"])
        self.assertFalse(old_stats["has_resume"])

    def test_export_stage_data_json_atomic_write(self):
        plan = _make_sample_plan(plan_id="plan-export")
        out_path = Path(self.tmp_dir.name) / "nested" / "stage-data.json"
        written = db.export_stage_data_json(plan, path=out_path)
        self.assertEqual(written, out_path)
        self.assertTrue(out_path.is_file())
        parsed = InterviewPlan.model_validate_json(out_path.read_text(encoding="utf-8"))
        self.assertEqual(parsed, plan)

    def test_get_db_path_honors_env_override(self):
        custom = Path(self.tmp_dir.name) / "subdir" / "custom.db"
        with patch.dict(os.environ, {"INTERVIEW_DB_PATH": str(custom)}, clear=False):
            resolved = db.get_db_path()
        self.assertEqual(resolved, custom)
        self.assertTrue(custom.parent.is_dir())

    def test_local_settings_roundtrip(self):
        db.migrate(self.conn)
        self.assertIsNone(db.get_setting(self.conn, "display_alias"))
        db.set_setting(self.conn, "display_alias", "NeuralWolf")
        self.assertEqual(db.get_setting(self.conn, "display_alias"), "NeuralWolf")
        db.set_setting(self.conn, "display_alias", "MockMaster")
        self.assertEqual(db.get_setting(self.conn, "display_alias"), "MockMaster")


# ── Resume Parser Tests ──────────────────────────────────────────────────────


class ResumeParserTests(unittest.TestCase):
    def test_plain_text_cleaning_and_max_chars_cap(self):
        raw = "  Jane   Doe  \r\n\r\n\r\n  Built   RAG\tpipeline \n\n\n\nSkills: Python  "
        cleaned = extract_resume_text(raw_text=raw)
        self.assertEqual(cleaned, "Jane Doe\n\nBuilt RAG pipeline\n\nSkills: Python")

        capped = extract_resume_text(raw_text="A" * 500, max_chars=120)
        self.assertEqual(len(capped), 120)
        self.assertEqual(extract_resume_text(), "")

    def test_txt_and_markdown_file_bytes(self):
        md_bytes = "# Alex Kim\n\n- Built voice agent\n- Deployed on Kubernetes\n".encode("utf-8")
        out_md = extract_resume_text(file_bytes=md_bytes, filename="resume.md")
        self.assertIn("# Alex Kim", out_md)
        self.assertIn("Deployed on Kubernetes", out_md)

        txt_bytes = "\ufeffSummary:   3 years Python   \r\n\r\n\r\nProjects: LLM eval".encode("utf-8")
        out_txt = extract_resume_text(file_bytes=txt_bytes, filename="cv.TXT")
        self.assertEqual(out_txt, "Summary: 3 years Python\n\nProjects: LLM eval")

    def test_real_pdf_extraction_via_pypdf(self):
        pdf_bytes = _build_in_memory_pdf(
            "Jane Doe - Built RAG pipeline with 99.2 percent retrieval accuracy"
        )
        extracted = extract_resume_text(file_bytes=pdf_bytes, filename="jane_doe.pdf")
        self.assertIn("Jane Doe", extracted)
        self.assertIn("99.2 percent retrieval accuracy", extracted)

    def test_invalid_extension_and_corrupt_pdf_raise_clear_value_error(self):
        with self.assertRaisesRegex(ValueError, "Unsupported resume file type"):
            extract_resume_text(file_bytes=b"hello", filename="resume.docx")

        with self.assertRaisesRegex(ValueError, "filename"):
            extract_resume_text(file_bytes=b"hello", filename=None)

        with self.assertRaisesRegex(ValueError, "Could not read PDF resume"):
            extract_resume_text(file_bytes=b"not-a-valid-pdf", filename="broken.pdf")

        with self.assertRaisesRegex(ValueError, "empty"):
            extract_resume_text(file_bytes=b"", filename="empty.pdf")

        with self.assertRaisesRegex(ValueError, "max_chars"):
            extract_resume_text(raw_text="hi", max_chars=0)


# ── Research Engine & CLI Tests ──────────────────────────────────────────────


class ResearchEngineTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.tmp_dir = tempfile.TemporaryDirectory()
        self.db_path = Path(self.tmp_dir.name) / "research_test.db"
        self.stage_path = Path(self.tmp_dir.name) / "stage-data.json"

    def tearDown(self):
        self.tmp_dir.cleanup()

    async def test_research_happy_path_citations_caching_and_force_refresh(self):
        researched = _make_sample_researched_plan(recommended_rounds=4, include_resume=True)
        # Note: recommended_rounds=4 with 2 rounds -> must clamp to 2!
        fake_response = types.SimpleNamespace(
            output_parsed=researched,
            citations=[
                "https://openai.com/careers/",
                "https://example.com/ai-guide",
                "https://openai.com/careers/",  # duplicate
            ],
            output=[
                types.SimpleNamespace(
                    content=[
                        types.SimpleNamespace(
                            annotations=[
                                types.SimpleNamespace(url="https://example.com/rag-eval"),
                                types.SimpleNamespace(url="https://example.com/ai-guide"),
                            ]
                        )
                    ]
                )
            ],
        )

        parse_mock = AsyncMock(return_value=fake_response)
        fake_client = types.SimpleNamespace(
            responses=types.SimpleNamespace(parse=parse_mock),
            close=AsyncMock(),
        )

        pdf_bytes = _build_in_memory_pdf("Built RAG pipeline with 99.2 percent accuracy")

        with patch.dict(
            os.environ,
            {"XAI_API_KEY": "test-xai-key", "GROK_MODEL": "grok-4.7"},
            clear=False,
        ):
            with patch.object(research, "AsyncOpenAI", return_value=fake_client) as openai_cls:
                plan, from_cache = await research.research_interview_plan(
                    role="AI Engineer",
                    experience_level="intern",
                    experience_summary="No experience",
                    company="OpenAI",
                    difficulty="hard",
                    resume_file_bytes=pdf_bytes,
                    resume_filename="resume.pdf",
                    db_path=self.db_path,
                    stage_data_path=self.stage_path,
                )

                self.assertFalse(from_cache)
                openai_cls.assert_called_once_with(
                    api_key="test-xai-key",
                    base_url="https://api.x.ai/v1",
                )
                parse_mock.assert_awaited_once()
                call_kwargs = parse_mock.await_args.kwargs
                self.assertEqual(call_kwargs["model"], "grok-4.7")
                self.assertEqual(call_kwargs["tools"], [{"type": "web_search"}])
                self.assertEqual(call_kwargs["reasoning"], {"effort": "medium"})
                self.assertEqual(call_kwargs["extra_body"], {"max_turns": 4})
                self.assertIs(call_kwargs["store"], False)
                self.assertIs(call_kwargs["text_format"], ResearchedInterviewPlan)

                # Clamped from 4 -> 2 to match actual returned rounds
                self.assertEqual(plan.recommended_rounds, 2)
                self.assertEqual(plan.difficulty, Difficulty.HARD)
                self.assertEqual(
                    plan.sources,
                    [
                        "https://openai.com/careers/",
                        "https://example.com/ai-guide",
                        "https://example.com/rag-eval",
                    ],
                )
                self.assertTrue(plan.resume_highlights)
                self.assertTrue(self.stage_path.is_file())

                # Second identical call hits SQLite cache — zero additional API calls!
                cached_plan, cached_flag = await research.research_interview_plan(
                    role="  ai   engineer ",
                    experience_level="intern",
                    experience_summary="no experience",
                    company="openai",
                    difficulty="hard",
                    resume_file_bytes=pdf_bytes,
                    resume_filename="resume.pdf",
                    db_path=self.db_path,
                    stage_data_path=self.stage_path,
                )
                self.assertTrue(cached_flag)
                self.assertEqual(cached_plan.id, plan.id)
                self.assertEqual(parse_mock.await_count, 1)

                # force_refresh=True bypasses cache and calls Grok again
                refreshed_plan, refreshed_cached = await research.research_interview_plan(
                    role="AI Engineer",
                    experience_level="intern",
                    experience_summary="No experience",
                    company="OpenAI",
                    difficulty="hard",
                    resume_file_bytes=pdf_bytes,
                    resume_filename="resume.pdf",
                    force_refresh=True,
                    db_path=self.db_path,
                    stage_data_path=self.stage_path,
                )
                self.assertFalse(refreshed_cached)
                self.assertNotEqual(refreshed_plan.id, plan.id)
                self.assertEqual(parse_mock.await_count, 2)

    async def test_json_repair_fallback_when_output_parsed_is_none(self):
        valid_json = _make_sample_researched_plan().model_dump_json()
        # Wrap in markdown fences + inject a trailing comma to trigger json_repair
        broken_json = f"```json\n{valid_json[:-1]},}}\n```"

        fake_response = types.SimpleNamespace(
            output_parsed=None,
            output_text=broken_json,
            citations=["https://example.com/repaired-source"],
            output=[],
        )
        fake_client = types.SimpleNamespace(
            responses=types.SimpleNamespace(parse=AsyncMock(return_value=fake_response)),
        )

        plan, from_cache = await research.research_interview_plan(
            role="ML Engineer",
            experience_level="new_grad",
            experience_summary="1 internship",
            db_path=self.db_path,
            stage_data_path=self.stage_path,
            client=fake_client,
        )
        self.assertFalse(from_cache)
        self.assertEqual(plan.role, "ML Engineer")
        self.assertEqual(plan.sources, ["https://example.com/repaired-source"])
        self.assertEqual(len(plan.rounds), 2)

    async def test_parse_exception_falls_back_to_responses_create_and_json_repair(self):
        valid_json = _make_sample_researched_plan().model_dump_json()
        broken_json = f"Here is the plan:\n```json\n{valid_json[:-1]},}}\n```"

        parse_mock = AsyncMock(side_effect=json.JSONDecodeError("truncated", "{", 1))
        create_mock = AsyncMock(
            return_value=types.SimpleNamespace(
                output_text=broken_json,
                citations=["https://example.com/fallback-source"],
                output=[],
            )
        )
        fake_client = types.SimpleNamespace(
            responses=types.SimpleNamespace(parse=parse_mock, create=create_mock),
        )

        plan, from_cache = await research.research_interview_plan(
            role="Research Engineer",
            experience_level="mid_level",
            experience_summary="3 years PyTorch",
            db_path=self.db_path,
            stage_data_path=self.stage_path,
            client=fake_client,
        )
        self.assertFalse(from_cache)
        parse_mock.assert_awaited_once()
        create_mock.assert_awaited_once()
        self.assertEqual(plan.sources, ["https://example.com/fallback-source"])
        self.assertEqual(plan.recommended_rounds, 2)

    async def test_env_aliases_and_missing_api_key_error(self):
        researched = _make_sample_researched_plan()
        fake_client = types.SimpleNamespace(
            responses=types.SimpleNamespace(
                parse=AsyncMock(
                    return_value=types.SimpleNamespace(
                        output_parsed=researched, citations=[], output=[]
                    )
                )
            ),
            close=AsyncMock(),
        )
        with patch.dict(
            os.environ,
            {"GROK_API_KEY": "alias-key", "XAI_MODEL": "grok-4.7-fast"},
            clear=True,
        ):
            with patch.object(research, "AsyncOpenAI", return_value=fake_client) as openai_cls:
                await research.research_interview_plan(
                    role="AI Engineer",
                    db_path=self.db_path,
                    stage_data_path=self.stage_path,
                )
        openai_cls.assert_called_once_with(api_key="alias-key", base_url="https://api.x.ai/v1")
        self.assertEqual(fake_client.responses.parse.await_args.kwargs["model"], "grok-4.7-fast")

        with patch.dict(os.environ, {}, clear=True):
            with self.assertRaisesRegex(RuntimeError, "Missing XAI_API_KEY"):
                await research.research_interview_plan(
                    role="AI Engineer",
                    force_refresh=True,
                    db_path=self.db_path,
                    stage_data_path=self.stage_path,
                )

    async def test_rejects_round_with_zero_stages(self):
        bad_plan = ResearchedInterviewPlan(
            recommended_rounds=1,
            market_requirements=["Python"],
            rounds=[
                RoundBlueprint(
                    round_type=InterviewRound.INTRO,
                    title="Empty Round",
                    rationale="Invalid",
                    stages=[],
                )
            ],
            resume_highlights=[],
            resume_questions=[],
        )
        fake_response = types.SimpleNamespace(output_parsed=bad_plan, citations=[], output=[])
        fake_client = types.SimpleNamespace(
            responses=types.SimpleNamespace(parse=AsyncMock(return_value=fake_response)),
        )

        with self.assertRaisesRegex(RuntimeError, "zero stages"):
            await research.research_interview_plan(
                role="AI Engineer",
                db_path=self.db_path,
                stage_data_path=self.stage_path,
                client=fake_client,
            )

    def test_cli_stdin_json_cached_roundtrip_and_error_reporting(self):
        # Pre-seed cache in temp SQLite DB so subprocess runs with zero network calls!
        conn = db.connect(self.db_path)
        db.migrate(conn)
        pdf_bytes = _build_in_memory_pdf("CLI Resume Test - Distributed Systems")
        extracted = extract_resume_text(file_bytes=pdf_bytes, filename="cli.pdf")
        cache_key = db.make_cache_key(
            role="AI Engineer",
            experience_level=ExperienceLevel.INTERN,
            experience_summary="No experience",
            company="Anthropic",
            has_resume=True,
            resume_text=extracted,
        )
        seeded = _make_sample_plan(
            plan_id="plan-cli-cached",
            cache_key=cache_key,
            role="AI Engineer",
            experience_level=ExperienceLevel.INTERN,
            experience_summary="No experience",
            company="Anthropic",
            include_resume=True,
        )
        db.save_plan(conn, seeded)
        conn.close()

        payload = {
            "role": "AI Engineer",
            "experienceLevel": "intern",
            "experienceSummary": "No experience",
            "company": "Anthropic",
            "difficulty": "medium",
            "resumeFileBase64": base64.b64encode(pdf_bytes).decode("ascii"),
            "resumeFilename": "cli.pdf",
            "forceRefresh": False,
        }

        proc = subprocess.run(
            [
                sys.executable,
                "-m",
                "research",
                "--stdin-json",
                "--db-path",
                str(self.db_path),
                "--stage-data-path",
                str(self.stage_path),
            ],
            input=json.dumps(payload),
            text=True,
            capture_output=True,
            cwd=str(REPO_ROOT),
            check=False,
        )
        self.assertEqual(proc.returncode, 0, f"stderr was: {proc.stderr}")
        out = json.loads(proc.stdout)
        self.assertTrue(out["cached"])
        self.assertEqual(out["plan"]["id"], "plan-cli-cached")
        self.assertEqual(Path(out["stageDataPath"]), self.stage_path.resolve())
        self.assertTrue(self.stage_path.is_file())

        # Invalid payload returns non-zero with crisp JSON error on stderr
        err_proc = subprocess.run(
            [
                sys.executable,
                "-m",
                "research",
                "--stdin-json",
                "--db-path",
                str(self.db_path),
                "--stage-data-path",
                str(self.stage_path),
            ],
            input=json.dumps({"role": ""}),
            text=True,
            capture_output=True,
            cwd=str(REPO_ROOT),
            check=False,
        )
        self.assertNotEqual(err_proc.returncode, 0)
        self.assertEqual(err_proc.stdout.strip(), "")
        err_json = json.loads(err_proc.stderr)
        self.assertIn("error", err_json)
        self.assertIn("Target role", err_json["error"])

        # Corrupt PDF upload via CLI emits strictly clean JSON error on stderr (no pypdf log noise)
        bad_pdf_proc = subprocess.run(
            [
                sys.executable,
                "-m",
                "research",
                "--stdin-json",
                "--db-path",
                str(self.db_path),
                "--stage-data-path",
                str(self.stage_path),
            ],
            input=json.dumps(
                {
                    "role": "AI Engineer",
                    "resumeFileBase64": base64.b64encode(b"not-a-pdf").decode("ascii"),
                    "resumeFilename": "broken.pdf",
                }
            ),
            text=True,
            capture_output=True,
            cwd=str(REPO_ROOT),
            check=False,
        )
        self.assertNotEqual(bad_pdf_proc.returncode, 0)
        self.assertEqual(bad_pdf_proc.stdout.strip(), "")
        bad_pdf_err = json.loads(bad_pdf_proc.stderr)
        self.assertIn("Could not read PDF resume", bad_pdf_err["error"])


if __name__ == "__main__":
    unittest.main()
