from __future__ import annotations

from dataclasses import FrozenInstanceError
from enum import StrEnum
import importlib.util
import json
import os
from pathlib import Path
import sys
import tempfile
import types
import unittest
from unittest.mock import AsyncMock, patch

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))
AGENT_PATH = ROOT / "agent.py"

import db  # noqa: E402
import models  # noqa: E402


class _Options(dict):
    def __init__(self, **kwargs):
        super().__init__(kwargs)


class _RunContext:
    def __init__(self, userdata=None):
        self.userdata = userdata

    @classmethod
    def __class_getitem__(cls, _item):
        return cls


class _Agent:
    def __init__(self, *, instructions):
        self._instructions = instructions
        self.session = None

    @property
    def instructions(self):
        return self._instructions

    async def update_instructions(self, instructions):
        self._instructions = instructions


class _AgentSession:
    instances = []

    def __init__(self, **kwargs):
        self.kwargs = kwargs
        self.userdata = kwargs.get("userdata")
        self.started_with = None
        self.updated_agent = None
        self.__class__.instances.append(self)

    async def start(self, *, agent, room, record=True):
        self.record = record
        self.started_with = {"agent": agent, "room": room}

    def update_agent(self, agent):
        self.updated_agent = agent


class _Factory:
    def __init__(self, name):
        self.name = name
        self.calls = []

    def __call__(self, **kwargs):
        value = types.SimpleNamespace(factory=self.name, **kwargs)
        self.calls.append(kwargs)
        return value


class _VAD:
    calls = 0

    @classmethod
    def load(cls):
        cls.calls += 1
        return types.SimpleNamespace(factory="silero.VAD")


def _function_tool(func):
    return func


def _install_stubs():
    _AgentSession.instances = []
    _VAD.calls = 0

    deepgram_stt = _Factory("deepgram.STT")
    groq_llm = _Factory("openai.LLM")
    elevenlabs_tts = _Factory("elevenlabs.TTS")

    dotenv = types.ModuleType("dotenv")
    dotenv.load_dotenv = lambda: None

    agents = types.ModuleType("livekit.agents")
    agents.Agent = _Agent
    agents.AgentSession = _AgentSession
    agents.EndpointingOptions = _Options
    agents.InterruptionOptions = _Options
    agents.JobContext = object
    agents.RunContext = _RunContext
    agents.TurnHandlingOptions = _Options
    agents.WorkerOptions = _Options
    agents.function_tool = _function_tool
    agents.cli = types.SimpleNamespace(run_app=lambda _options: None)

    deepgram = types.ModuleType("livekit.plugins.deepgram")
    deepgram.STT = deepgram_stt
    elevenlabs = types.ModuleType("livekit.plugins.elevenlabs")
    elevenlabs.TTS = elevenlabs_tts
    openai = types.ModuleType("livekit.plugins.openai")
    openai.LLM = groq_llm
    silero = types.ModuleType("livekit.plugins.silero")
    silero.VAD = _VAD

    plugins = types.ModuleType("livekit.plugins")
    plugins.deepgram = deepgram
    plugins.elevenlabs = elevenlabs
    plugins.openai = openai
    plugins.silero = silero

    livekit = types.ModuleType("livekit")
    livekit.agents = agents
    livekit.plugins = plugins

    sys.modules.update(
        {
            "dotenv": dotenv,
            "livekit": livekit,
            "livekit.agents": agents,
            "livekit.plugins": plugins,
            "livekit.plugins.deepgram": deepgram,
            "livekit.plugins.elevenlabs": elevenlabs,
            "livekit.plugins.openai": openai,
            "livekit.plugins.silero": silero,
        }
    )

    return types.SimpleNamespace(
        deepgram_stt=deepgram_stt,
        groq_llm=groq_llm,
        elevenlabs_tts=elevenlabs_tts,
        session_class=_AgentSession,
        vad_class=_VAD,
    )


def _load_agent_module():
    stubs = _install_stubs()
    module_name = "agent_under_test"
    sys.modules.pop(module_name, None)
    spec = importlib.util.spec_from_file_location(module_name, AGENT_PATH)
    if spec is None or spec.loader is None:
        raise RuntimeError("Unable to load agent.py")
    module = importlib.util.module_from_spec(spec)
    sys.modules[module_name] = module
    spec.loader.exec_module(module)
    return module, stubs


class AgentConfigurationTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.agent, self.stubs = _load_agent_module()

    def test_require_env_returns_value_and_rejects_missing_key(self):
        with patch.dict(os.environ, {"GROQ_API_KEY": "test-groq"}, clear=True):
            self.assertEqual(self.agent._require_env("GROQ_API_KEY"), "test-groq")
            with self.assertRaisesRegex(RuntimeError, "Missing DEEPGRAM_API_KEY"):
                self.agent._require_env("DEEPGRAM_API_KEY")

    def test_groq_model_can_be_configured_without_source_edits(self):
        with patch.dict(os.environ, {"GROQ_MODEL": "  openai/gpt-oss-20b  "}, clear=True):
            llm = self.agent._build_llm(
                self.agent.LLMProvider.GROQ,
                {"llm": "groq-test-key"},
            )
        self.assertEqual(llm.model, "openai/gpt-oss-20b")
        self.assertEqual(llm.base_url, "https://api.groq.com/openai/v1")

        # Blank override falls back to the registry default model
        with patch.dict(os.environ, {"GROQ_MODEL": "   "}, clear=True):
            fallback_llm = self.agent._build_llm(
                self.agent.LLMProvider.GROQ,
                {"llm": "groq-test-key"},
            )
        self.assertEqual(
            fallback_llm.model,
            self.agent.LLM_PROVIDERS[self.agent.LLMProvider.GROQ].default_model,
        )

    def test_stage_agents_use_distinct_instructions(self):
        context = self.agent.InterviewContext(stage_start_time=1.0)
        intro = self.agent.SelfIntroductionAgent(context)
        past = self.agent.PastExperienceAgent(context)

        self.assertIn("SELF-INTRODUCTION", intro.instructions)
        self.assertIn("PAST EXPERIENCE", past.instructions)
        self.assertIn("short introduction", intro.instructions)
        self.assertIn("Wait for complete answers", past.instructions)
        self.assertIs(intro.ctx, context)
        self.assertIs(past.ctx, context)

    async def test_tool_transition_returns_past_experience_agent_without_userdata(self):
        context = self.agent.InterviewContext(stage_start_time=1.0)
        intro = self.agent.SelfIntroductionAgent(context)

        next_agent, message = await intro.move_to_past_experience(_RunContext())

        self.assertIsInstance(next_agent, self.agent.PastExperienceAgent)
        self.assertIs(next_agent.ctx, context)
        self.assertIn("past project or role", message)

    async def test_self_intro_on_enter_resets_timer_and_greets(self):
        context = self.agent.InterviewContext(stage_start_time=1.0)
        intro = self.agent.SelfIntroductionAgent(context)
        intro.session = types.SimpleNamespace(say=AsyncMock())
        scheduled = []

        def capture_task(coro):
            scheduled.append(coro)
            coro.close()
            return object()

        with (
            patch.object(self.agent.time, "time", return_value=50.0),
            patch.object(self.agent.asyncio, "create_task", side_effect=capture_task),
        ):
            await intro.on_enter()

        self.assertEqual(context.stage_start_time, 50.0)
        self.assertEqual(len(scheduled), 1)
        intro.session.say.assert_awaited_once()
        self.assertIn("introducing yourself", intro.session.say.await_args.args[0])

    async def test_self_intro_timeout_advances_agent(self):
        context = self.agent.InterviewContext(stage_start_time=10.0)
        intro = self.agent.SelfIntroductionAgent(context)
        intro.session = types.SimpleNamespace(
            say=AsyncMock(),
            update_agent=AsyncMock(),
        )

        with (
            patch.object(self.agent.asyncio, "sleep", new=AsyncMock()),
            patch.object(self.agent.time, "time", return_value=71.0),
        ):
            await intro._timeout_watcher(60)

        intro.session.say.assert_awaited_once()
        intro.session.update_agent.assert_awaited_once()
        updated_agent = intro.session.update_agent.await_args.args[0]
        self.assertIsInstance(updated_agent, self.agent.PastExperienceAgent)

    async def test_self_intro_timeout_does_not_advance_early(self):
        context = self.agent.InterviewContext(stage_start_time=10.0)
        intro = self.agent.SelfIntroductionAgent(context)
        intro.session = types.SimpleNamespace(
            say=AsyncMock(),
            update_agent=AsyncMock(),
        )

        with (
            patch.object(self.agent.asyncio, "sleep", new=AsyncMock()),
            patch.object(self.agent.time, "time", return_value=69.0),
        ):
            await intro._timeout_watcher(60)

        intro.session.say.assert_not_awaited()
        intro.session.update_agent.assert_not_awaited()

    async def test_past_experience_timeout_closes_with_feedback(self):
        context = self.agent.InterviewContext(stage_start_time=5.0)
        past = self.agent.PastExperienceAgent(context)
        past.session = types.SimpleNamespace(say=AsyncMock())

        with (
            patch.object(self.agent.asyncio, "sleep", new=AsyncMock()),
            patch.object(self.agent.time, "time", return_value=96.0),
        ):
            await past._timeout_watcher(90)

        past.session.say.assert_awaited_once()
        spoken = past.session.say.await_args.args[0]
        self.assertIn("wraps up our mock interview", spoken)

    async def test_console_entrypoint_builds_expected_voice_pipeline(self):
        room = object()
        ctx = types.SimpleNamespace(room=room)
        env = {
            "GROQ_API_KEY": "groq-test-key",
            "DEEPGRAM_API_KEY": "deepgram-test-key",
            "ELEVENLABS_API_KEY": "elevenlabs-test-key",
        }

        with patch.dict(os.environ, env, clear=True):
            await self.agent.console_entrypoint(ctx)

        self.assertEqual(self.stubs.vad_class.calls, 1)
        self.assertEqual(
            self.stubs.deepgram_stt.calls,
            [
                {
                    "model": "nova-3",
                    "language": "en-US",
                    "api_key": "deepgram-test-key",
                }
            ],
        )
        self.assertEqual(
            self.stubs.groq_llm.calls,
            [
                {
                    "model": "llama-3.3-70b-versatile",
                    "base_url": "https://api.groq.com/openai/v1",
                    "api_key": "groq-test-key",
                }
            ],
        )
        self.assertEqual(
            self.stubs.elevenlabs_tts.calls,
            [
                {
                    "model": self.agent.ELEVENLABS_MODEL,
                    "api_key": "elevenlabs-test-key",
                }
            ],
        )

        session = self.stubs.session_class.instances[-1]
        self.assertIs(session.started_with["room"], room)
        self.assertIsInstance(
            session.started_with["agent"], self.agent.SelfIntroductionAgent
        )
        self.assertIs(session.kwargs["userdata"], session.started_with["agent"].ctx)
        self.assertEqual(session.kwargs["turn_handling"]["endpointing"]["mode"], "fixed")
        self.assertEqual(session.kwargs["turn_handling"]["endpointing"]["min_delay"], 2.0)
        self.assertEqual(session.kwargs["turn_handling"]["endpointing"]["max_delay"], 6.0)
        self.assertFalse(session.kwargs["turn_handling"]["interruption"]["enabled"])
        self.assertEqual(
            session.kwargs["turn_handling"]["interruption"]["min_duration"], 1.0
        )
        self.assertFalse(
            session.kwargs["turn_handling"]["preemptive_generation"]["enabled"]
        )

    async def test_console_entrypoint_fails_before_provider_setup_when_key_is_missing(self):
        ctx = types.SimpleNamespace(room=object())
        env = {
            "GROQ_API_KEY": "groq-test-key",
            "DEEPGRAM_API_KEY": "deepgram-test-key",
        }

        with patch.dict(os.environ, env, clear=True):
            with self.assertRaisesRegex(RuntimeError, "Missing ELEVENLABS_API_KEY"):
                await self.agent.console_entrypoint(ctx)

        self.assertEqual(self.stubs.session_class.instances, [])

    async def test_stale_self_intro_timer_does_not_fire_after_stage_transition(self):
        context = self.agent.InterviewContext(stage_start_time=5.0)
        intro = self.agent.SelfIntroductionAgent(context)
        intro.session = types.SimpleNamespace(
            say=AsyncMock(),
            update_agent=AsyncMock(),
        )

        async def transition_during_sleep(_timeout):
            # Simulate the candidate finishing their intro at t=10s while the 60s timer sleeps
            await intro.move_to_past_experience(_RunContext())

        with (
            patch.object(self.agent.asyncio, "sleep", side_effect=transition_during_sleep),
            patch.object(self.agent.time, "time", return_value=70.0),
        ):
            await intro._timeout_watcher(60)

        intro.session.say.assert_not_awaited()
        intro.session.update_agent.assert_not_awaited()

    def test_extract_target_role_and_customize_instructions(self):
        participant = types.SimpleNamespace(metadata='{"targetRole": "Staff Backend Engineer"}')
        room = types.SimpleNamespace(
            metadata="",
            remote_participants={"p1": participant},
        )
        role = self.agent._extract_target_role(room)
        self.assertEqual(role, "Staff Backend Engineer")

        context = self.agent.InterviewContext(target_role=role)
        intro = self.agent.SelfIntroductionAgent(context)
        past = self.agent.PastExperienceAgent(context)
        self.assertIn("Staff Backend Engineer", intro.instructions)
        self.assertIn("Staff Backend Engineer", past.instructions)

    async def test_console_entrypoint_connects_and_waits_for_participant_metadata(self):
        participant = types.SimpleNamespace(metadata='{"targetRole": "ML Systems Engineer"}')
        room = types.SimpleNamespace(metadata="", remote_participants={})
        ctx = types.SimpleNamespace(
            room=room,
            connect=AsyncMock(),
            wait_for_participant=AsyncMock(return_value=participant),
        )
        env = {
            "GROQ_API_KEY": "groq-test-key",
            "DEEPGRAM_API_KEY": "deepgram-test-key",
            "ELEVENLABS_API_KEY": "elevenlabs-test-key",
        }

        with patch.dict(os.environ, env, clear=True):
            await self.agent.console_entrypoint(ctx)

        ctx.connect.assert_awaited_once()
        ctx.wait_for_participant.assert_awaited_once()
        session = self.stubs.session_class.instances[-1]
        started_agent = session.started_with["agent"]
        self.assertEqual(started_agent.ctx.target_role, "ML Systems Engineer")
        self.assertIn("ML Systems Engineer", started_agent.instructions)

    def test_interview_context_placeholder_defaults_and_scorecard_stub(self):
        ctx_a = self.agent.InterviewContext(target_role="AI Engineer")
        ctx_b = self.agent.InterviewContext()

        self.assertIs(ctx_a.difficulty, self.agent.Difficulty.MEDIUM)
        self.assertEqual(ctx_a.difficulty, "medium")
        self.assertIs(ctx_a.experience_level, self.agent.ExperienceLevel.ENTRY_LEVEL)
        self.assertEqual(ctx_a.experience_level, "entry_level")
        self.assertIs(ctx_a.llm_provider, self.agent.LLMProvider.GROQ)
        self.assertEqual(ctx_a.total_rounds, 1)
        self.assertEqual(ctx_a.current_round, 1)
        self.assertEqual(ctx_a.round_scores, [])
        self.assertIsNot(ctx_a.round_scores, ctx_b.round_scores)

        scorecard = self.agent.build_placeholder_scorecard(ctx_a)
        ctx_a.round_scores.append(scorecard)
        self.assertEqual(ctx_b.round_scores, [])
        self.assertIsInstance(scorecard, self.agent.InterviewScorecard)
        self.assertEqual(scorecard.overall_score, 0)
        self.assertEqual(scorecard.readiness_score, 0)
        self.assertEqual(scorecard.strengths, [])
        self.assertEqual(scorecard.areas_to_improve, [])
        self.assertTrue(scorecard.next_steps)
        self.assertIn("AI Engineer", scorecard.next_steps[0])

        self.assertEqual(
            tuple(self.agent.Difficulty), ("easy", "medium", "hard", "grill_me")
        )
        self.assertEqual(
            tuple(self.agent.ExperienceLevel),
            ("intern", "new_grad", "entry_level", "junior", "mid_level", "senior"),
        )
        self.assertEqual(
            self.agent.INTERVIEW_ROUNDS,
            {
                self.agent.InterviewRound.INTRO: (
                    self.agent.InterviewStage.SELF_INTRO,
                    self.agent.InterviewStage.PAST_EXPERIENCE,
                ),
                self.agent.InterviewRound.TECHNICAL: (
                    self.agent.InterviewStage.ML_FUNDAMENTALS,
                ),
                self.agent.InterviewRound.SYSTEM_DESIGN: (
                    self.agent.InterviewStage.AI_SYSTEM_DESIGN,
                ),
                self.agent.InterviewRound.BEHAVIORAL: (
                    self.agent.InterviewStage.BEHAVIORAL_DEEP_DIVE,
                ),
            },
        )
        self.assertEqual(
            self.agent.InterviewStage.SCORING_FEEDBACK, "scoring_feedback"
        )

    async def test_console_entrypoint_passes_optional_elevenlabs_voice_and_model_from_env(self):
        ctx = types.SimpleNamespace(room=object())
        env = {
            "GROQ_API_KEY": "groq-test-key",
            "DEEPGRAM_API_KEY": "deepgram-test-key",
            "ELEVENLABS_API_KEY": "elevenlabs-test-key",
            "ELEVENLABS_VOICE_ID": "  custom-voice-id  ",
            "ELEVENLABS_MODEL": " eleven_turbo_v2_5 ",
        }

        with patch.dict(os.environ, env, clear=True):
            await self.agent.console_entrypoint(ctx)

        self.assertEqual(
            self.stubs.elevenlabs_tts.calls,
            [
                {
                    "model": "eleven_turbo_v2_5",
                    "api_key": "elevenlabs-test-key",
                    "voice_id": "custom-voice-id",
                }
            ],
        )

    async def test_console_entrypoint_omits_elevenlabs_voice_id_when_unset_or_blank(self):
        ctx = types.SimpleNamespace(room=object())
        env = {
            "GROQ_API_KEY": "groq-test-key",
            "DEEPGRAM_API_KEY": "deepgram-test-key",
            "ELEVENLABS_API_KEY": "elevenlabs-test-key",
            "ELEVENLABS_VOICE_ID": "   ",
            "ELEVENLABS_MODEL": "   ",
        }

        with patch.dict(os.environ, env, clear=True):
            await self.agent.console_entrypoint(ctx)

        self.assertEqual(
            self.stubs.elevenlabs_tts.calls,
            [
                {
                    "model": self.agent.ELEVENLABS_MODEL,
                    "api_key": "elevenlabs-test-key",
                }
            ],
        )
        self.assertNotIn("voice_id", self.stubs.elevenlabs_tts.calls[0])

    async def test_console_entrypoint_builds_grok_pipeline_with_xai_api_key_without_groq_key(self):
        ctx = types.SimpleNamespace(room=object())
        env = {
            "LLM_PROVIDER": "grok",
            "XAI_API_KEY": "xai-test-key",
            "DEEPGRAM_API_KEY": "deepgram-test-key",
            "ELEVENLABS_API_KEY": "elevenlabs-test-key",
        }

        with patch.dict(os.environ, env, clear=True):
            await self.agent.console_entrypoint(ctx)

        self.assertEqual(
            self.stubs.groq_llm.calls,
            [
                {
                    "model": self.agent.LLM_PROVIDERS[
                        self.agent.LLMProvider.GROK
                    ].default_model,
                    "base_url": "https://api.x.ai/v1",
                    "api_key": "xai-test-key",
                }
            ],
        )
        session = self.stubs.session_class.instances[-1]
        started_agent = session.started_with["agent"]
        self.assertIs(started_agent.ctx.llm_provider, self.agent.LLMProvider.GROK)
        self.assertEqual(started_agent.ctx.llm_provider, "grok")
        self.assertIn(self.agent.GROK_VOICE_BEHAVIOR_NOTE, started_agent.instructions)

    async def test_console_entrypoint_supports_xai_alias_grok_key_alias_and_model_overrides(self):
        ctx = types.SimpleNamespace(room=object())
        env = {
            "LLM_PROVIDER": "  XAI  ",
            "GROK_API_KEY": "grok-alias-key",
            "GROK_MODEL": "  grok-4.7-fast  ",
            "DEEPGRAM_API_KEY": "deepgram-test-key",
            "ELEVENLABS_API_KEY": "elevenlabs-test-key",
        }

        with patch.dict(os.environ, env, clear=True):
            await self.agent.console_entrypoint(ctx)

        self.assertEqual(
            self.stubs.groq_llm.calls[-1],
            {
                "model": "grok-4.7-fast",
                "base_url": "https://api.x.ai/v1",
                "api_key": "grok-alias-key",
            },
        )
        session = self.stubs.session_class.instances[-1]
        self.assertIs(
            session.started_with["agent"].ctx.llm_provider,
            self.agent.LLMProvider.GROK,
        )

        # XAI_MODEL works as an env override when GROK_MODEL is blank/unset
        env_xai_model = {
            "LLM_PROVIDER": "grok",
            "XAI_API_KEY": "xai-key-2",
            "GROK_MODEL": "   ",
            "XAI_MODEL": " grok-4.7-beta ",
            "DEEPGRAM_API_KEY": "deepgram-test-key",
            "ELEVENLABS_API_KEY": "elevenlabs-test-key",
        }
        with patch.dict(os.environ, env_xai_model, clear=True):
            await self.agent.console_entrypoint(ctx)

        self.assertEqual(
            self.stubs.groq_llm.calls[-1],
            {
                "model": "grok-4.7-beta",
                "base_url": "https://api.x.ai/v1",
                "api_key": "xai-key-2",
            },
        )

    def test_resolve_llm_provider_defaults_blank_to_groq(self):
        with patch.dict(os.environ, {"LLM_PROVIDER": "   "}, clear=True):
            resolved = self.agent._resolve_llm_provider()
        self.assertIs(resolved, self.agent.LLMProvider.GROQ)
        self.assertEqual(resolved, "groq")

    async def test_console_entrypoint_fails_fast_on_invalid_llm_provider_before_connect_or_setup(self):
        ctx = types.SimpleNamespace(
            room=object(),
            connect=AsyncMock(),
            wait_for_participant=AsyncMock(),
        )
        env = {
            "LLM_PROVIDER": "unsupported-brain",
            "GROQ_API_KEY": "groq-test-key",
            "DEEPGRAM_API_KEY": "deepgram-test-key",
            "ELEVENLABS_API_KEY": "elevenlabs-test-key",
        }

        with patch.dict(os.environ, env, clear=True):
            with self.assertRaisesRegex(RuntimeError, r"groq.*grok"):
                await self.agent.console_entrypoint(ctx)

        ctx.connect.assert_not_awaited()
        ctx.wait_for_participant.assert_not_awaited()
        self.assertEqual(self.stubs.vad_class.calls, 0)
        self.assertEqual(self.stubs.session_class.instances, [])

    async def test_console_entrypoint_grok_fails_fast_when_xai_key_missing_before_connect(self):
        ctx = types.SimpleNamespace(
            room=object(),
            connect=AsyncMock(),
            wait_for_participant=AsyncMock(),
        )
        env = {
            "LLM_PROVIDER": "grok",
            "GROQ_API_KEY": "groq-should-not-satisfy-grok",
            "DEEPGRAM_API_KEY": "deepgram-test-key",
            "ELEVENLABS_API_KEY": "elevenlabs-test-key",
        }

        with patch.dict(os.environ, env, clear=True):
            with self.assertRaisesRegex(RuntimeError, "Missing XAI_API_KEY"):
                await self.agent.console_entrypoint(ctx)

        ctx.connect.assert_not_awaited()
        ctx.wait_for_participant.assert_not_awaited()
        self.assertEqual(self.stubs.vad_class.calls, 0)
        self.assertEqual(self.stubs.session_class.instances, [])

    async def test_grok_voice_behavior_note_wired_only_for_grok_across_stages_and_sync(self):
        # Default Groq: instructions are 100% unchanged and omit Grok behavior note.
        groq_room = types.SimpleNamespace(
            metadata='{"targetRole": "AI Systems Engineer"}',
            remote_participants={},
        )
        groq_ctx = self.agent.InterviewContext(room=groq_room)
        groq_intro = self.agent.SelfIntroductionAgent(groq_ctx)
        groq_past = self.agent.PastExperienceAgent(groq_ctx)
        self.assertEqual(groq_intro.instructions, groq_intro.BASE_INSTRUCTIONS)
        self.assertEqual(groq_past.instructions, groq_past.BASE_INSTRUCTIONS)
        self.assertNotIn(self.agent.GROK_VOICE_BEHAVIOR_NOTE, groq_intro.instructions)
        self.assertNotIn(self.agent.GROK_VOICE_BEHAVIOR_NOTE, groq_past.instructions)

        groq_intro.update_instructions = AsyncMock(wraps=groq_intro.update_instructions)
        await groq_intro._sync_target_role_from_room()
        expected_groq_synced = (
            f"{groq_intro.BASE_INSTRUCTIONS} "
            "The candidate is interviewing for a AI Systems Engineer role."
        )
        self.assertEqual(groq_intro.instructions, expected_groq_synced)
        self.assertNotIn(self.agent.GROK_VOICE_BEHAVIOR_NOTE, groq_intro.instructions)
        groq_intro.update_instructions.assert_awaited_once_with(expected_groq_synced)

        # Grok: behavior note present initially, after room role sync, and after stage handoff.
        grok_room = types.SimpleNamespace(
            metadata='{"targetRole": "AI Systems Engineer"}',
            remote_participants={},
        )
        grok_ctx = self.agent.InterviewContext(
            room=grok_room,
            llm_provider=self.agent.LLMProvider.GROK,
        )
        grok_intro = self.agent.SelfIntroductionAgent(grok_ctx)
        self.assertIn(self.agent.GROK_VOICE_BEHAVIOR_NOTE, grok_intro.instructions)

        grok_intro.update_instructions = AsyncMock(wraps=grok_intro.update_instructions)
        await grok_intro._sync_target_role_from_room()
        self.assertIn("AI Systems Engineer", grok_intro.instructions)
        self.assertIn(self.agent.GROK_VOICE_BEHAVIOR_NOTE, grok_intro.instructions)
        grok_intro.update_instructions.assert_awaited_once_with(grok_intro.instructions)

        next_agent, _ = await grok_intro.move_to_past_experience(_RunContext())
        self.assertIsInstance(next_agent, self.agent.PastExperienceAgent)
        self.assertIn("AI Systems Engineer", next_agent.instructions)
        self.assertIn(self.agent.GROK_VOICE_BEHAVIOR_NOTE, next_agent.instructions)

        # Also verify PastExperienceAgent directly when role sync runs during Stage 2.
        grok_past_ctx = self.agent.InterviewContext(
            room=grok_room,
            llm_provider=self.agent.LLMProvider.GROK,
        )
        grok_past = self.agent.PastExperienceAgent(grok_past_ctx)
        self.assertIn(self.agent.GROK_VOICE_BEHAVIOR_NOTE, grok_past.instructions)
        grok_past.update_instructions = AsyncMock(wraps=grok_past.update_instructions)
        await grok_past._sync_target_role_from_room()
        self.assertIn("AI Systems Engineer", grok_past.instructions)
        self.assertIn(self.agent.GROK_VOICE_BEHAVIOR_NOTE, grok_past.instructions)
        grok_past.update_instructions.assert_awaited_once_with(grok_past.instructions)

    def test_strenum_definitions_and_registry_completeness(self):
        for enum_cls in (
            self.agent.InterviewStage,
            self.agent.InterviewRound,
            self.agent.Difficulty,
            self.agent.ExperienceLevel,
            self.agent.LLMProvider,
        ):
            self.assertTrue(issubclass(enum_cls, StrEnum))

        self.assertEqual(
            tuple(self.agent.InterviewStage),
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
            tuple(self.agent.InterviewRound),
            (
                "round_1_intro",
                "round_2_technical",
                "round_3_system_design",
                "round_4_behavioral",
            ),
        )
        self.assertEqual(tuple(self.agent.LLMProvider), ("groq", "grok", "gemini"))
        self.assertEqual(
            self.agent.LLM_PROVIDER_ALIASES,
            {
                "xai": self.agent.LLMProvider.GROK,
                "google": self.agent.LLMProvider.GEMINI,
            },
        )

        # Registry completeness: every LLMProvider has a frozen LLMProviderConfig
        self.assertEqual(
            set(self.agent.LLM_PROVIDERS), set(self.agent.LLMProvider)
        )
        for provider, cfg in self.agent.LLM_PROVIDERS.items():
            self.assertIsInstance(cfg, self.agent.LLMProviderConfig)
            self.assertTrue(cfg.base_url.startswith("https://"))
            self.assertTrue(cfg.default_model)
            self.assertTrue(cfg.api_key_envs)
            with self.assertRaises(FrozenInstanceError):
                cfg.default_model = "mutated"
            # Raw string lookup works seamlessly with StrEnum keys
            self.assertIs(self.agent.LLM_PROVIDERS[provider.value], cfg)

        # Round blueprint completeness: every InterviewRound maps to valid InterviewStage(s)
        self.assertEqual(
            set(self.agent.INTERVIEW_ROUNDS), set(self.agent.InterviewRound)
        )
        for stages in self.agent.INTERVIEW_ROUNDS.values():
            self.assertTrue(stages)
            for stage in stages:
                self.assertIsInstance(stage, self.agent.InterviewStage)

        # Raw string llm_provider on InterviewContext resolves voice note cleanly via StrEnum
        raw_grok_agent = self.agent.SelfIntroductionAgent(
            self.agent.InterviewContext(llm_provider="grok")
        )
        self.assertIn(
            self.agent.GROK_VOICE_BEHAVIOR_NOTE, raw_grok_agent.instructions
        )

        # Unknown providers fail fast in helper lookups too
        with self.assertRaisesRegex(RuntimeError, r"groq.*grok.*gemini"):
            self.agent._load_api_keys("unknown-provider")
        with self.assertRaisesRegex(RuntimeError, r"groq.*grok.*gemini"):
            self.agent._build_llm("unknown-provider", {"llm": "key"})

    async def test_console_entrypoint_supports_gemini_provider_and_per_session_model_override(self):
        participant = types.SimpleNamespace(
            metadata=json.dumps(
                {
                    "targetRole": "AI Engineer",
                    "llmProvider": "gemini",
                    "llmModel": "gemini-4-carbon",
                }
            )
        )
        room = types.SimpleNamespace(metadata="", remote_participants={})
        ctx = types.SimpleNamespace(
            room=room,
            connect=AsyncMock(),
            wait_for_participant=AsyncMock(return_value=participant),
        )
        env = {
            "GROQ_API_KEY": "groq-default-key",
            "GEMINI_API_KEY": "gemini-test-key",
            "DEEPGRAM_API_KEY": "deepgram-test-key",
            "ELEVENLABS_API_KEY": "elevenlabs-test-key",
        }

        with patch.dict(os.environ, env, clear=True):
            await self.agent.console_entrypoint(ctx)

        self.assertEqual(
            self.stubs.groq_llm.calls[-1],
            {
                "model": "gemini-4-carbon",
                "base_url": "https://generativelanguage.googleapis.com/v1beta/openai/",
                "api_key": "gemini-test-key",
            },
        )
        session = self.stubs.session_class.instances[-1]
        started_agent = session.started_with["agent"]
        self.assertIs(started_agent.ctx.llm_provider, self.agent.LLMProvider.GEMINI)
        self.assertEqual(started_agent.ctx.llm_model, "gemini-4-carbon")
        self.assertIn(self.agent.GEMINI_VOICE_BEHAVIOR_NOTE, started_agent.instructions)

        # Missing GEMINI_API_KEY when session requests Gemini raises clear RuntimeError
        missing_env = {
            "GROQ_API_KEY": "groq-default-key",
            "DEEPGRAM_API_KEY": "deepgram-test-key",
            "ELEVENLABS_API_KEY": "elevenlabs-test-key",
        }
        with patch.dict(os.environ, missing_env, clear=True):
            with self.assertRaisesRegex(RuntimeError, "Missing GEMINI_API_KEY"):
                await self.agent.console_entrypoint(ctx)

    async def test_google_alias_and_grok_4_6_session_override(self):
        participant = types.SimpleNamespace(
            metadata=json.dumps({"llmProvider": "grok", "llmModel": "grok-4.6"})
        )
        ctx = types.SimpleNamespace(
            room=types.SimpleNamespace(metadata="", remote_participants={}),
            connect=AsyncMock(),
            wait_for_participant=AsyncMock(return_value=participant),
        )
        env = {
            "XAI_API_KEY": "xai-key-46",
            "DEEPGRAM_API_KEY": "deepgram-test-key",
            "ELEVENLABS_API_KEY": "elevenlabs-test-key",
        }
        with patch.dict(os.environ, env, clear=True):
            await self.agent.console_entrypoint(ctx)
        self.assertEqual(
            self.stubs.groq_llm.calls[-1],
            {
                "model": "grok-4.6",
                "base_url": "https://api.x.ai/v1",
                "api_key": "xai-key-46",
            },
        )

        with patch.dict(
            os.environ,
            {
                "LLM_PROVIDER": "google",
                "GOOGLE_API_KEY": "google-alias-key",
                "GEMINI_MODEL": "gemini-helium",
                "DEEPGRAM_API_KEY": "deepgram-test-key",
                "ELEVENLABS_API_KEY": "elevenlabs-test-key",
            },
            clear=True,
        ):
            await self.agent.console_entrypoint(types.SimpleNamespace(room=object()))
        self.assertEqual(
            self.stubs.groq_llm.calls[-1],
            {
                "model": "gemini-helium",
                "base_url": "https://generativelanguage.googleapis.com/v1beta/openai/",
                "api_key": "google-alias-key",
            },
        )


