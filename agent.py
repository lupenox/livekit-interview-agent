#!/usr/bin/env python3
"""
LiveKit Multi-Agent Voice Mock Interview Worker

Control Flow Map
----------------
Startup (`entrypoint`):
  Step 1: Load & validate API keys (Groq, Deepgram, ElevenLabs)
  Step 2: Connect to room & read optional `targetRole` metadata
  Step 3: Build voice session (Silero VAD -> Deepgram STT -> Groq LLM -> ElevenLabs TTS)
  Step 4: Start Stage 1 (`SelfIntroductionAgent`)

Stage Lifecycle (each stage ends via LLM tool call OR safety timeout — never both):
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
import time
from dataclasses import dataclass, field
from typing import Optional

from dotenv import load_dotenv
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

load_dotenv()
logger = logging.getLogger("mock-interview")
logging.basicConfig(level=logging.INFO)


# ── Constants ────────────────────────────────────────────────────────────────

STAGE_SELF_INTRO = "self_introduction"
STAGE_PAST_EXPERIENCE = "past_experience"
STAGE_COMPLETED = "completed"

INTRO_TIMEOUT = 60
PAST_TIMEOUT = 90

DEEPGRAM_MODEL = "nova-3"
GROQ_MODEL = os.getenv("GROQ_MODEL", "llama-3.3-70b-versatile")
GROQ_BASE_URL = "https://api.groq.com/openai/v1"
ELEVENLABS_MODEL = "eleven_turbo_v2_5"

ENDPOINTING_MIN_DELAY = 2.0
ENDPOINTING_MAX_DELAY = 6.0
MIN_INTERRUPTION_DURATION = 1.0


# ── Helpers ──────────────────────────────────────────────────────────────────


def _require_env(name: str) -> str:
    """Return a required API key or raise a clear startup error."""
    value = os.getenv(name)
    if not value:
        raise RuntimeError(f"Missing {name}. Add it to .env before starting the agent.")
    return value


async def _call_maybe_async(obj: object, method_name: str, *args):
    """Call `obj.<method_name>(*args)` if present, awaiting the result when async."""
    fn = getattr(obj, method_name, None)
    if not callable(fn):
        return None
    result = fn(*args)
    if inspect.isawaitable(result):
        return await result
    return result


def _extract_role_from_metadata_str(raw: object) -> Optional[str]:
    """Parse an optional `targetRole` string from a JSON metadata blob."""
    if not isinstance(raw, str) or not raw.strip():
        return None
    try:
        parsed = json.loads(raw)
    except (ValueError, TypeError):
        return None
    if not isinstance(parsed, dict):
        return None
    role = parsed.get("targetRole")
    if not isinstance(role, str):
        return None
    return role.strip() or None


def _extract_target_role(room: object, participant: object = None) -> Optional[str]:
    """Look up `targetRole` in priority order: joined participant -> remote participants -> room."""
    remote_map = getattr(room, "remote_participants", None)
    remotes = remote_map.values() if isinstance(remote_map, dict) else ()

    for source in (participant, *remotes, room):
        role = _extract_role_from_metadata_str(getattr(source, "metadata", None))
        if role:
            return role
    return None


# ── Context ──────────────────────────────────────────────────────────────────


@dataclass
class InterviewContext:
    """Shared interview state passed across stages."""

    stage_start_time: float = field(default_factory=time.time)
    current_stage: Optional[str] = None
    target_role: Optional[str] = None
    room: Optional[object] = field(default=None, repr=False)
    timeout_task: Optional[asyncio.Task] = field(default=None, repr=False)

    def cancel_timeout(self) -> None:
        """Cancel any active stage timeout task so stale timers never fire after handoff."""
        task = self.timeout_task
        self.timeout_task = None
        if task is not None and hasattr(task, "done") and not task.done():
            task.cancel()

    def transition_to(self, stage: str) -> None:
        """Atomically cancel the active stage timer and record the new stage."""
        self.cancel_timeout()
        self.current_stage = stage


# ── Base Stage ───────────────────────────────────────────────────────────────


class BaseInterviewStageAgent(Agent):
    """Shared stage plumbing: role-aware instructions, stage entry, and guarded safety timers."""

    STAGE_NAME: str = ""
    BASE_INSTRUCTIONS: str = ""

    def __init__(self, ctx: InterviewContext):
        self.ctx = ctx
        super().__init__(instructions=self._build_instructions())

    def _build_instructions(self) -> str:
        if self.ctx.target_role:
            return f"{self.BASE_INSTRUCTIONS} The candidate is interviewing for a {self.ctx.target_role} role."
        return self.BASE_INSTRUCTIONS

    async def _sync_target_role_from_room(self) -> None:
        """Populate `target_role` from room metadata if it wasn't known at startup."""
        if self.ctx.target_role or self.ctx.room is None:
            return
        discovered_role = _extract_target_role(self.ctx.room)
        if not discovered_role:
            return

        self.ctx.target_role = discovered_role
        new_instructions = self._build_instructions()
        self.instructions = new_instructions
        await _call_maybe_async(self, "update_instructions", new_instructions)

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


