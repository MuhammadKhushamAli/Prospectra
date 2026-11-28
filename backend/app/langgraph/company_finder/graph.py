"""LangGraph definition and threaded per-industry orchestrator for the Prospectra company discovery workflow."""

from __future__ import annotations

import asyncio
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone
import threading
import time
from typing import Any, Dict, List, Optional, Set

from langgraph.graph import END, START, StateGraph

from app.core.arq_config import (
    get_user_active_search_job,
    set_user_search_lock_job_id,
)
from app.core.logging_config import get_node_logger
from app.langgraph.company_finder.helpers.router_helpers import (
    check_companies_logic,
    route_after_prefilter,
    route_after_search,
    route_after_verification,
)
from app.langgraph.company_finder.state.pipeline_coordinator import PipelineCoordinator
from app.langgraph.company_finder.state.state import GraphState
from app.langgraph.company_finder.tools.company_auth import authenticate_companies_node
from app.langgraph.company_finder.tools.filter_companies import filter_companies_node
from app.langgraph.company_finder.tools.industry_thread_worker import (
    IndustryWorkerResult,
    run_industry_worker_thread,
)
from app.langgraph.company_finder.tools.prefilter_companies import prefilter_companies_node
from app.langgraph.company_finder.tools.prompt_generation import generate_search_prompt_node
from app.langgraph.company_finder.tools.scrape_companies import scrape_companies_node
from app.langgraph.company_finder.tools.search_companies import search_companies_node
from app.langgraph.company_finder.tools.store_search_progress import store_search_progress
from app.langgraph.company_finder.tools.store_to_db import store_to_db_node
from app.langgraph.company_finder.tools.verify_emails import verify_emails_node
from app.langgraph.tools.load_user_context import load_user_context_node
from app.models.search_progress import SearchProgress, SearchProgressSource
from app.models.user_context import UserContext
from app.services.searxng_gate import SearxngExclusiveGate
from app.services.supabase import get_supabase_client
from app.utils.constants.db_tables import COMPANIES_TABLE, ORGANIZATIONS_TABLE
from app.utils.constants.prospecting_constants import (
    DEFAULT_PENDING_THRESHOLD,
    MAX_SEARCH_ATTEMPTS,
    MIN_SEARCH_ACCEPT_RATE,
    PENDING_STATUSES,
    SEARXNG_MAX_CONSECUTIVE_ZERO_PAGES,
    SEARXNG_MAX_PAGES_PER_PROMPT,
    SEARXNG_PROMPTS_PER_INDUSTRY,
    WORKFLOW_GRACEFUL_TIMEOUT_SECONDS,
)
from app.utils.helpers.uuid_helpers import is_valid_uuid

logger = get_node_logger("company_finder_graph")

workflow = StateGraph(GraphState)

workflow.add_node("load_user_context", load_user_context_node)
workflow.add_node("prompt_gen", generate_search_prompt_node)
workflow.add_node("company_search", search_companies_node)
workflow.add_node("scrape_companies", scrape_companies_node)
workflow.add_node("prefilter_companies", prefilter_companies_node)
workflow.add_node("verify_emails", verify_emails_node)
workflow.add_node("company_auth", authenticate_companies_node)
workflow.add_node("filter_companies", filter_companies_node)
workflow.add_node("store_to_db", store_to_db_node)

workflow.add_edge(START, "load_user_context")
workflow.add_edge("load_user_context", "prompt_gen")
workflow.add_edge("prompt_gen", "company_search")

workflow.add_conditional_edges(
    "company_search",
    route_after_search,
    {
        "scrape_companies": "scrape_companies",
        "filter_companies": "filter_companies",
    },
)

workflow.add_edge("scrape_companies", "prefilter_companies")

workflow.add_conditional_edges(
    "prefilter_companies",
    route_after_prefilter,
    {
        "verify_emails": "verify_emails",
        "filter_companies": "filter_companies",
    },
)

workflow.add_conditional_edges(
    "verify_emails",
    route_after_verification,
    {
        "company_auth": "company_auth",
        "filter_companies": "filter_companies",
    },
)

workflow.add_edge("company_auth", "filter_companies")

workflow.add_conditional_edges(
    "filter_companies",
    check_companies_logic,
    {
        "company_search": "company_search",
        "prompt_gen": "prompt_gen",
        "store_to_db": "store_to_db",
    },
)

workflow.add_edge("store_to_db", END)

app_graph = workflow.compile()


