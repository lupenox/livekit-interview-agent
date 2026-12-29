"""No external services or real data. Exercise the registered LiveKit worker."""

from contextlib import closing
import json
import os
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, patch

import beta_access
import db
import models
from tests.test_agent import _load_agent_module, _make_sample_plan


class HostedAccessTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.worker, self.stubs = _load_agent_module()
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        env = {
            "MOCKMATE_PRIVATE_DIR": temporary.name,
            "INTERVIEW_DB_PATH": str(self.root / "legacy.db"),
            "GROQ_API_KEY": "test", "DEEPGRAM_API_KEY": "test", "ELEVENLABS_API_KEY": "test",
        }
        setting = patch.dict(os.environ, env, clear=True)
        setting.start()
        self.addCleanup(setting.stop)
        self.email = "alice@example.invalid"
        beta_access.set_access("invite", self.email)
        with closing(beta_access.registry()) as conn, conn:
            conn.execute("UPDATE members SET issuer='issuer',subject='subject',claimed_at=unixepoch()")
            member_id = conn.execute("SELECT id FROM members").fetchone()[0]
            self.private = self.root / member_id / "interviews.db"
            conn.execute(
                """INSERT INTO rooms(room,participant,member_id,plan_id,run_id,join_until)
                   VALUES('room','speaker',?,'plan','run',unixepoch()+300)""",
                (member_id,),
            )
        with closing(db.connect(self.private)) as conn:
            db.migrate(conn)
            db.save_plan(conn, _make_sample_plan(plan_id="plan"))
            db.create_run(conn, "plan", models.Difficulty.MEDIUM, run_id="run")
        self.stop = []
        self.participant = SimpleNamespace(identity="speaker", metadata=json.dumps({
            "targetRole": "Engineer", "planId": "plan", "runId": "run",
        }))
        self.ctx = SimpleNamespace(
            connect=AsyncMock(), wait_for_participant=AsyncMock(return_value=self.participant),
            room=SimpleNamespace(name="room", metadata="{}", remote_participants={}),
            add_shutdown_callback=self.stop.append,
        )

    async def asyncTearDown(self):
        for stop in self.stop:
            await stop()

    async def test_hosted_worker_binds_and_saves_only_to_assigned_db(self):
        await self.worker.entrypoint(self.ctx)
        session = self.stubs.session_class.instances[-1]
        candidate = session.userdata
        self.assertFalse(session.record)
        self.assertEqual(candidate.assignment.db_path, self.private)
        self.assertEqual(candidate.plan.id, "plan")
        sample_turns = [
            {
                "role": "assistant",
                "text": "Explain your retrieval pipeline.",
                "timestamp": "2026-12-28T00:00:00.000Z",
                "round_index": 1,
                "stage": "self_introduction",
                "stage_title": "Self Introduction",
            },
            {
                "role": "user",
                "text": "I used hybrid BM25 plus embeddings.",
                "timestamp": "2026-12-28T00:00:12.000Z",
                "round_index": 1,
                "stage": "self_introduction",
                "stage_title": "Self Introduction",
            },
        ]
        self.worker._persist_completed_run(
            "run",
            models.InterviewScorecard(overall_score=85),
            "sample",
            sample_turns,
            assignment=candidate.assignment,
            stage_summaries=[{"round_index": 1, "stage": "self_introduction", "summary": "sample"}],
            rounds_completed=1,
        )
        with closing(db.connect(self.private)) as conn:
            saved = db.get_run(conn, "run")
            self.assertEqual(saved.scorecard.overall_score, 85)
            self.assertEqual(len(saved.transcript), 2)
            self.assertEqual(saved.transcript[1].text, "I used hybrid BM25 plus embeddings.")
            self.assertEqual(len(saved.stage_summaries), 1)
        self.assertFalse((self.root / "legacy.db").exists())

    async def test_bad_room_participant_or_pair_never_starts_session(self):
        for fields in [("other", "speaker", "plan", "run"), ("room", "other", "plan", "run"),
                       ("room", "speaker", "other", "run"), ("room", "speaker", "plan", "other"),
                       ("room", "speaker", None, None)]:
            with self.assertRaises(PermissionError):
                beta_access.claim_room(*fields)
        self.ctx.room.metadata = self.participant.metadata
        self.participant.metadata = "{}"
        with self.assertRaises(PermissionError):
            await self.worker.entrypoint(self.ctx)
        self.assertEqual(self.stubs.session_class.instances, [])

    async def test_expiry_and_missing_plan_do_not_fall_back_to_legacy(self):
        with closing(beta_access.registry()) as conn, conn:
            conn.execute("UPDATE rooms SET join_until=0")
        with self.assertRaises(PermissionError):
            await self.worker.entrypoint(self.ctx)
        with closing(beta_access.registry()) as conn, conn:
            conn.execute("UPDATE rooms SET join_until=unixepoch()+300")
        with closing(db.connect(self.private)) as conn, conn:
            conn.execute("DELETE FROM interview_plans")
        with self.assertRaises(PermissionError):
            await self.worker.entrypoint(self.ctx)
        self.assertFalse((self.root / "legacy.db").exists())

    async def test_revocation_stops_reuse_and_prevents_writes(self):
        await self.worker.entrypoint(self.ctx)
        assignment = self.stubs.session_class.instances[-1].userdata.assignment
        self.assertTrue(assignment.active())
        with self.assertRaises(PermissionError):
            await self.worker.entrypoint(self.ctx)
        beta_access.set_access("revoke", self.email)
        self.assertFalse(assignment.active())
        self.worker._persist_completed_run("run", models.InterviewScorecard(),
                                           "discard", [], assignment=assignment)
        with closing(db.connect(self.private)) as conn:
            self.assertEqual(db.get_run(conn, "run").status, "in_progress")
        with self.assertRaises(ValueError):
            beta_access.set_access("invite", self.email)
        beta_access.set_access("restore", self.email)
        self.assertFalse(assignment.active())

    async def test_classic_interview_still_requires_its_own_grant(self):
        with closing(beta_access.registry()) as conn, conn:
            conn.execute("UPDATE rooms SET plan_id=NULL,run_id=NULL")
        self.participant.metadata = '{"targetRole":"Engineer"}'
        await self.worker.entrypoint(self.ctx)
        session = self.stubs.session_class.instances[-1]
        self.assertIsInstance(session.started_with["agent"], self.worker.SelfIntroductionAgent)
        self.assertTrue(session.userdata.assignment.active())
        self.assertFalse((self.root / "legacy.db").exists())

    async def test_hosted_worker_honors_persisted_run_provider_and_model_from_assigned_db(self):
        with closing(db.connect(self.private)) as conn:
            conn.execute(
                "UPDATE interview_runs SET llm_provider='gemini', llm_model='gemini-4-neon', "
                "focus_area='Debugging & Problem Solving — flaky evals' WHERE id='run'"
            )
            conn.commit()
        with patch.dict(os.environ, {"GEMINI_API_KEY": "gem-secret"}, clear=False):
            await self.worker.entrypoint(self.ctx)
        session = self.stubs.session_class.instances[-1]
        self.assertEqual(session.userdata.llm_provider, models.LLMProvider.GEMINI)
        self.assertEqual(session.userdata.llm_model, "gemini-4-neon")
        self.assertEqual(session.userdata.focus_area, "Debugging & Problem Solving — flaky evals")
        self.assertIn("FOCUSED DRILL TARGET", session.started_with["agent"].instructions)
        self.assertEqual(self.stubs.groq_llm.calls[-1]["model"], "gemini-4-neon")
        self.assertEqual(
            self.stubs.groq_llm.calls[-1]["base_url"],
            "https://generativelanguage.googleapis.com/v1beta/openai/",
        )
