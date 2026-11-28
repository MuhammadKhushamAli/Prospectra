"""Thread-safe and Redis-backed exclusive SearXNG execution gate with mandatory post-search cooldown.

Guarantees that:
1. Strictly ONE thread executes a SearXNG HTTP request at any time (in-process AND across concurrent ARQ jobs/workers via Redis).
2. At least `SEARXNG_MIN_INTERVAL_SECONDS` (default 30s) elapse after a completed search before the next search begins.
3. Waiting threads wake immediately if `stop_event` is set (e.g., pending threshold reached or ARQ job cancelled), avoiding redundant searches.
4. The gate releases immediately after the SearXNG HTTP call completes so the calling thread can perform scraping, pre-filtering, Reacher verification, LLM authentication, and DB storage in parallel while the next thread cools down.
"""

from __future__ import annotations

import os
import threading
import time
from typing import Any, Callable, Optional, TypeVar
import uuid

from app.core.logging_config import get_node_logger
from app.utils.constants.arq_constants import (
    DEFAULT_REDIS_DB,
    DEFAULT_REDIS_HOST,
    DEFAULT_REDIS_PORT,
    SEARXNG_GLOBAL_LOCK_KEY,
    SEARXNG_LAST_SEARCH_AT_KEY,
)
from app.utils.constants.prospecting_constants import SEARXNG_MIN_INTERVAL_SECONDS

logger = get_node_logger("searxng_gate")

T = TypeVar("T")

_RELEASE_LUA_SCRIPT = """
if redis.call("get", KEYS[1]) == ARGV[1] then
    return redis.call("del", KEYS[1])
else
    return 0
end
"""


def _build_sync_redis_client() -> Optional[Any]:
    """Create a lightweight synchronous Redis client using the same env vars as ARQ, or None if unavailable."""
    try:
        import redis  # type: ignore
    except Exception:
        return None

    try:
        redis_url = os.getenv("REDIS_URL")
        if redis_url:
            client = redis.Redis.from_url(
                redis_url,
                socket_connect_timeout=2.0,
                socket_timeout=2.0,
                decode_responses=True,
            )
        else:
            client = redis.Redis(
                host=os.getenv("REDIS_HOST", DEFAULT_REDIS_HOST),
                port=int(os.getenv("REDIS_PORT", str(DEFAULT_REDIS_PORT))),
                db=int(os.getenv("REDIS_DB", str(DEFAULT_REDIS_DB))),
                password=os.getenv("REDIS_PASSWORD") or None,
                socket_connect_timeout=2.0,
                socket_timeout=2.0,
                decode_responses=True,
            )
        client.ping()
        return client
    except Exception:
        return None


class SearxngGateStoppedError(RuntimeError):
    """Raised internally when a thread aborts waiting on the SearXNG gate because stop_event was set."""