async def _resolve_org_threshold(
    supabase: Any,
    org_id: str,
    explicit_threshold: Optional[int],
) -> int:
    """Resolve effective pending company threshold for an organization."""
    if explicit_threshold is not None:
        return max(1, int(explicit_threshold))
    if not is_valid_uuid(org_id):
        return DEFAULT_PENDING_THRESHOLD
    try:
        res = await (
            supabase.table(ORGANIZATIONS_TABLE)
            .select("pending_threshold")
            .eq("id", str(org_id))
            .single()
            .execute()
        )
        if res.data and res.data.get("pending_threshold") is not None:
            return max(1, int(res.data["pending_threshold"]))
    except Exception as exc:
        logger.warning(f"[WORKFLOW] Could not fetch org pending_threshold, using default: {exc}")
    return DEFAULT_PENDING_THRESHOLD


async def _count_live_pending(
    supabase: Any,
    org_id: str,
    user_id: Optional[str] = None,
) -> Optional[int]:
    """Return live pending company count from Supabase, or None if unavailable/non-UUID."""
    if not is_valid_uuid(org_id):
        return None
    try:
        query = (
            supabase.table(COMPANIES_TABLE)
            .select("id", count="exact")
            .eq("org_id", str(org_id))
            .in_("status", list(PENDING_STATUSES))
        )
        if user_id and is_valid_uuid(user_id):
            query = query.eq("discovered_by_user_id", str(user_id))
        res = await query.execute()
        if res.count is not None:
            return int(res.count)
        return len(res.data or [])
    except Exception as exc:
        logger.warning(f"[WORKFLOW] Failed to count live pending companies: {exc}")
        return None


async def _fetch_all_existing_org_domains(
    supabase: Any,
    org_id: str,
) -> Set[str]:
    """Pre-load all existing domains stored for an organization to prevent duplicate scraping and verification."""
    if not is_valid_uuid(org_id):
        return set()
    try:
        res = await (
            supabase.table(COMPANIES_TABLE)
            .select("domain")
            .eq("org_id", str(org_id))
            .execute()
        )
        return {
            str(row["domain"]).strip().lower()
            for row in (res.data or [])
            if row.get("domain")
        }
    except Exception as exc:
        logger.warning(f"[WORKFLOW] Failed to pre-load existing org domains: {exc}")
        return set()


async def _renew_user_search_lock_ttl(user_id: str) -> None:
    """Best-effort renewal of the per-user Redis search lock TTL across multi-round runs."""
    try:
        active_job_id = await get_user_active_search_job(user_id)
        if active_job_id:
            await set_user_search_lock_job_id(user_id, active_job_id)
    except Exception:
        pass


def _run_industry_round_in_threads(
    *,
    industries: List[str],
    user_context: UserContext,
    max_consecutive_zero_pages: int,
    max_pages_per_prompt: int,
    coordinator: PipelineCoordinator,
    round_num: int,
    searxng_gate: Optional[SearxngExclusiveGate],
    max_prompts_per_industry: int,
    worker_overrides: Optional[Dict[str, Any]],
) -> List[IndustryWorkerResult]:
    """Spawn N = len(industries) OS threads BEFORE Plan agent, run each industry end-to-end, and join."""
    overrides = dict(worker_overrides or {})
    effective_zeros = int(overrides.pop("max_consecutive_zero_pages", max_consecutive_zero_pages))
    effective_max_pages = int(overrides.pop("max_pages_per_prompt", max_pages_per_prompt))
    results: List[IndustryWorkerResult] = []

    with ThreadPoolExecutor(
        max_workers=len(industries),
        thread_name_prefix=f"industry-r{round_num}",
    ) as executor:
        futures = {
            executor.submit(
                run_industry_worker_thread,
                industry=industry,
                user_context=user_context,
                max_consecutive_zero_pages=effective_zeros,
                max_pages_per_prompt=effective_max_pages,
                coordinator=coordinator,
                round_num=round_num,
                searxng_gate=searxng_gate,
                max_prompts=max_prompts_per_industry,
                **overrides,
            ): industry
            for industry in industries
        }
        for future in as_completed(futures):
            ind = futures[future]
            try:
                results.append(future.result())
            except Exception as exc:
                err_msg = f"[{ind}] Unhandled industry thread exception: {exc}"
                logger.error(f"[WORKFLOW] {err_msg}", exc=exc)
                coordinator.record_error(err_msg)

    return results