def _make_sample_plan(
    *,
    plan_id: str = "plan-ai-eng-1",
    role: str = "AI Engineer",
    company: str | None = "Acme AI",
    difficulty: models.Difficulty = models.Difficulty.MEDIUM,
    experience_level: models.ExperienceLevel = models.ExperienceLevel.ENTRY_LEVEL,
    recommended_rounds: int = 3,
) -> models.InterviewPlan:
    return models.InterviewPlan(
        id=plan_id,
        cache_key="cache-key-sample",
        role=role,
        experience_level=experience_level,
        experience_summary="1 year ML projects",
        company=company,
        difficulty=difficulty,
        recommended_rounds=recommended_rounds,
        market_requirements=["Python & PyTorch fluency", "LLM evaluation & RAG design"],
        rounds=[
            models.RoundBlueprint(
                round_type=models.InterviewRound.INTRO,
                title="Intro & Background",
                rationale="Calibrate background and communication clarity.",
                stages=[
                    models.StageBlueprint(
                        stage=models.InterviewStage.SELF_INTRO,
                        title="Self Introduction",
                        duration_seconds=60,
                        focus_topics=["Background", "Motivation"],
                        sample_questions=["Walk me through your background in AI."],
                        evaluation_criteria=["Concise narrative", "Clear motivation"],
                    ),
                    models.StageBlueprint(
                        stage=models.InterviewStage.PAST_EXPERIENCE,
                        title="Past Project Deep Dive",
                        duration_seconds=90,
                        focus_topics=["Production ownership", "Metrics"],
                        sample_questions=["Tell me about an ML system you shipped."],
                        evaluation_criteria=["Concrete impact", "Trade-off awareness"],
                    ),
                ],
            ),
            models.RoundBlueprint(
                round_type=models.InterviewRound.TECHNICAL,
                title="ML Fundamentals",
                rationale="Verify core ML and LLM engineering depth.",
                stages=[
                    models.StageBlueprint(
                        stage=models.InterviewStage.ML_FUNDAMENTALS,
                        title="Transformer & Eval Mechanics",
                        duration_seconds=120,
                        focus_topics=["Attention scaling", "Offline vs online evals"],
                        sample_questions=["How do you evaluate a RAG pipeline end to end?"],
                        evaluation_criteria=["Correct math/intuition", "Failure mode awareness"],
                    ),
                ],
            ),
            models.RoundBlueprint(
                round_type=models.InterviewRound.SYSTEM_DESIGN,
                title="AI System Design",
                rationale="Assess production inference architecture.",
                stages=[
                    models.StageBlueprint(
                        stage=models.InterviewStage.AI_SYSTEM_DESIGN,
                        title="Serving Architecture",
                        duration_seconds=180,
                        focus_topics=["Latency SLOs", "Caching & fallback"],
                        sample_questions=["Design a low-latency voice RAG assistant."],
                        evaluation_criteria=["End-to-end bottleneck analysis"],
                    ),
                ],
            ),
        ],
        resume_highlights=["Built hybrid BM25+vector RAG service serving 10k req/day"],
        resume_questions=["How did you cut p95 latency in your hybrid RAG pipeline?"],
        sources=["https://example.com/ai-engineer-loop"],
        created_at="2026-12-11T00:00:00.000Z",
        expires_at="2026-12-25T00:00:00.000Z",
    )