class SearxngExclusiveGate:
    """Single-slot global execution gate enforcing 1-at-a-time SearXNG calls and >=30s cooldown."""

    def __init__(
        self,
        min_interval_seconds: float = SEARXNG_MIN_INTERVAL_SECONDS,
        use_redis: bool = True,
        clock_fn: Optional[Callable[[], float]] = None,
        wait_fn: Optional[Callable[[float, Optional[threading.Event]], bool]] = None,
        redis_client: Optional[Any] = None,
    ) -> None:
        self._min_interval_seconds = max(0.0, float(min_interval_seconds))
        self._use_redis = use_redis
        self._clock_fn = clock_fn or time.time
        self._wait_fn = wait_fn
        self._local_lock = threading.Lock()
        self._last_completed_at: Optional[float] = None
        self._redis_client: Optional[Any] = redis_client
        self._redis_checked: bool = redis_client is not None

    def _get_redis(self) -> Optional[Any]:
        if not self._use_redis:
            return None
        if not self._redis_checked:
            self._redis_checked = True
            self._redis_client = _build_sync_redis_client()
        return self._redis_client

    def _interruptible_wait(
        self,
        seconds: float,
        stop_event: Optional[threading.Event],
    ) -> bool:
        """Sleep up to `seconds`, returning True if interrupted by `stop_event`."""
        if seconds <= 0:
            return bool(stop_event and stop_event.is_set())
        if self._wait_fn is not None:
            return bool(self._wait_fn(seconds, stop_event))
        if stop_event is not None:
            return stop_event.wait(seconds)
        time.sleep(seconds)
        return False

    def _acquire_redis_lock(
        self,
        redis_client: Any,
        token: str,
        lock_ttl_sec: int,
        stop_event: Optional[threading.Event],
    ) -> bool:
        """Poll Redis until distributed lock is acquired or stop_event triggers."""
        while True:
            if stop_event is not None and stop_event.is_set():
                return False
            try:
                if redis_client.set(SEARXNG_GLOBAL_LOCK_KEY, token, nx=True, ex=lock_ttl_sec):
                    return True
            except Exception as exc:
                logger.warning(f"[SEARXNG GATE] Redis lock unavailable, falling back to local lock: {exc}")
                return True
            if self._interruptible_wait(0.25, stop_event):
                return False

    def _release_redis_lock(self, redis_client: Any, token: str) -> None:
        try:
            redis_client.eval(_RELEASE_LUA_SCRIPT, 1, SEARXNG_GLOBAL_LOCK_KEY, token)
        except Exception:
            try:
                current = redis_client.get(SEARXNG_GLOBAL_LOCK_KEY)
                if current == token:
                    redis_client.delete(SEARXNG_GLOBAL_LOCK_KEY)
            except Exception:
                pass

    def _read_last_completed_at(self, redis_client: Optional[Any]) -> Optional[float]:
        last_ts = self._last_completed_at
        if redis_client is not None:
            try:
                raw = redis_client.get(SEARXNG_LAST_SEARCH_AT_KEY)
                if raw is not None:
                    remote_ts = float(raw)
                    if last_ts is None or remote_ts > last_ts:
                        last_ts = remote_ts
            except Exception:
                pass
        return last_ts

    def _write_last_completed_at(self, redis_client: Optional[Any], completed_at: float) -> None:
        self._last_completed_at = completed_at
        if redis_client is not None:
            try:
                redis_client.set(SEARXNG_LAST_SEARCH_AT_KEY, f"{completed_at:.6f}", ex=3600)
            except Exception:
                pass

    def reset_for_tests(self) -> None:
        """Reset in-memory cooldown state (intended for unit tests)."""
        with self._local_lock:
            self._last_completed_at = None

    def execute_serialized(
        self,
        search_fn: Callable[[], T],
        *,
        label: str = "searxng",
        min_interval_seconds: Optional[float] = None,
        stop_event: Optional[threading.Event] = None,
    ) -> T:
        """Execute `search_fn` under strict mutual exclusion with mandatory cooldown since the previous search.

        Raises `SearxngGateStoppedError` if `stop_event` becomes set before `search_fn` executes.
        """
        interval = (
            self._min_interval_seconds
            if min_interval_seconds is None
            else max(0.0, float(min_interval_seconds))
        )

        # Acquire in-process lock with short poll so waiting threads respect stop_event promptly
        while True:
            if stop_event is not None and stop_event.is_set():
                raise SearxngGateStoppedError("Search aborted before acquiring SearXNG gate.")
            if self._local_lock.acquire(timeout=0.25):
                break

        redis_client = self._get_redis()
        redis_token = str(uuid.uuid4())
        redis_locked = False
        lock_ttl = max(90, int(interval) + 60)

        try:
            if redis_client is not None:
                if not self._acquire_redis_lock(redis_client, redis_token, lock_ttl, stop_event):
                    raise SearxngGateStoppedError("Search aborted while waiting for global Redis SearXNG gate.")
                redis_locked = True

            # Enforce >= min_interval_seconds wait since the previous completed search
            last_completed = self._read_last_completed_at(redis_client)
            if last_completed is not None and interval > 0:
                now = float(self._clock_fn())
                remaining = interval - (now - last_completed)
                if remaining > 0:
                    logger.info(
                        f"[SEARXNG GATE] {label}: waiting {remaining:.1f}s cooldown before next SearXNG request."
                    )
                    interrupted = self._interruptible_wait(remaining, stop_event)
                    if interrupted:
                        raise SearxngGateStoppedError("Search aborted during SearXNG cooldown wait.")

            if stop_event is not None and stop_event.is_set():
                raise SearxngGateStoppedError("Search aborted immediately before executing SearXNG.")

            try:
                return search_fn()
            finally:
                # Stamp completion time and immediately release the gate so downstream processing overlaps
                # with the next thread's cooldown window.
                self._write_last_completed_at(redis_client, float(self._clock_fn()))
        finally:
            if redis_locked and redis_client is not None:
                self._release_redis_lock(redis_client, redis_token)
            self._local_lock.release()


default_searxng_gate = SearxngExclusiveGate()


def execute_serialized_searxng_search(
    search_fn: Callable[[], T],
    *,
    label: str = "searxng",
    min_interval_seconds: Optional[float] = None,
    stop_event: Optional[threading.Event] = None,
    gate: Optional[SearxngExclusiveGate] = None,
) -> T:
    """Execute a SearXNG search through the shared global exclusive gate."""
    active_gate = gate or default_searxng_gate
    return active_gate.execute_serialized(
        search_fn,
        label=label,
        min_interval_seconds=min_interval_seconds,
        stop_event=stop_event,
    )


__all__ = [
    "SearxngExclusiveGate",
    "SearxngGateStoppedError",
    "default_searxng_gate",
    "execute_serialized_searxng_search",
]