async def run_prospect_workflow(
    user_id: str,
    org_id: str,
    target_industries: Optional[List[str]] = None,
    max_attempts: int = MAX_SEARCH_ATTEMPTS,
    threshold: Optional[int] = None,
    searxng_gate: Optional[SearxngExclusiveGate] = None,
    max_consecutive_zero_pages: int = SEARXNG_MAX_CONSECUTIVE_ZERO_PAGES,
    max_pages_per_prompt: int = SEARXNG_MAX_PAGES_PER_PROMPT,
    max_prompts_per_industry: int = SEARXNG_PROMPTS_PER_INDUSTRY,
    worker_overrides: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """Execute the production threads-before-plan-agent prospecting workflow with main-thread threshold barrier."""
    effective_max = max(1, int(max_attempts or MAX_SEARCH_ATTEMPTS))
    effective_max_zeros = max(1, int(max_consecutive_zero_pages or SEARXNG_MAX_CONSECUTIVE_ZERO_PAGES))
    effective_max_pages = max(1, int(max_pages_per_prompt or SEARXNG_MAX_PAGES_PER_PROMPT))
    supabase = await get_supabase_client()

    effective_threshold = await _resolve_org_threshold(supabase, org_id, threshold)

    # 1. Pre-flight check: if user already meets or exceeds pending threshold, exit immediately
    initial_live_pending = await _count_live_pending(supabase, org_id, user_id)
    initial_pending = initial_live_pending if initial_live_pending is not None else 0
    if initial_pending >= effective_threshold:
        logger.info(
            f"[WORKFLOW PRE-FLIGHT] Pending count ({initial_pending}) already >= threshold ({effective_threshold}) "
            f"for user={user_id}; skipping LLM and SearXNG calls."
        )
        return {
            "user_context": None,
            "accepted_companies": [],
            "seen_domains": [],
            "executed_queries": [],
            "search_attempts": 0,
            "threshold_met": True,
            "pending_count": initial_pending,
            "pipeline_stats": {
                "searched": 0,
                "candidates": 0,
                "scraped": 0,
                "verified": 0,
                "accepted": 0,
                "total_pending_estimate": initial_pending,
                "threshold": effective_threshold,
                "preflight_skipped": True,
            },
            "errors": [],
        }

    # 2. Load UserContext once (skills, target_industries, selected_country, org metadata)
    loaded = await load_user_context_node(
        {
            "user_context": UserContext(
                user_id=user_id,
                org_id=org_id,
                full_name="",
                email="",
                target_industries=list(target_industries or []),
            ),
        }
    )
    user_context: UserContext = loaded["user_context"]

    # Deduplicate target industries while preserving order
    industries: List[str] = []
    seen_ind_lower: Set[str] = set()
    for raw_ind in user_context.target_industries or []:
        clean_ind = (raw_ind or "").strip()
        if clean_ind and clean_ind.lower() not in seen_ind_lower:
            seen_ind_lower.add(clean_ind.lower())
            industries.append(clean_ind)

    if not industries:
        raise ValueError("Target Industries are missing from the state.")

    # 3. Pre-load existing org domains (every prompt always starts fresh at page=1 per thread)
    existing_org_domains = await _fetch_all_existing_org_domains(supabase, org_id)

    # 4. Initialize shared thread-safe PipelineCoordinator + graceful deadline watchdog timer
    coordinator = PipelineCoordinator(
        threshold=effective_threshold,
        initial_pending=initial_pending,
        seen_domains=existing_org_domains,
        deadline_monotonic=time.monotonic() + WORKFLOW_GRACEFUL_TIMEOUT_SECONDS,
    )

    def _trigger_graceful_deadline() -> None:
        logger.warning(
            f"[WORKFLOW] Reached graceful timeout ({WORKFLOW_GRACEFUL_TIMEOUT_SECONDS}s) for user={user_id}; "
            f"signaling all industry threads to stop cleanly before ARQ hard timeout."
        )
        coordinator.request_stop()

    deadline_timer = threading.Timer(WORKFLOW_GRACEFUL_TIMEOUT_SECONDS, _trigger_graceful_deadline)
    deadline_timer.daemon = True
    deadline_timer.start()

    rounds_executed = 0
    threshold_met = False
    effective_pending = initial_pending
    worker_summaries: List[Dict[str, Any]] = []

    # 5. Main-thread orchestration loop: spawn N industry threads -> join -> check threshold -> redo if needed
    try:
        for round_num in range(1, effective_max + 1):
            if coordinator.should_stop():
                break

            await _renew_user_search_lock_ttl(user_id)
            stored_before_round = coordinator.accepted_this_run

            logger.section(
                f"[WORKFLOW] Round {round_num}/{effective_max} — Spawning {len(industries)} Industry Thread(s)",
                [
                    f"User ID          : {user_id}",
                    f"Target Country   : {getattr(user_context, 'selected_country', None) or 'Any (Global)'}",
                    f"Industries ({len(industries)})   : {industries}",
                    f"Pending / Target : {effective_pending}/{effective_threshold}",
                    f"Pagination       : start=1, max_consecutive_zeros={effective_max_zeros}, max_pages/prompt={effective_max_pages}, prompts/industry={max_prompts_per_industry}",
                    f"Pre-loaded Seen  : {len(coordinator.seen_domains)} domain(s), {len(coordinator.executed_queries)} query(ies)",
                ],
            )

            try:
                round_results = await asyncio.to_thread(
                    _run_industry_round_in_threads,
                    industries=industries,
                    user_context=user_context,
                    max_consecutive_zero_pages=effective_max_zeros,
                    max_pages_per_prompt=effective_max_pages,
                    coordinator=coordinator,
                    round_num=round_num,
                    searxng_gate=searxng_gate,
                    max_prompts_per_industry=max_prompts_per_industry,
                    worker_overrides=worker_overrides,
                )
            except asyncio.CancelledError:
                coordinator.request_stop()
                raise

            rounds_executed = round_num

            for wr in round_results:
                worker_summaries.append(
                    {
                        "round": wr.round_num,
                        "industry": wr.industry,
                        "thread_name": wr.thread_name,
                        "thread_ident": wr.thread_ident,
                        "prompts_generated": wr.prompts_generated,
                        "prompts_executed": wr.prompts_executed,
                        "pages_searched": wr.pages_searched,
                        "max_page_reached": wr.max_page_reached,
                        "claimed_domains": wr.claimed_domains,
                        "stored_count": len(wr.stored_companies),
                    }
                )

            # Propagate fatal errors (e.g., outbound TCP port 25 blocked) immediately
            if coordinator.fatal_error is not None:
                raise coordinator.fatal_error

            round_accepted = coordinator.accepted_this_run - stored_before_round

            # Main thread barrier check: compare shared coordinator + live DB pending count against threshold
            live_pending = await _count_live_pending(supabase, org_id, user_id)
            if live_pending is not None:
                coordinator.sync_live_pending(live_pending)
                effective_pending = live_pending
            else:
                effective_pending = coordinator.total_pending_estimate

            logger.info(
                f"[WORKFLOW] Round {round_num}/{effective_max} joined: "
                f"round_stored={round_accepted}, total_stored={coordinator.accepted_this_run}, "
                f"pending={effective_pending}/{effective_threshold}."
            )

            if effective_pending >= effective_threshold:
                threshold_met = True
                logger.info(
                    f"[WORKFLOW] Threshold reached ({effective_pending} >= {effective_threshold}) — ending workflow."
                )
                break

            if round_num >= effective_max or coordinator.is_deadline_exceeded():
                logger.info(
                    f"[WORKFLOW] Ending after round {round_num}/{effective_max} "
                    f"(pending={effective_pending}/{effective_threshold}, deadline_exceeded={coordinator.is_deadline_exceeded()})."
                )
                break
    finally:
        deadline_timer.cancel()

    # 6. Persist final search progress once on the main thread
    final_last_page = (
        max((int(wr.get("max_page_reached") or 0) for wr in worker_summaries), default=0)
        if coordinator.accepted_this_run > 0
        else 0
    )
    if is_valid_uuid(org_id):
        await store_search_progress(
            [
                SearchProgress(
                    user_id=str(user_id) if is_valid_uuid(user_id) else None,
                    org_id=str(org_id),
                    last_page_fetched=final_last_page,
                    last_fetched_at=datetime.now(timezone.utc),
                    source=SearchProgressSource.SEARXNG,
                )
            ]
        )

    stats = coordinator.snapshot_stats()
    stats["rounds_executed"] = rounds_executed
    stats["threshold_met"] = threshold_met
    stats["last_page_fetched"] = final_last_page
    stats["workers"] = worker_summaries

    return {
        "user_context": user_context,
        "accepted_companies": list(coordinator.stored_companies),
        "seen_domains": list(coordinator.seen_domains),
        "executed_queries": sorted(coordinator.executed_queries),
        "search_attempts": rounds_executed,
        "threshold_met": threshold_met,
        "pending_count": effective_pending,
        "pipeline_stats": stats,
        "errors": list(coordinator.errors),
    }


__all__ = [
    "MAX_SEARCH_ATTEMPTS",
    "MIN_SEARCH_ACCEPT_RATE",
    "route_after_search",
    "route_after_prefilter",
    "route_after_verification",
    "check_companies_logic",
    "app_graph",
    "run_prospect_workflow",
]