# ── Stage 1: Self-Introduction ───────────────────────────────────────────────


class SelfIntroductionAgent(BaseInterviewStageAgent):
    STAGE_NAME = STAGE_SELF_INTRO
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
        await self._enter_stage("SELF-INTRODUCTION", INTRO_TIMEOUT)
        await self.session.say(
            "Hello! Thank you for joining this mock interview. "
            "Could you start by introducing yourself and telling me a bit about your background?"
        )

    @function_tool
    async def move_to_past_experience(self, context: RunContext[InterviewContext]):
        self.ctx.transition_to(STAGE_PAST_EXPERIENCE)
        next_agent = PastExperienceAgent(self.ctx)
        return next_agent, "Thank you. Now let's talk about a past project or role you're proud of."

    async def _on_stage_timeout(self):
        logger.warning("Time-based fallback triggered")
        await self.session.say("To keep us on time, let's move into your past experience.")
        await _call_maybe_async(self.session, "update_agent", PastExperienceAgent(self.ctx))


# ── Stage 2: Past Experience ─────────────────────────────────────────────────


class PastExperienceAgent(BaseInterviewStageAgent):
    STAGE_NAME = STAGE_PAST_EXPERIENCE
    BASE_INSTRUCTIONS = (
        "You are in the PAST EXPERIENCE stage. "
        "Have a natural conversation about one of the candidate's past projects or roles. "
        "Ask about their role, challenges they faced, what they learned, and the impact. "
        "Wait for complete answers before responding, especially if the candidate pauses mid-thought. "
        "Keep it conversational."
    )

    async def on_enter(self):
        await self._enter_stage("PAST EXPERIENCE", PAST_TIMEOUT)

    @function_tool
    async def conclude_interview(self, context: RunContext[InterviewContext]):
        self.ctx.transition_to(STAGE_COMPLETED)
        await self.session.say(
            "Thank you for your time. You shared some great examples. Good luck with your interviews!"
        )

    async def _on_stage_timeout(self):
        self.ctx.current_stage = STAGE_COMPLETED
        await self.session.say(
            "We've had a good discussion. Thank you for sharing your experience. "
            "That wraps up our mock interview. You did well."
        )


# ── Entrypoint ───────────────────────────────────────────────────────────────


async def entrypoint(ctx: JobContext):
    # Step 1: Validate API keys before doing any network or provider setup.
    api_keys = _load_api_keys()

    # Step 2: Connect to the room and read the optional target role from metadata.
    target_role = await _connect_and_find_role(ctx)
    interview_ctx = InterviewContext(target_role=target_role, room=ctx.room)

    # Step 3: Build the voice pipeline session.
    session = _build_session(interview_ctx, api_keys)

    # Step 4: Hand off to Stage 1 (Self-Introduction).
    await session.start(agent=SelfIntroductionAgent(interview_ctx), room=ctx.room)


def _load_api_keys() -> dict[str, str]:
    """Step 1: Fail fast if any required provider API key is missing."""
    return {
        "groq": _require_env("GROQ_API_KEY"),
        "deepgram": _require_env("DEEPGRAM_API_KEY"),
        "elevenlabs": _require_env("ELEVENLABS_API_KEY"),
    }


async def _connect_and_find_role(ctx: JobContext) -> Optional[str]:
    """Step 2: Join the room, wait for the candidate, and read `targetRole` metadata."""
    await _call_maybe_async(ctx, "connect")
    participant = await _call_maybe_async(ctx, "wait_for_participant")
    return _extract_target_role(ctx.room, participant=participant)


def _build_session(interview_ctx: InterviewContext, api_keys: dict[str, str]) -> AgentSession:
    """Step 3: Wire the VAD -> STT -> LLM -> TTS pipeline with patient turn handling."""
    return AgentSession(
        userdata=interview_ctx,
        vad=silero.VAD.load(),
        stt=deepgram.STT(
            model=DEEPGRAM_MODEL,
            language="en-US",
            api_key=api_keys["deepgram"],
        ),
        llm=openai.LLM(
            model=GROQ_MODEL,
            base_url=GROQ_BASE_URL,
            api_key=api_keys["groq"],
        ),
        tts=elevenlabs.TTS(
            model=ELEVENLABS_MODEL,
            api_key=api_keys["elevenlabs"],
        ),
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
    cli.run_app(WorkerOptions(entrypoint_fnc=entrypoint))