def _make_fake_openai_client(response_text: str | None = None, error: Exception | None = None):
    recorded_calls: list[dict] = []

    async def fake_create(**kwargs):
        recorded_calls.append(kwargs)
        if error is not None:
            raise error
        return types.SimpleNamespace(
            choices=[
                types.SimpleNamespace(
                    message=types.SimpleNamespace(content=response_text or "")
                )
            ]
        )

    client = types.SimpleNamespace(
        chat=types.SimpleNamespace(
            completions=types.SimpleNamespace(create=AsyncMock(side_effect=fake_create))
        ),
        close=AsyncMock(),
        recorded_calls=recorded_calls,
    )
    return client


class DynamicInterviewRunnerTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.agent, self.stubs = _load_agent_module()

    def test_models_reexports_match_single_source_of_truth(self):
        for symbol in (
            "InterviewStage",
            "InterviewRound",
            "Difficulty",
            "ExperienceLevel",
            "LLMProvider",
            "LLM_PROVIDER_ALIASES",
            "INTERVIEW_ROUNDS",
            "DIFFICULTY_MODIFIERS",
            "InterviewScorecard",
            "InterviewPlan",
            "RoundBlueprint",
            "StageBlueprint",
        ):
            self.assertIs(getattr(self.agent, symbol), getattr(models, symbol))

    def test_extract_session_config_priority_and_validation(self):
        participant = types.SimpleNamespace(
            metadata=json.dumps(
                {
                    "planId": "  plan-123  ",
                    "runId": "run-456",
                    "difficulty": "GRILL_ME",
                    "totalRounds": "2",
                }
            )
        )
        remote = types.SimpleNamespace(
            metadata=json.dumps(
                {
                    "planId": "should-not-override",
                    "targetRole": "  Applied AI Engineer ",
                    "experienceLevel": "new_grad",
                }
            )
        )
        room = types.SimpleNamespace(
            metadata=json.dumps(
                {
                    "targetRole": "Fallback Role",
                    "company": "Anthropic",
                    "totalRounds": 4,
                }
            ),
            remote_participants={"p1": remote},
        )

        cfg = self.agent._extract_session_config(room, participant=participant)
        self.assertEqual(cfg["planId"], "plan-123")
        self.assertEqual(cfg["runId"], "run-456")
        self.assertIs(cfg["difficulty"], self.agent.Difficulty.GRILL_ME)
        self.assertEqual(cfg["targetRole"], "Applied AI Engineer")
        self.assertIs(cfg["experienceLevel"], self.agent.ExperienceLevel.NEW_GRAD)
        self.assertEqual(cfg["totalRounds"], 2)
        self.assertEqual(cfg["company"], "Anthropic")
        self.assertEqual(
            self.agent._extract_target_role(room, participant=participant),
            "Applied AI Engineer",
        )

        # Invalid enum / int values and malformed JSON are ignored safely
        bad_room = types.SimpleNamespace(
            metadata="{not valid json",
            remote_participants={
                "p1": types.SimpleNamespace(
                    metadata=json.dumps(
                        {
                            "difficulty": "impossible_mode",
                            "experienceLevel": "ceo",
                            "totalRounds": True,
                            "targetRole": "   ",
                        }
                    )
                )
            },
        )
        self.assertEqual(self.agent._extract_session_config(bad_room), {})

    async def test_console_entrypoint_hydrates_saved_plan_from_sqlite_and_launches_dynamic_agent(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            db_path = Path(tmpdir) / "test.db"
            plan = _make_sample_plan(
                plan_id="plan-db-1",
                difficulty=models.Difficulty.MEDIUM,
                recommended_rounds=3,
            )
            conn = db.connect(db_path)
            try:
                db.migrate(conn)
                db.save_plan(conn, plan)
                run = db.create_run(conn, plan.id, models.Difficulty.GRILL_ME, run_id="run-db-1")
            finally:
                conn.close()

            participant = types.SimpleNamespace(
                metadata=json.dumps(
                    {
                        "planId": plan.id,
                        "runId": run.id,
                        "difficulty": "grill_me",
                        "totalRounds": 2,
                        "targetRole": "Senior AI Engineer",
                        "experienceLevel": "senior",
                        "company": "DeepMind",
                    }
                )
            )
            room = types.SimpleNamespace(metadata="", remote_participants={})
            ctx = types.SimpleNamespace(
                room=room,
                connect=AsyncMock(),
                wait_for_participant=AsyncMock(return_value=participant),
            )
            env = {
                "INTERVIEW_DB_PATH": str(db_path),
                "LLM_PROVIDER": "grok",
                "XAI_API_KEY": "xai-test-key",
                "DEEPGRAM_API_KEY": "deepgram-test-key",
                "ELEVENLABS_API_KEY": "elevenlabs-test-key",
            }

            with patch.dict(os.environ, env, clear=True):
                await self.agent.console_entrypoint(ctx)

            session = self.stubs.session_class.instances[-1]
            started_agent = session.started_with["agent"]
            self.assertIsInstance(started_agent, self.agent.DynamicInterviewStageAgent)
            self.assertEqual(started_agent.round_index, 0)
            self.assertEqual(started_agent.stage_index, 0)
            self.assertEqual(started_agent.ctx.plan_id, "plan-db-1")
            self.assertEqual(started_agent.ctx.run_id, "run-db-1")
            self.assertIs(started_agent.ctx.difficulty, self.agent.Difficulty.GRILL_ME)
            self.assertIs(started_agent.ctx.experience_level, self.agent.ExperienceLevel.SENIOR)
            self.assertEqual(started_agent.ctx.max_rounds, 2)
            self.assertEqual(started_agent.ctx.total_rounds, 2)
            self.assertEqual(started_agent.ctx.company, "DeepMind")
            self.assertEqual(started_agent.ctx.target_role, "Senior AI Engineer")

            # Verify instructions wire role, company, difficulty modifier, stage blueprint, resume & Grok voice note
            self.assertIn("Senior AI Engineer", started_agent.instructions)
            self.assertIn("DeepMind", started_agent.instructions)
            self.assertIn(
                self.agent.DIFFICULTY_MODIFIERS[self.agent.Difficulty.GRILL_ME],
                started_agent.instructions,
            )
            self.assertIn("Self Introduction", started_agent.instructions)
            self.assertIn("Walk me through your background in AI.", started_agent.instructions)
            self.assertIn("hybrid BM25+vector RAG", started_agent.instructions)
            self.assertIn("cut p95 latency", started_agent.instructions)
            self.assertIn(self.agent.GROK_VOICE_BEHAVIOR_NOTE, started_agent.instructions)

            # Missing planId in SQLite falls back gracefully to classic SelfIntroductionAgent
            missing_participant = types.SimpleNamespace(
                metadata=json.dumps({"planId": "does-not-exist", "targetRole": "ML Engineer"})
            )
            missing_ctx = types.SimpleNamespace(
                room=types.SimpleNamespace(metadata="", remote_participants={}),
                connect=AsyncMock(),
                wait_for_participant=AsyncMock(return_value=missing_participant),
            )
            with patch.dict(os.environ, env, clear=True):
                await self.agent.console_entrypoint(missing_ctx)

            fallback_agent = self.stubs.session_class.instances[-1].started_with["agent"]
            self.assertIsInstance(fallback_agent, self.agent.SelfIntroductionAgent)
            self.assertEqual(fallback_agent.ctx.target_role, "ML Engineer")

    async def test_difficulty_modifier_injection_grill_me_vs_easy_and_on_enter_timer(self):
        plan = _make_sample_plan()

        grill_ctx = self.agent.InterviewContext(
            plan=plan,
            plan_id=plan.id,
            target_role=plan.role,
            company=plan.company,
            difficulty=self.agent.Difficulty.GRILL_ME,
            llm_provider=self.agent.LLMProvider.GROQ,
        )
        easy_ctx = self.agent.InterviewContext(
            plan=plan,
            plan_id=plan.id,
            target_role=plan.role,
            company=plan.company,
            difficulty=self.agent.Difficulty.EASY,
            llm_provider=self.agent.LLMProvider.GROQ,
        )

        grill_agent = self.agent.DynamicInterviewStageAgent(grill_ctx)
        easy_agent = self.agent.DynamicInterviewStageAgent(easy_ctx)

        self.assertIn(
            self.agent.DIFFICULTY_MODIFIERS[self.agent.Difficulty.GRILL_ME],
            grill_agent.instructions,
        )
        self.assertNotIn(
            self.agent.DIFFICULTY_MODIFIERS[self.agent.Difficulty.EASY],
            grill_agent.instructions,
        )
        self.assertIn(
            self.agent.DIFFICULTY_MODIFIERS[self.agent.Difficulty.EASY],
            easy_agent.instructions,
        )
        self.assertNotIn(
            self.agent.DIFFICULTY_MODIFIERS[self.agent.Difficulty.GRILL_ME],
            easy_agent.instructions,
        )
        # Groq omits Grok voice note
        self.assertNotIn(self.agent.GROK_VOICE_BEHAVIOR_NOTE, grill_agent.instructions)

        # Verify on_enter starts timeout using stage_bp.duration_seconds and speaks opening greeting
        grill_agent.session = types.SimpleNamespace(say=AsyncMock())
        recorded_timeouts: list[int] = []

        def fake_start_timer(timeout: int):
            recorded_timeouts.append(timeout)

        with patch.object(grill_agent, "_start_stage_timer", side_effect=fake_start_timer):
            await grill_agent.on_enter()

        self.assertEqual(recorded_timeouts, [60])
        grill_agent.session.say.assert_awaited_once()
        spoken = grill_agent.session.say.await_args.args[0]
        self.assertIn("AI Engineer", spoken)
        self.assertIn("Acme AI", spoken)

    async def test_multi_round_advancement_tool_and_timeout_persists_scorecard_to_sqlite(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            db_path = Path(tmpdir) / "multi_round.db"
            plan = _make_sample_plan(plan_id="plan-multi-1", recommended_rounds=3)
            conn = db.connect(db_path)
            try:
                db.migrate(conn)
                db.save_plan(conn, plan)
                run = db.create_run(conn, plan.id, models.Difficulty.HARD, run_id="run-multi-1")
            finally:
                conn.close()

            interview_ctx = self.agent.InterviewContext(
                target_role=plan.role,
                company=plan.company,
                difficulty=self.agent.Difficulty.HARD,
                experience_level=plan.experience_level,
                llm_provider=self.agent.LLMProvider.GROK,
                plan=plan,
                plan_id=plan.id,
                run_id=run.id,
                max_rounds=2,  # Trim 3-round plan to 2 rounds (Round 1: 2 stages, Round 2: 1 stage)
                api_keys={"llm": "xai-test-key"},
            )

            # 1) Round 1, Stage 1 -> advance via tool call to Round 1, Stage 2
            stage_0_0 = self.agent.DynamicInterviewStageAgent(interview_ctx)
            stage_0_0.session = types.SimpleNamespace(say=AsyncMock(), update_agent=AsyncMock())

            next_agent_0_1, handoff_msg = await stage_0_0.advance_stage(
                _RunContext(),
                candidate_summary="Clear intro covering ML degree and RAG project.",
            )
            self.assertIsInstance(next_agent_0_1, self.agent.DynamicInterviewStageAgent)
            self.assertEqual((next_agent_0_1.round_index, next_agent_0_1.stage_index), (0, 1))
            self.assertEqual(next_agent_0_1.stage_bp.stage, self.agent.InterviewStage.PAST_EXPERIENCE)
            self.assertIn("Past Project Deep Dive", handoff_msg)
            self.assertEqual(len(interview_ctx.transcript), 1)
            self.assertEqual(interview_ctx.transcript[0]["ended_by"], "tool")

            # Stale timeout on stage (0, 0) must NOT fire after handoff to (0, 1)
            with (
                patch.object(self.agent.asyncio, "sleep", new=AsyncMock()),
                patch.object(self.agent.time, "time", return_value=interview_ctx.stage_start_time + 200),
            ):
                await stage_0_0._timeout_watcher(60)
            stage_0_0.session.update_agent.assert_not_awaited()

            # 2) Round 1, Stage 2 -> advance via timeout watcher to Round 2, Stage 1
            next_agent_0_1.session = types.SimpleNamespace(say=AsyncMock(), update_agent=AsyncMock())
            interview_ctx.stage_start_time = 100.0
            with (
                patch.object(self.agent.asyncio, "sleep", new=AsyncMock()),
                patch.object(self.agent.time, "time", return_value=200.0),
            ):
                await next_agent_0_1._timeout_watcher(90)

            next_agent_0_1.session.say.assert_awaited_once()
            next_agent_0_1.session.update_agent.assert_awaited_once()
            stage_1_0 = next_agent_0_1.session.update_agent.await_args.args[0]
            self.assertIsInstance(stage_1_0, self.agent.DynamicInterviewStageAgent)
            self.assertEqual((stage_1_0.round_index, stage_1_0.stage_index), (1, 0))
            self.assertEqual(interview_ctx.current_round, 2)
            self.assertEqual(stage_1_0.stage_bp.stage, self.agent.InterviewStage.ML_FUNDAMENTALS)
            self.assertEqual(len(interview_ctx.transcript), 2)
            self.assertEqual(interview_ctx.transcript[1]["ended_by"], "timeout")

            # 3) Round 2, Stage 1 (final stage due to max_rounds=2) -> advance_stage scores & persists
            fake_scorecard_json = json.dumps(
                {
                    "overall_score": 84,
                    "readiness_score": 80,
                    "strengths": [
                        "Clear explanation of hybrid retrieval evaluation metrics",
                        "Strong production ownership examples",
                    ],
                    "areas_to_improve": ["Quantify p99 tail latency trade-offs sooner"],
                    "next_steps": ["Practice attention KV-cache memory math under time pressure"],
                }
            )
            fake_client = _make_fake_openai_client(response_text=fake_scorecard_json)
            stage_1_0.session = types.SimpleNamespace(say=AsyncMock())

            with (
                patch.dict(os.environ, {"INTERVIEW_DB_PATH": str(db_path)}, clear=True),
                patch.object(self.agent, "AsyncOpenAI", return_value=fake_client) as openai_ctor,
            ):
                result = await stage_1_0.advance_stage(
                    _RunContext(),
                    candidate_summary="Explained recall@k and LLM-as-judge evals well.",
                )

            self.assertIsNone(result)
            self.assertEqual(interview_ctx.current_stage, self.agent.InterviewStage.COMPLETED)
            self.assertEqual(len(interview_ctx.transcript), 3)
            self.assertEqual(len(interview_ctx.round_scores), 1)

            # Grading used Grok provider config
            openai_ctor.assert_called_once_with(
                api_key="xai-test-key",
                base_url="https://api.x.ai/v1",
            )
            self.assertEqual(fake_client.recorded_calls[0]["model"], "grok-4.7")

            # Spoken 2-sentence wrap-up mentions highlight & written scorecard in UI
            stage_1_0.session.say.assert_awaited_once()
            wrap_up = stage_1_0.session.say.await_args.args[0]
            self.assertIn("hybrid retrieval evaluation metrics", wrap_up)
            self.assertIn("written scorecard", wrap_up)

            # Verify SQLite persistence via db.get_run
            conn = db.connect(db_path)
            try:
                saved_run = db.get_run(conn, run.id)
            finally:
                conn.close()

            self.assertIsNotNone(saved_run)
            assert saved_run is not None
            self.assertEqual(saved_run.status, "completed")
            self.assertIsNotNone(saved_run.completed_at)
            self.assertIsNotNone(saved_run.scorecard)
            assert saved_run.scorecard is not None
            self.assertEqual(saved_run.scorecard.overall_score, 84)
            self.assertEqual(saved_run.scorecard.readiness_score, 80)
            self.assertIn("Clear explanation of hybrid retrieval evaluation metrics", saved_run.scorecard.strengths)
            self.assertIn("Transformer & Eval Mechanics", saved_run.transcript_summary)

    async def test_timeout_on_final_stage_grades_and_persists_run(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            db_path = Path(tmpdir) / "final_timeout.db"
            plan = _make_sample_plan(plan_id="plan-one-stage", recommended_rounds=1)
            # Single-stage plan for clean final-stage timeout verification
            plan.rounds = [
                models.RoundBlueprint(
                    round_type=models.InterviewRound.INTRO,
                    title="Quick Screen",
                    rationale="Fast check",
                    stages=[plan.rounds[0].stages[0]],
                )
            ]
            conn = db.connect(db_path)
            try:
                db.migrate(conn)
                db.save_plan(conn, plan)
                run = db.create_run(conn, plan.id, models.Difficulty.EASY, run_id="run-timeout-1")
            finally:
                conn.close()

            interview_ctx = self.agent.InterviewContext(
                target_role=plan.role,
                difficulty=self.agent.Difficulty.EASY,
                llm_provider=self.agent.LLMProvider.GROQ,
                plan=plan,
                plan_id=plan.id,
                run_id=run.id,
                max_rounds=1,
                stage_start_time=10.0,
                api_keys={"llm": "groq-test-key"},
            )
            stage_agent = self.agent.DynamicInterviewStageAgent(interview_ctx)
            stage_agent.session = types.SimpleNamespace(say=AsyncMock())

            # Slightly messy fenced JSON with extra keys and out-of-range score to verify repair & clamping
            fenced_json = (
                "```json\n"
                '{"overall_score": 105, "readiness_score": 76.4, '
                '"strengths": ["Warm communication"], '
                '"areas_to_improve": ["Add project metrics"], '
                '"next_steps": ["Prepare 2 STAR stories"], '
                '"unexpected_extra": "ignored"}\n'
                "```"
            )
            fake_client = _make_fake_openai_client(response_text=fenced_json)

            with (
                patch.dict(os.environ, {"INTERVIEW_DB_PATH": str(db_path)}, clear=True),
                patch.object(self.agent.asyncio, "sleep", new=AsyncMock()),
                patch.object(self.agent.time, "time", return_value=80.0),
                patch.object(self.agent, "AsyncOpenAI", return_value=fake_client) as openai_ctor,
            ):
                await stage_agent._timeout_watcher(60)

            openai_ctor.assert_called_once_with(
                api_key="groq-test-key",
                base_url="https://api.groq.com/openai/v1",
            )
            self.assertEqual(interview_ctx.current_stage, self.agent.InterviewStage.COMPLETED)
            stage_agent.session.say.assert_awaited_once()

            conn = db.connect(db_path)
            try:
                saved_run = db.get_run(conn, run.id)
            finally:
                conn.close()

            self.assertIsNotNone(saved_run)
            assert saved_run is not None
            self.assertEqual(saved_run.status, "completed")
            assert saved_run.scorecard is not None
            self.assertEqual(saved_run.scorecard.overall_score, 100)
            self.assertEqual(saved_run.scorecard.readiness_score, 76)
            self.assertEqual(saved_run.scorecard.strengths, ["Warm communication"])

    async def test_scorecard_grading_graceful_fallback_on_empty_transcript_and_llm_error(self):
        # 1) Empty transcript returns deterministic fallback without calling AsyncOpenAI
        empty_ctx = self.agent.InterviewContext(
            target_role="ML Engineer",
            difficulty=self.agent.Difficulty.MEDIUM,
            transcript=[],
        )
        with patch.object(self.agent, "AsyncOpenAI") as openai_ctor:
            empty_scorecard = await self.agent._grade_interview_transcript(
                empty_ctx, {"llm": "test-key"}
            )
        openai_ctor.assert_not_called()
        self.assertIsInstance(empty_scorecard, self.agent.InterviewScorecard)
        self.assertEqual(empty_scorecard.overall_score, 0)
        self.assertEqual(empty_scorecard.readiness_score, 0)
        self.assertIn("ML Engineer", empty_scorecard.next_steps[0])

        # 2) Provider failure falls back cleanly AND still persists completed run to SQLite
        with tempfile.TemporaryDirectory() as tmpdir:
            db_path = Path(tmpdir) / "fallback.db"
            plan = _make_sample_plan(plan_id="plan-fallback-1", recommended_rounds=1)
            conn = db.connect(db_path)
            try:
                db.migrate(conn)
                db.save_plan(conn, plan)
                run = db.create_run(conn, plan.id, models.Difficulty.GRILL_ME, run_id="run-fallback-1")
            finally:
                conn.close()

            failing_ctx = self.agent.InterviewContext(
                target_role=plan.role,
                difficulty=self.agent.Difficulty.GRILL_ME,
                llm_provider=self.agent.LLMProvider.GROK,
                plan=plan,
                plan_id=plan.id,
                run_id=run.id,
                transcript=[
                    {
                        "round_index": "1",
                        "stage": "self_introduction",
                        "stage_title": "Self Introduction",
                        "summary": "Introduced ML engineering background.",
                    }
                ],
                api_keys={"llm": "xai-test-key"},
            )
            failing_client = _make_fake_openai_client(error=RuntimeError("API timeout"))
            session = types.SimpleNamespace(say=AsyncMock())

            with (
                patch.dict(os.environ, {"INTERVIEW_DB_PATH": str(db_path)}, clear=True),
                patch.object(self.agent, "AsyncOpenAI", return_value=failing_client),
            ):
                fallback_scorecard = await self.agent._finalize_and_score_interview(
                    failing_ctx, session
                )

            self.assertEqual(fallback_scorecard.overall_score, 0)
            self.assertEqual(failing_ctx.current_stage, self.agent.InterviewStage.COMPLETED)
            session.say.assert_awaited_once()
            self.assertIn("written scorecard", session.say.await_args.args[0])

            conn = db.connect(db_path)
            try:
                saved_run = db.get_run(conn, run.id)
            finally:
                conn.close()

            self.assertIsNotNone(saved_run)
            assert saved_run is not None
            self.assertEqual(saved_run.status, "completed")
            assert saved_run.scorecard is not None
            self.assertEqual(saved_run.scorecard.overall_score, 0)
            self.assertTrue(saved_run.scorecard.next_steps)

    async def test_data_channel_publishes_stage_progress_on_enter_advance_timeout_and_complete(self):
        published: list[tuple[dict, dict]] = []

        async def fake_publish(data, **kwargs):
            published.append((json.loads(data.decode("utf-8")), kwargs))

        room = types.SimpleNamespace(
            local_participant=types.SimpleNamespace(publish_data=AsyncMock(side_effect=fake_publish))
        )
        plan = _make_sample_plan(plan_id="plan-dc-1", recommended_rounds=2)
        ctx = self.agent.InterviewContext(
            target_role=plan.role,
            company=plan.company,
            room=room,
            difficulty=self.agent.Difficulty.MEDIUM,
            llm_provider=self.agent.LLMProvider.GROQ,
            plan=plan,
            plan_id=plan.id,
            max_rounds=2,
            api_keys={"llm": "super-secret-api-key-never-leak"},
        )

        # Enter Round 1 Stage 1
        s00 = self.agent.DynamicInterviewStageAgent(ctx)
        s00.session = types.SimpleNamespace(say=AsyncMock(), update_agent=AsyncMock())
        with patch.object(s00, "_start_stage_timer"):
            await s00.on_enter()

        # Advance via tool to Round 1 Stage 2
        s01, _ = await s00.advance_stage(_RunContext(), candidate_summary="Good intro.")
        s01.session = types.SimpleNamespace(say=AsyncMock(), update_agent=AsyncMock())

        # Advance via timeout to Round 2 Stage 1
        ctx.stage_start_time = 10.0
        with (
            patch.object(self.agent.asyncio, "sleep", new=AsyncMock()),
            patch.object(self.agent.time, "time", return_value=200.0),
        ):
            await s01._timeout_watcher(90)
        s10 = s01.session.update_agent.await_args.args[0]
        s10.session = types.SimpleNamespace(say=AsyncMock())

        # Complete interview on final stage
        fake_scorecard_json = json.dumps(
            {
                "overall_score": 82,
                "readiness_score": 80,
                "strengths": ["Clear structure"],
                "areas_to_improve": ["Add metrics"],
                "next_steps": ["Practice evals"],
            }
        )
        fake_client = _make_fake_openai_client(response_text=fake_scorecard_json)
        with patch.object(self.agent, "AsyncOpenAI", return_value=fake_client):
            await s10.advance_stage(_RunContext(), candidate_summary="Solid ML round.")

        events = [payload["event"] for payload, _ in published]
        self.assertEqual(events, ["enter", "advance", "timeout", "scoring", "complete"])

        for payload, kwargs in published:
            self.assertEqual(kwargs.get("topic"), self.agent.STAGE_PROGRESS_TOPIC)
            self.assertIs(kwargs.get("reliable"), True)
            self.assertIn("current_round", payload)
            self.assertIn("total_rounds", payload)
            self.assertIn("current_stage", payload)
            self.assertIn("stage_title", payload)
            # No secrets ever leaked into data channel
            self.assertNotIn("super-secret-api-key-never-leak", json.dumps(payload))

        self.assertEqual(published[0][0]["current_round"], 1)
        self.assertEqual(published[0][0]["total_rounds"], 2)
        self.assertEqual(published[0][0]["stage_title"], "Self Introduction")
        self.assertEqual(published[1][0]["stage_title"], "Past Project Deep Dive")
        self.assertEqual(published[2][0]["current_round"], 2)
        self.assertEqual(published[2][0]["stage_title"], "Transformer & Eval Mechanics")
        self.assertEqual(published[-1][0]["status"], "completed")

    async def test_verbatim_transcript_capture_grades_and_persists_without_audio(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            db_path = Path(tmpdir) / "transcript.db"
            plan = _make_sample_plan(plan_id="plan-tx-1", recommended_rounds=1)
            plan.rounds = [
                models.RoundBlueprint(
                    round_type=models.InterviewRound.INTRO,
                    title="Intro Round",
                    rationale="Test transcript capture",
                    stages=[plan.rounds[0].stages[0]],
                )
            ]
            conn = db.connect(db_path)
            try:
                db.migrate(conn)
                db.save_plan(conn, plan)
                run = db.create_run(conn, plan.id, models.Difficulty.MEDIUM, run_id="run-tx-1")
            finally:
                conn.close()

            listeners: dict[str, list] = {}

            def fake_on(event_name, callback):
                listeners.setdefault(event_name, []).append(callback)

            session = types.SimpleNamespace(on=fake_on, say=AsyncMock())
            interview_ctx = self.agent.InterviewContext(
                target_role=plan.role,
                company=plan.company,
                difficulty=self.agent.Difficulty.MEDIUM,
                llm_provider=self.agent.LLMProvider.GROQ,
                plan=plan,
                plan_id=plan.id,
                run_id=run.id,
                max_rounds=1,
                api_keys={"llm": "groq-test-key"},
            )
            stage_agent = self.agent.DynamicInterviewStageAgent(interview_ctx)
            stage_agent.session = session
            self.agent._attach_transcript_listeners(session, interview_ctx)

            # Simulate LiveKit conversation_item_added events (user + assistant + ignored handoff)
            cb = listeners["conversation_item_added"][0]
            cb(
                types.SimpleNamespace(
                    item=types.SimpleNamespace(
                        role="assistant",
                        text_content=lambda: "Walk me through your hybrid RAG architecture.",
                    )
                )
            )
            cb(
                types.SimpleNamespace(
                    item=types.SimpleNamespace(
                        role="user",
                        text_content="We combined BM25 with cosine dense retrieval and cut p95 to 180ms.",
                    )
                )
            )
            # Non-dialogue event ignored
            cb(types.SimpleNamespace(item=types.SimpleNamespace(role="system", text_content="ignored")))

            self.assertEqual(len(interview_ctx.verbatim_transcript), 2)

            fake_scorecard = json.dumps(
                {
                    "overall_score": 89,
                    "readiness_score": 87,
                    "strengths": ["Concrete latency metrics"],
                    "areas_to_improve": ["Discuss index refresh strategy"],
                    "next_steps": ["Drill retrieval failure modes"],
                }
            )
            fake_client = _make_fake_openai_client(response_text=fake_scorecard)

            with (
                patch.dict(os.environ, {"INTERVIEW_DB_PATH": str(db_path)}, clear=True),
                patch.object(self.agent, "AsyncOpenAI", return_value=fake_client),
            ):
                await stage_agent.advance_stage(
                    _RunContext(),
                    candidate_summary="Strong RAG explanation with latency numbers.",
                )

            # Grading prompt received the verbatim candidate transcript AND stage summaries
            sent_messages = fake_client.recorded_calls[0]["messages"]
            self.assertIn("Verbatim Interview Transcript:", sent_messages[1]["content"])
            self.assertIn("cut p95 to 180ms", sent_messages[1]["content"])
            self.assertIn("Stage Notes & Candidate Summaries:", sent_messages[1]["content"])

            conn = db.connect(db_path)
            try:
                saved = db.get_run(conn, run.id)
                raw_row = conn.execute(
                    "SELECT transcript_json, stage_summaries_json FROM interview_runs WHERE id = ?",
                    (run.id,),
                ).fetchone()
            finally:
                conn.close()

            assert saved is not None
            self.assertEqual(len(saved.transcript), 2)
            self.assertEqual(saved.transcript[0].role, "assistant")
            self.assertIn("180ms", saved.transcript[1].text)
            self.assertEqual(saved.transcript[1].stage_title, "Self Introduction")
            self.assertEqual(len(saved.stage_summaries), 1)
            self.assertIn("Strong RAG explanation", saved.transcript_summary)
            # No audio keys persisted
            self.assertNotIn("audio", raw_row["transcript_json"].lower())

    async def test_category_scores_parsing_and_focused_drill_round_targeting(self):
        # 1) Category sub-scores parsed and clamped from grading output
        raw_json = json.dumps(
            {
                "overall_score": 83,
                "readiness_score": 79,
                "category_scores": {
                    "technical_depth": 91.6,
                    "ai_system_design": 62,
                    "communication_structure": 88,
                    "debugging_problem_solving": 105,
                    "ownership_impact": -5,
                },
                "strengths": ["Strong ML fundamentals"],
                "areas_to_improve": ["Latency SLO math"],
                "next_steps": ["Drill AI system design"],
            }
        )
        parsed = self.agent._parse_scorecard_response(raw_json)
        self.assertIsNotNone(parsed.category_scores)
        assert parsed.category_scores is not None
        self.assertEqual(parsed.category_scores.technical_depth, 92)
        self.assertEqual(parsed.category_scores.ai_system_design, 62)
        self.assertEqual(parsed.category_scores.debugging_problem_solving, 100)
        self.assertEqual(parsed.category_scores.ownership_impact, 0)

        # 2) Legacy response without category_scores remains valid (category_scores=None)
        legacy = self.agent._parse_scorecard_response(
            '{"overall_score": 75, "readiness_score": 72, "strengths": [], "areas_to_improve": [], "next_steps": []}'
        )
        self.assertIsNone(legacy.category_scores)

        # 3) Focused drill starts on requested round index and injects FOCUSED DRILL TARGET
        plan = _make_sample_plan(plan_id="plan-drill-1", recommended_rounds=3)
        drill_ctx = self.agent._build_interview_context(
            session_config={
                "planId": plan.id,
                "totalRounds": 1,
                "startRoundIndex": 2,
                "focusArea": "AI System Design & Trade-offs — Latency SLO math",
            },
            room=object(),
            llm_provider=self.agent.LLMProvider.GROQ,
            api_keys={"llm": "test"},
        )
        # Attach plan directly to verify _active_rounds and DynamicInterviewStageAgent behavior
        drill_ctx.plan = plan
        drill_ctx.start_round_index = 2
        drill_ctx.max_rounds = 1
        drill_ctx.focus_area = "AI System Design & Trade-offs — Latency SLO math"

        active = self.agent._active_rounds(drill_ctx)
        self.assertEqual(len(active), 1)
        self.assertEqual(active[0].round_type, models.InterviewRound.SYSTEM_DESIGN)

        drill_agent = self.agent.DynamicInterviewStageAgent(drill_ctx, round_index=0, stage_index=0)
        self.assertIn("FOCUSED DRILL TARGET", drill_agent.instructions)
        self.assertIn("Latency SLO math", drill_agent.instructions)
        self.assertIn("focused drill", drill_agent._build_entry_greeting().lower())


if __name__ == "__main__":
    unittest.main()
