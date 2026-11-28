"""Shared event-loop-safe async Supabase client factory."""

import asyncio
import os
from typing import Optional
from weakref import WeakKeyDictionary

from supabase import AsyncClient, acreate_client

_clients_by_loop: "WeakKeyDictionary[asyncio.AbstractEventLoop, AsyncClient]" = WeakKeyDictionary()
_locks_by_loop: "WeakKeyDictionary[asyncio.AbstractEventLoop, asyncio.Lock]" = WeakKeyDictionary()


def _get_loop_lock(loop: asyncio.AbstractEventLoop) -> asyncio.Lock:
    lock = _locks_by_loop.get(loop)
    if lock is None:
        lock = asyncio.Lock()
        _locks_by_loop[loop] = lock
    return lock


async def get_supabase_client() -> AsyncClient:
    """Return a cached async Supabase client bound safely to the current running event loop."""
    loop = asyncio.get_running_loop()
    cached = _clients_by_loop.get(loop)
    if cached is not None:
        return cached

    async with _get_loop_lock(loop):
        cached = _clients_by_loop.get(loop)
        if cached is None:
            url = os.environ.get("SUPABASE_URL", "")
            key = os.environ.get("SUPABASE_KEY", "")

            if not url or not key:
                raise ValueError("Missing Supabase credentials")

            cached = await acreate_client(url, key)
            _clients_by_loop[loop] = cached

    return cached


async def close_current_loop_supabase_client() -> None:
    """Cleanly close and evict the Supabase client cached for the current event loop (e.g., on worker thread exit)."""
    loop = asyncio.get_running_loop()
    client: Optional[AsyncClient] = _clients_by_loop.pop(loop, None)
    _locks_by_loop.pop(loop, None)
    if client is not None:
        close_fn = getattr(client, "aclose", None)
        if callable(close_fn):
            try:
                await close_fn()
            except Exception:
                pass
        else:
            postgrest = getattr(client, "postgrest", None)
            session = getattr(postgrest, "session", None)
            if session is not None and callable(getattr(session, "aclose", None)):
                try:
                    await session.aclose()
                except Exception:
                    pass
