"""Service client for self-hosted SearXNG search engine."""

import threading
from typing import Any, Dict, List, Optional

import httpx
from tenacity import retry, retry_if_exception, stop_after_attempt, wait_random_exponential

from app.core.logging_config import get_node_logger
from app.services.helpers.searxng_helpers import build_searxng_search_params
from app.utils.constants.prospecting_constants import (
    SEARXNG_BASE_URL,
    SEARXNG_DEFAULT_LANGUAGE,
)

logger = get_node_logger("searxng")

_RETRYABLE_STATUS_CODES = {429, 502, 503, 504}


def _is_retryable_searxng_error(exc: BaseException) -> bool:
    if isinstance(exc, (httpx.TransportError, httpx.TimeoutException)):
        return True
    if isinstance(exc, httpx.HTTPStatusError) and exc.response is not None:
        return exc.response.status_code in _RETRYABLE_STATUS_CODES
    return False


@retry(
    stop=stop_after_attempt(3),
    wait=wait_random_exponential(min=1, max=8),
    retry=retry_if_exception(_is_retryable_searxng_error),
    reraise=True,
)
async def search_searxng(
    client: httpx.AsyncClient,
    query: str,
    page: int = 1,
    language: Optional[str] = None,
    time_range: str = "",
) -> List[Dict[str, Any]]:
    """Execute a search query against the self-hosted SearXNG instance."""
    params = build_searxng_search_params(
        query=query,
        page=page,
        language=language,
        time_range=time_range,
    )

    response = await client.get(
        f"{SEARXNG_BASE_URL}/search",
        params=params,
        timeout=20.0,
    )

    if response.status_code == 403:
        raise RuntimeError(
            "SearXNG JSON format disabled. Please enable 'search.formats: [html, json]' in searxng/settings.yml"
        )

    response.raise_for_status()
    data = response.json()
    results = data.get("results", []) or []
    unresponsive = data.get("unresponsive_engines", []) or []

    if not results:
        engine_summary = (
            ", ".join(f"{e[0]} ({e[1]})" for e in unresponsive if isinstance(e, (list, tuple)) and len(e) >= 2)
            or "none reported"
        )
        thread_name = threading.current_thread().name
        logger.warning(
            f"[SEARXNG][thread={thread_name}] 0 results for page={page} query='{query[:120]}' | unresponsive_engines: {engine_summary}"
        )

    return results


@retry(
    stop=stop_after_attempt(3),
    wait=wait_random_exponential(min=1, max=8),
    retry=retry_if_exception(_is_retryable_searxng_error),
    reraise=True,
)
def search_searxng_sync(
    client: httpx.Client,
    query: str,
    page: int = 1,
    language: Optional[str] = None,
    time_range: str = "",
) -> List[Dict[str, Any]]:
    """Synchronously execute a search query against the self-hosted SearXNG instance (for worker threads)."""
    params = build_searxng_search_params(
        query=query,
        page=page,
        language=language,
        time_range=time_range,
    )

    response = client.get(
        f"{SEARXNG_BASE_URL}/search",
        params=params,
        timeout=20.0,
    )

    if response.status_code == 403:
        raise RuntimeError(
            "SearXNG JSON format disabled. Please enable 'search.formats: [html, json]' in searxng/settings.yml"
        )

    response.raise_for_status()
    data = response.json()
    results = data.get("results", []) or []
    unresponsive = data.get("unresponsive_engines", []) or []

    if not results:
        engine_summary = (
            ", ".join(f"{e[0]} ({e[1]})" for e in unresponsive if isinstance(e, (list, tuple)) and len(e) >= 2)
            or "none reported"
        )
        thread_name = threading.current_thread().name
        logger.warning(
            f"[SEARXNG][thread={thread_name}] 0 results for page={page} query='{query[:120]}' | unresponsive_engines: {engine_summary}"
        )

    return results


__all__ = [
    "SEARXNG_BASE_URL",
    "SEARXNG_DEFAULT_LANGUAGE",
    "search_searxng",
    "search_searxng_sync",
]
