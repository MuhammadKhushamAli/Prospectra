"""LangGraph node for searching candidate companies via SearXNG."""

import asyncio
import os
import random
import threading
from typing import Any, Dict, List, Set, Tuple

import httpx

from app.core.logging_config import get_node_logger
from app.langgraph.company_finder.state.state import GraphState
from app.langgraph.company_finder.tools.helpers.search_node_helpers import (
    build_discovered_companies_from_batch,
    clean_company_name,
    collect_unique_candidate_domains,
    fetch_existing_org_domains,
    fetch_last_search_page,
)
from app.services.searxng import search_searxng
from app.services.supabase import get_supabase_client
from app.utils.constants.db_tables import COMPANIES_TABLE, SEARCH_PROGRESS_TABLE
from app.utils.constants.prospecting_constants import (
    MAX_CANDIDATES,
    MIN_SEARCH_ACCEPT_RATE,
    PAGES_PER_QUERY,
)
from app.utils.helpers.state_helpers import extract_org_and_user_from_state
from app.utils.helpers.uuid_helpers import is_valid_uuid

logger = get_node_logger("company_search")

SEARXNG_CONCURRENCY = max(1, int(os.getenv("SEARXNG_CONCURRENCY", "3")))
SEARXNG_REQUEST_DELAY_SEC = max(0.0, float(os.getenv("SEARXNG_REQUEST_DELAY_SEC", "0.35")))


async def _execute_searxng_batch(
    http_client: httpx.AsyncClient,
    queries: List[Any],
    pages: List[int],
    errors: List[str],
) -> Tuple[List[Tuple[Any, Dict[str, Any]]], Dict[int, int]]:
    """Execute SearXNG queries with bounded concurrency and gentle pacing to avoid upstream rate limits."""
    task_specs: List[Tuple[Any, int]] = [(q, p) for p in pages for q in queries]
    total_tasks = len(task_specs)
    sem = asyncio.Semaphore(SEARXNG_CONCURRENCY)
    should_pace = total_tasks > SEARXNG_CONCURRENCY and SEARXNG_REQUEST_DELAY_SEC > 0

    async def _run_one(query_obj: Any, page_num: int):
        async with sem:
            try:
                return await search_searxng(http_client, query_obj.query, page=page_num)
            finally:
                if should_pace:
                    await asyncio.sleep(SEARXNG_REQUEST_DELAY_SEC * random.uniform(0.8, 1.3))

    raw_results = await asyncio.gather(
        *[_run_one(q, p) for q, p in task_specs],
        return_exceptions=True,
    )

    candidate_results: List[Tuple[Any, Dict[str, Any]]] = []
    page_counts: Dict[int, int] = {}
    for idx, res in enumerate(raw_results):
        if isinstance(res, Exception):
            err_msg = f"SearXNG query error: {str(res)}"
            if err_msg not in errors:
                errors.append(err_msg)
            continue
        query_obj, page_num = task_specs[idx]
        page_counts[page_num] = page_counts.get(page_num, 0) + len(res)
        for item in res:
            candidate_results.append((query_obj, item))

    return candidate_results, page_counts


async def search_companies_node(state: GraphState) -> Dict[str, Any]:
    """Node that executes SearXNG searches and outputs deduplicated Company objects."""
    search_prompt = state.get("search_prompt")
    if not search_prompt or not search_prompt.searxng:
        raise ValueError("SearXNG search prompt is missing from state.")

    org_id, user_id = extract_org_and_user_from_state(state)
    queries = search_prompt.searxng.queries
    seen_domains: Set[str] = set(state.get("seen_domains", []))
    errors: List[str] = list(state.get("errors", []))

    supabase = await get_supabase_client()
    last_page = await fetch_last_search_page(supabase, org_id, user_id)
    start_page = max(1, last_page + 1)
    target_last_page = start_page + PAGES_PER_QUERY - 1
    pages_to_fetch = list(range(start_page, start_page + PAGES_PER_QUERY))

    async with httpx.AsyncClient() as http_client:
        candidate_results, page_counts = await _execute_searxng_batch(
            http_client=http_client,
            queries=queries,
            pages=pages_to_fetch,
            errors=errors,
        )

        # Fallback to page 1 when higher page numbers are exhausted and return 0 raw results
        if start_page > 1 and len(candidate_results) == 0:
            logger.warning(
                f"[SEARXNG SEARCH] 0 raw results on pages {start_page}..{target_last_page}; retrying from page 1."
            )
            start_page = 1
            target_last_page = 1
            candidate_results, page_counts = await _execute_searxng_batch(
                http_client=http_client,
                queries=queries,
                pages=[1],
                errors=errors,
            )

    unique_domains_in_batch, jobs_count, blocked_count = collect_unique_candidate_domains(
        candidate_results,
        seen_domains,
    )

    batch_domains = list(unique_domains_in_batch.keys())
    existing_db_domains = await fetch_existing_org_domains(supabase, org_id, batch_domains)

    discovered_companies = build_discovered_companies_from_batch(
        unique_domains_in_batch=unique_domains_in_batch,
        existing_db_domains=existing_db_domains,
        seen_domains=seen_domains,
        org_id=org_id,
    )

    thread_name = threading.current_thread().name
    page_summary = ", ".join(
        f"Page {p_num}: {p_count} raw" for p_num, p_count in sorted(page_counts.items())
    ) or "No pages returned results"
    search_lines = [
        f"Thread            : {thread_name}",
        f"Pages Searched    : {start_page}..{target_last_page} across {len(queries)} query(ies) (concurrency={SEARXNG_CONCURRENCY})",
        f"Per-Page Results  : {page_summary}",
        f"Total Raw Results : {len(candidate_results)}",
        f"Discovered Unique : {len(discovered_companies)} (jobs rejected: {jobs_count}, blocked: {blocked_count}, DB duplicates: {len(existing_db_domains)})",
    ]
    if errors:
        search_lines.append(f"Errors ({len(errors)})        : {'; '.join(errors[:3])}")
    if discovered_companies:
        search_lines.append(f"Discovered Companies ({len(discovered_companies)}):")
        for idx, c in enumerate(discovered_companies, start=1):
            search_lines.append(
                f"  {idx}. {c.name} ({c.domain}) [thread={thread_name} | target={c.industry or 'General'}]"
            )

    logger.section("[SEARXNG SEARCH] Discovery Batch Summary", search_lines)

    is_same_prompt_retry = bool(state.get("same_prompt_retry_active", False))
    current_attempts = int(state.get("search_attempts", 0))
    next_attempts = current_attempts + 1 if is_same_prompt_retry else current_attempts

    return {
        "searched_companies": discovered_companies,
        "seen_domains": list(seen_domains),
        "errors": errors,
        "search_attempts": next_attempts,
        "same_prompt_retry_active": False,
        "pipeline_stats": {
            "searched": len(candidate_results),
            "jobs_rejected": jobs_count,
            "blocked": blocked_count,
            "db_duplicates": len(existing_db_domains),
            "start_page": start_page,
            "target_last_page": target_last_page,
        },
    }


__all__ = [
    "SEARCH_PROGRESS_TABLE",
    "COMPANIES_TABLE",
    "MAX_CANDIDATES",
    "MIN_SEARCH_ACCEPT_RATE",
    "PAGES_PER_QUERY",
    "is_valid_uuid",
    "clean_company_name",
    "fetch_last_search_page",
    "fetch_existing_org_domains",
    "search_companies_node",
]
