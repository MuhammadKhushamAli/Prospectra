"""Thread-safe, async-friendly global Reacher concurrency cap and gentle SMTP pacing gate.

Protects the host IP and target MX servers (Google Workspace, Microsoft 365, Zoho, etc.)
from multi-thread Port-25 bursts without introducing long blocking waits:
1. Caps total simultaneous Reacher SMTP checks globally across ALL industry worker threads
   (default: 2 concurrent checks process-wide).
2. Staggers the start of consecutive Reacher requests by a gentle pacing interval
   (default: 1.5s) using non-blocking async sleeps.
3. Aborts waiting requests immediately when `stop_event` is set.
"""

from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
import threading
import time
from typing import AsyncIterator, Awaitable, Callable, Optional

from app.utils.constants.prospecting_constants import (
    REACHER_GLOBAL_MAX_CONCURRENCY,
    REACHER_MIN_INTERVAL_SECONDS,
)


class ReacherGateStoppedError(RuntimeError):
    """Raised internally when a waiting Reacher check aborts because stop_event was set."""


class ReacherGlobalThrottle:
    """Process-wide thread-safe concurrency cap and pacing throttle for Reacher requests."""

    def __init__(
        self,
        max_concurrency: int = REACHER_GLOBAL_MAX_CONCURRENCY,
        min_interval_seconds: float = REACHER_MIN_INTERVAL_SECONDS,
        clock_fn: Optional[Callable[[], float]] = None,
        sleep_fn: Optional[Callable[[float], Awaitable[None]]] = None,
    ) -> None:
        self._max_concurrency = max(1, int(max_concurrency))
        self._min_interval_seconds = max(0.0, float(min_interval_seconds))
        self._clock_fn = clock_fn or time.monotonic
        self._sleep_fn = sleep_fn or asyncio.sleep
        self._semaphore = threading.BoundedSemaphore(self._max_concurrency)
        self._pace_lock = threading.Lock()
        self._next_allowed_at: float = 0.0

    @property
    def max_concurrency(self) -> int:
        return self._max_concurrency

    @property
    def min_interval_seconds(self) -> float:
        return self._min_interval_seconds

    def reset_for_tests(self) -> None:
        with self._pace_lock:
            self._next_allowed_at = 0.0

    def _acquire_slot_blocking(self, stop_event: Optional[threading.Event]) -> bool:
        """Acquire one global semaphore slot with short polling so stop_event interrupts promptly."""
        while True:
            if stop_event is not None and stop_event.is_set():
                return False
            if self._semaphore.acquire(timeout=0.15):
                return True

    def _reserve_pacing_delay(self) -> float:
        """Atomically reserve the next staggered start timestamp and return seconds to wait."""
        if self._min_interval_seconds <= 0:
            return 0.0
        with self._pace_lock:
            now = float(self._clock_fn())
            scheduled_at = max(now, self._next_allowed_at)
            self._next_allowed_at = scheduled_at + self._min_interval_seconds
            return max(0.0, scheduled_at - now)

    async def _interruptible_async_sleep(
        self,
        seconds: float,
        stop_event: Optional[threading.Event],
    ) -> bool:
        """Sleep asynchronously in short slices, returning True if stop_event triggered."""
        remaining = seconds
        while remaining > 0:
            if stop_event is not None and stop_event.is_set():
                return True
            step = min(remaining, 0.25) if stop_event is not None else remaining
            await self._sleep_fn(step)
            remaining -= step
        return bool(stop_event is not None and stop_event.is_set())

    @asynccontextmanager
    async def acquire(
        self,
        stop_event: Optional[threading.Event] = None,
    ) -> AsyncIterator[None]:
        """Acquire a global Reacher slot and honor gentle pacing before yielding."""
        if stop_event is not None and stop_event.is_set():
            raise ReacherGateStoppedError("Reacher check aborted before acquiring global slot.")

        acquired = await asyncio.to_thread(self._acquire_slot_blocking, stop_event)
        if not acquired:
            raise ReacherGateStoppedError("Reacher check aborted while waiting for global slot.")

        try:
            delay = self._reserve_pacing_delay()
            if delay > 0:
                interrupted = await self._interruptible_async_sleep(delay, stop_event)
                if interrupted:
                    raise ReacherGateStoppedError("Reacher check aborted during pacing delay.")
            if stop_event is not None and stop_event.is_set():
                raise ReacherGateStoppedError("Reacher check aborted immediately before SMTP call.")
            yield
        finally:
            self._semaphore.release()


default_reacher_throttle = ReacherGlobalThrottle()


__all__ = [
    "ReacherGateStoppedError",
    "ReacherGlobalThrottle",
    "default_reacher_throttle",
]
