"""Per-industry dedicated worker thread executing Plan -> gated SearXNG -> scrape -> prefilter -> Reacher -> auth -> DB upsert."""

from __future__ import annotations

import asyncio
from dataclasses import dataclass, field
import threading
from typing import Any, Awaitable, Callable, Dict, List, Optional, Tuple
import uuid

import httpx

from app.agents.company_authenticator.company_auth_agent import authenticate_company
from app.agents.params_generation.param_gen_agent import generate_params_for_industry
from app.agents.params_generation.pydantic_model import IndustrySearchPlan, SearxngQuery
from app.core.logging_config import get_node_logger
from app.langgraph.company_finder.state.pipeline_coordinator import PipelineCoordinator
from app.langgraph.company_finder.tools.helpers.company_auth_node_helpers import (
    auth_single_company,
)
from app.langgraph.company_finder.tools.helpers.filter_companies_helpers import (
    alignment_rank_key,
    apply_auth_signals_to_company,
    describe_rejection_reason,
    is_eligible_operating_company,
    passes_buyer_criteria,
)
from app.langgraph.company_finder.tools.helpers.prefilter_helpers import is_parked_or_empty
from app.langgraph.company_finder.tools.helpers.scrape_node_helpers import (
    scrape_single_company,
)
from app.langgraph.company_finder.tools.helpers.search_node_helpers import (
    clean_company_name,
    collect_unique_candidate_domains,
)
from app.langgraph.company_finder.tools.helpers.store_to_db_helpers import (
    build_company_db_records,
    build_verified_contact_records,
    persist_verified_contacts,
    upsert_companies_and_resolve_ids,
)
from app.langgraph.company_finder.tools.helpers.verify_emails_helpers import (
    verify_single_company_emails,
)
from app.models.company import Company
from app.models.search_progress import SearchProgressSource
from app.models.user_context import UserContext
from app.services.domain_filters import count_agency_keyword_hits
from app.services.reacher import ReacherResult
from app.services.searxng import search_searxng_sync
from app.services.searxng_gate import (
    SearxngExclusiveGate,
    SearxngGateStoppedError,
    execute_serialized_searxng_search,
)
from app.services.supabase import (
    close_current_loop_supabase_client,
    get_supabase_client,
)
from app.utils.constants.prospecting_constants import (
    COMPANY_AUTH_CONCURRENCY,
    MAX_ACCEPTED_PER_RUN,
    MAX_CANDIDATES,
    MIN_AUTH_SCORE,
    MIN_FALLBACK_AUTH_SCORE,
    REACHER_CONCURRENCY,
    SCRAPER_CONCURRENCY,
    SEARXNG_MAX_CONSECUTIVE_ZERO_PAGES,
    SEARXNG_MAX_PAGES_PER_PROMPT,
    SEARXNG_PROMPTS_PER_INDUSTRY,
)
from app.utils.helpers.time_helpers import utc_now_iso

logger = get_node_logger("industry_worker")


@dataclass
class IndustryWorkerResult:
    """Summary of one industry thread's execution within a workflow round."""

    industry: str
    thread_name: str
    thread_ident: Optional[int]
    round_num: int
    prompts_generated: int = 0
    prompts_executed: int = 0
    pages_searched: int = 0
    max_page_reached: int = 0
    raw_results: int = 0
    claimed_domains: int = 0
    scraped_companies: int = 0
    verified_companies: int = 0
    stored_companies: List[Company] = field(default_factory=list)
    errors: List[str] = field(default_factory=list)


async def _default_store_companies_to_supabase(
    reserved_companies: List[Company],
    user_context: UserContext,
) -> None:
    """Persist reserved accepted companies and verified contacts directly to Supabase."""
    if not reserved_companies:
        return

    supabase = await get_supabase_client()
    now_iso = utc_now_iso()
    company_records = build_company_db_records(
        accepted_companies=reserved_companies,
        discovered_by_user_id=user_context.user_id or None,
    )
    if not company_records:
        return

    domain_to_id = await upsert_companies_and_resolve_ids(
        supabase=supabase,
        company_records=company_records,
        accepted_companies=reserved_companies,
    )
    contact_records = build_verified_contact_records(
        accepted_companies=reserved_companies,
        domain_to_id=domain_to_id,
        now_iso=now_iso,
    )
    await persist_verified_contacts(supabase, contact_records)


def _build_claimed_companies(
    unique_domains_in_batch: Dict[str, Tuple[Any, Dict[str, Any], str, Optional[str]]],
    claimed_domains: set[str],
    org_id: str,
) -> List[Company]:
    """Instantiate Company objects for atomically claimed unseen domains."""
    companies: List[Company] = []
    for domain, (query_obj, item, website, linkedin_url) in unique_domains_in_batch.items():
        if domain.lower() not in claimed_domains:
            continue
        title = item.get("title", "")
        snippet = item.get("content", "")
        comp = Company(
            id=str(uuid.uuid4()),
            org_id=str(org_id),
            name=clean_company_name(title, domain),
            domain=domain,
            website=website,
            linkedin_url=linkedin_url,
            industry=query_obj.target_industry,
            source=SearchProgressSource.SEARXNG.value,
            search_snippet=snippet,
            search_query=query_obj.query,
            raw_signals={
                "search_title": title,
                "search_snippet": snippet,
                "search_query": query_obj.query,
            },
        )
        companies.append(comp)
        if len(companies) >= MAX_CANDIDATES:
            break
    return companies


def _prefilter_companies(scraped_companies: List[Company]) -> List[Company]:
    """Deterministically drop obvious dev agencies and parked/empty domains before Reacher."""
    survivors: List[Company] = []
    for company in scraped_companies:
        scraped = company.scraped
        combined_text = " ".join(
            [
                company.name or "",
                scraped.title if scraped else "",
                scraped.meta_description if scraped else "",
                scraped.about_text if scraped else "",
            ]
        )
        if count_agency_keyword_hits(combined_text) >= 2:
            continue
        if is_parked_or_empty(combined_text, len(company.emails)):
            continue
        survivors.append(company)
    return survivors


def _filter_and_rank_companies(
    verified_companies: List[Company],
    company_auth_scores: Dict[str, Any],
    target_industries: List[str],
    target_country: Optional[str],
) -> Tuple[List[Company], List[str]]:
    """Apply buyer & country qualification criteria and return (qualified_companies, rejection_feedbacks)."""
    primary_candidates: List[Company] = []
    fallback_candidates: List[Company] = []
    rejection_feedbacks: List[str] = []

    for company in verified_companies:
        if not company.domain:
            continue
        verified_emails = [ce for ce in (company.emails or []) if ce.is_verified]
        if not verified_emails:
            rejection_feedbacks.append(
                f"{company.name} ({company.domain}): No Reacher-verified reachable email"
            )
            continue

        auth_info = company_auth_scores.get(company.domain)
        if not auth_info:
            continue

        apply_auth_signals_to_company(company, auth_info, len(verified_emails))

        if not is_eligible_operating_company(auth_info, target_country=target_country):
            reason = describe_rejection_reason(
                auth_info,
                target_industries,
                MIN_AUTH_SCORE,
                target_country=target_country,
            )
            rejection_feedbacks.append(f"{company.name} ({company.domain}): {reason}")
            continue

        if (
            passes_buyer_criteria(auth_info, target_industries, target_country=target_country)
            and auth_info.score >= MIN_AUTH_SCORE
        ):
            primary_candidates.append(company)
        elif auth_info.score >= MIN_FALLBACK_AUTH_SCORE:
            fallback_candidates.append(company)
        else:
            reason = describe_rejection_reason(
                auth_info,
                target_industries,
                MIN_FALLBACK_AUTH_SCORE,
                target_country=target_country,
            )
            rejection_feedbacks.append(f"{company.name} ({company.domain}): {reason}")

    def _rank(comp: Company) -> Tuple[int, int, int, int]:
        return alignment_rank_key(comp, company_auth_scores.get(comp.domain), target_industries)

    primary_candidates.sort(key=_rank, reverse=True)
    fallback_candidates.sort(key=_rank, reverse=True)

    if primary_candidates:
        return primary_candidates[:MAX_ACCEPTED_PER_RUN], rejection_feedbacks
    if fallback_candidates:
        return fallback_candidates[:MAX_ACCEPTED_PER_RUN], rejection_feedbacks
    return [], rejection_feedbacks


async def _process_prompt_results(
    *,
    industry: str,
    query_obj: SearxngQuery,
    page: int,
    prompt_idx: int,
    total_prompts: int,
    raw_results: List[Dict[str, Any]],
    user_context: UserContext,
    coordinator: PipelineCoordinator,
    result: IndustryWorkerResult,
    scrape_fn: Callable[..., Awaitable[Company]],
    verify_fn: Callable[..., Awaitable[Company]],
    auth_fn: Callable[..., Awaitable[Any]],
    store_fn: Callable[[List[Company], UserContext], Awaitable[None]],
) -> int:
    """Run the full downstream pipeline for ONE prompt page after releasing the SearXNG gate, storing accepted companies immediately before returning."""
    target_country = (getattr(user_context, "selected_country", None) or "").strip() or None
    target_industries = list(getattr(user_context, "target_industries", None) or [industry])
    tag = f"thread={result.thread_name} | target={industry}"

    candidate_results: List[Tuple[Any, Dict[str, Any]]] = [(query_obj, item) for item in raw_results]
    seen_snapshot = coordinator.get_seen_domains_snapshot()
    unique_map, jobs_count, blocked_count = collect_unique_candidate_domains(
        candidate_results,
        seen_snapshot,
    )
    claimed_domains = coordinator.claim_unseen_domains(unique_map.keys())
    claimed_companies = _build_claimed_companies(unique_map, claimed_domains, user_context.org_id)

    result.raw_results += len(raw_results)
    result.claimed_domains += len(claimed_companies)
    coordinator.record_search_metrics(
        raw_results=len(raw_results),
        jobs_rejected=jobs_count,
        blocked_urls=blocked_count,
    )

    discovery_lines = [
        f"Thread          : {result.thread_name} (id={result.thread_ident})",
        f"Target Industry : {industry}",
        f"Prompt          : {prompt_idx}/{total_prompts} (page={page}) -> '{query_obj.query}'",
        f"Raw Results     : {len(raw_results)} | Claimed New: {len(claimed_companies)} (jobs rejected: {jobs_count}, blocked: {blocked_count})",
    ]
    if claimed_companies:
        discovery_lines.append(f"Discovered Companies ({len(claimed_companies)}):")
        for idx, comp in enumerate(claimed_companies, start=1):
            discovery_lines.append(
                f"  {idx}. {comp.name} ({comp.domain}) | {comp.website or comp.domain} "
                f"[thread={result.thread_name} | target={industry}]"
            )
    else:
        discovery_lines.append("Discovered Companies: 0 new unseen companies.")

    logger.section(
        f"[SEARXNG DISCOVERY] {tag} — Round {result.round_num} P{prompt_idx}/{total_prompts}",
        discovery_lines,
    )

    if not claimed_companies or coordinator.should_stop():
        return 0

    # 1. Web scraping
    logger.info(
        f"[WEB SCRAPER][{tag}] Entering Web Scraper for {len(claimed_companies)} discovered company(ies)..."
    )
    scrape_sem = asyncio.Semaphore(SCRAPER_CONCURRENCY)
    scraped_companies: List[Company] = []
    async with httpx.AsyncClient(verify=False) as scrape_client:
        scrape_tasks = [
            scrape_fn(scrape_client, comp, scrape_sem)
            for comp in claimed_companies
        ]
        scrape_outputs = await asyncio.gather(*scrape_tasks, return_exceptions=True)
        for item in scrape_outputs:
            if isinstance(item, Company) and item.scraped and item.scraped.fetch_ok:
                scraped_companies.append(item)

    result.scraped_companies += len(scraped_companies)
    coordinator.record_search_metrics(scraped=len(scraped_companies))
    logger.info(
        f"[WEB SCRAPER][{tag}] Scraped {len(scraped_companies)}/{len(claimed_companies)} company(ies)."
    )

    if not scraped_companies or coordinator.should_stop():
        return 0

    # 2. Deterministic pre-filter
    survivors = _prefilter_companies(scraped_companies)
    logger.info(
        f"[PRE-FILTER][{tag}] {len(survivors)}/{len(scraped_companies)} company(ies) passed pre-filter."
    )
    if not survivors or coordinator.should_stop():
        return 0

    # 3. Reacher live SMTP email verification with shared cross-thread cache & Port-25 fail-fast
    candidate_email_count = sum(len(c.emails or []) for c in survivors)
    survivor_preview = ", ".join(f"{c.name} ({c.domain})" for c in survivors[:8])
    if len(survivors) > 8:
        survivor_preview += f" ... +{len(survivors) - 8} more"
    logger.info(
        f"[REACHER][{tag}] Entering Reacher phase for {len(survivors)} company(ies) "
        f"({candidate_email_count} scraped email(s)): {survivor_preview}."
    )
    reacher_sem = asyncio.Semaphore(REACHER_CONCURRENCY)
    local_email_cache: Dict[str, ReacherResult] = coordinator.snapshot_email_cache()
    pre_existing_cache_keys = set(local_email_cache.keys())
    verified_companies: List[Company] = []

    async with httpx.AsyncClient() as reacher_client:
        if verify_fn is verify_single_company_emails:
            verify_tasks = [
                verify_single_company_emails(
                    reacher_client,
                    comp,
                    reacher_sem,
                    local_email_cache,
                    stop_event=coordinator.stop_event,
                )
                for comp in survivors
            ]
        else:
            verify_tasks = [
                verify_fn(reacher_client, comp, reacher_sem, local_email_cache)
                for comp in survivors
            ]
        verify_outputs = await asyncio.gather(*verify_tasks, return_exceptions=True)
        for item in verify_outputs:
            if isinstance(item, Company) and len(item.emails) > 0:
                verified_companies.append(item)

    new_cache_entries = {
        k: v for k, v in local_email_cache.items() if k not in pre_existing_cache_keys
    }
    if new_cache_entries:
        coordinator.cache_email_results(new_cache_entries)
        # Only raise Port-25 fatal error if workflow wasn't already cancelled/timed out AND
        # globally across all threads zero emails returned a live verdict ('safe'/'risky'/'invalid').
        min_domains_for_port25_check = 1 if len(target_industries) <= 1 else 3
        if not coordinator.should_stop() and coordinator.assess_global_port_25_block(
            min_distinct_domains=min_domains_for_port25_check
        ):
            err_msg = (
                "Outbound TCP port 25 is blocked by your ISP or hosting provider. "
                "Reacher cannot perform live SMTP verification and all emails returned 'unknown'. "
                "Please enable port 25 or deploy to a host with open port 25."
            )
            logger.error(f"[INDUSTRY WORKER][{tag}] {err_msg}")
            raise RuntimeError(err_msg)

    result.verified_companies += len(verified_companies)
    coordinator.record_search_metrics(verified=len(verified_companies))
    verified_preview = ", ".join(
        f"{c.name} ({c.domain}, {len(c.emails)} email(s))" for c in verified_companies[:8]
    ) or "none"
    logger.info(
        f"[REACHER][{tag}] Verified {len(verified_companies)}/{len(survivors)} company(ies): {verified_preview}."
    )

    if not verified_companies or coordinator.should_stop():
        return 0

    # 4. LLM company authentication & strict buyer / country filter
    logger.info(
        f"[COMPANY AUTH][{tag}] Entering Company Auth for {len(verified_companies)} verified company(ies)..."
    )
    auth_sem = asyncio.Semaphore(COMPANY_AUTH_CONCURRENCY)
    auth_tasks = [
        auth_single_company(user_context, comp, auth_sem, auth_fn=auth_fn)
        for comp in verified_companies
        if comp.domain
    ]
    auth_outputs = await asyncio.gather(*auth_tasks)

    company_auth_scores: Dict[str, Any] = {}
    for domain, score_obj, err in auth_outputs:
        if err:
            result.errors.append(err)
            coordinator.record_error(err)
        if domain and score_obj:
            company_auth_scores[domain] = score_obj

    qualified, rejection_feedbacks = _filter_and_rank_companies(
        verified_companies=verified_companies,
        company_auth_scores=company_auth_scores,
        target_industries=target_industries,
        target_country=target_country,
    )
    if rejection_feedbacks:
        coordinator.record_industry_feedback(industry, rejection_feedbacks)

    qualified_preview = ", ".join(
        f"{c.name} ({c.domain}, score={c.auth_score})" for c in qualified[:8]
    ) or "none"
    logger.info(
        f"[COMPANY AUTH][{tag}] Qualified {len(qualified)}/{len(verified_companies)} company(ies): {qualified_preview}."
    )

    if not qualified or coordinator.should_stop():
        return 0

    # 5. Reserve slots and IMMEDIATELY upsert accepted companies & contacts to Supabase BEFORE advancing to next page
    reserved = coordinator.reserve_accepted_companies(qualified)
    if not reserved:
        return 0

    try:
        await store_fn(reserved, user_context)
        result.stored_companies.extend(reserved)
        stored_names = ", ".join(f"{c.name} ({c.domain})" for c in reserved)
        logger.info(
            f"[STORE TO DB][{tag}] Stored {len(reserved)} accepted company(ies) on page={page}: {stored_names} "
            f"(progress={coordinator.total_pending_estimate}/{coordinator.threshold})."
        )
        return len(reserved)
    except Exception as exc:
        coordinator.release_unpersisted_companies(reserved)
        err_msg = f"[{tag}] Failed to store accepted companies to Supabase: {exc}"
        logger.error(f"[STORE TO DB]{err_msg}", exc=exc)
        result.errors.append(err_msg)
        coordinator.record_error(err_msg)
        return 0


async def _run_industry_worker_async(
    *,
    industry: str,
    user_context: UserContext,
    max_consecutive_zero_pages: int,
    max_pages_per_prompt: int,
    coordinator: PipelineCoordinator,
    round_num: int,
    searxng_gate: Optional[SearxngExclusiveGate],
    max_prompts: int,
    plan_fn: Callable[..., Awaitable[IndustrySearchPlan]],
    search_fn: Callable[..., List[Dict[str, Any]]],
    scrape_fn: Callable[..., Awaitable[Company]],
    verify_fn: Callable[..., Awaitable[Company]],
    auth_fn: Callable[..., Awaitable[Any]],
    store_fn: Callable[[List[Company], UserContext], Awaitable[None]],
    result: IndustryWorkerResult,
) -> IndustryWorkerResult:
    """Async body running inside a thread's private event loop."""
    target_country = (getattr(user_context, "selected_country", None) or "").strip() or None
    effective_max_zeros = max(1, int(max_consecutive_zero_pages or SEARXNG_MAX_CONSECUTIVE_ZERO_PAGES))
    effective_max_pages = max(1, int(max_pages_per_prompt or SEARXNG_MAX_PAGES_PER_PROMPT))
    tag = f"thread={result.thread_name} | target={industry}"

    try:
        if coordinator.should_stop():
            return result

        prev_queries = coordinator.get_previous_industry_queries(industry)
        feedback_items = coordinator.get_industry_feedback(industry)
        industry_feedback = (
            "\n".join(f"- {item}" for item in feedback_items[-10:])
            if feedback_items
            else None
        )

        logger.info(
            f"[INDUSTRY WORKER:{industry}] Round {round_num} started on {result.thread_name}: "
            f"generating up to {max_prompts} skill-targeted prompt(s)."
        )

        plan = await plan_fn(
            user_context=user_context,
            target_industry=industry,
            previous_queries=prev_queries,
            industry_feedback=industry_feedback,
            max_prompts=max_prompts,
            excluded_queries=prev_queries,
        )
        prompts = list(plan.prompts or [])
        result.prompts_generated = len(prompts)

        prompt_log_lines = [
            f"Thread          : {result.thread_name} (id={result.thread_ident})",
            f"Target Industry : {industry}",
            f"Target Country  : {target_country or 'Any (Global)'}",
            f"Pagination Rule : start=1, max_consecutive_zeros={effective_max_zeros}, max_pages={effective_max_pages}",
            f"Generated Prompts ({len(prompts)}):",
        ]
        for p_idx, p_obj in enumerate(prompts, start=1):
            skills_hint = f" skills={p_obj.target_skills}" if getattr(p_obj, "target_skills", None) else ""
            prompt_log_lines.append(f"  {p_idx}. {p_obj.query}{skills_hint}")
        logger.section(
            f"[PLAN AGENT] {tag} — Round {round_num}",
            prompt_log_lines,
        )

        if not prompts or coordinator.should_stop():
            return result

        with httpx.Client() as sync_http_client:
            for prompt_idx, query_obj in enumerate(prompts, start=1):
                if coordinator.should_stop():
                    break

                coordinator.record_previous_industry_query(industry, query_obj.query)

                page = 1
                consecutive_zeros = 0
                duplicate_prompt_skipped = False

                while page <= effective_max_pages and consecutive_zeros < effective_max_zeros:
                    if coordinator.should_stop():
                        break

                    if not coordinator.claim_query(query_obj.query, page, target_country):
                        if page == 1:
                            duplicate_prompt_skipped = True
                            logger.info(
                                f"[PAGINATION][{tag}] Skipping duplicate prompt P{prompt_idx}/{len(prompts)} "
                                f"already claimed at page=1: '{query_obj.query[:100]}'"
                            )
                            break
                        logger.info(
                            f"[PAGINATION][{tag}] Skipping already-claimed page={page} for "
                            f"P{prompt_idx}/{len(prompts)}: '{query_obj.query[:100]}'"
                        )
                        page += 1
                        continue

                    try:
                        raw_results = execute_serialized_searxng_search(
                            lambda q=query_obj.query, p=page: search_fn(
                                sync_http_client,
                                q,
                                page=p,
                                language=plan.language,
                                time_range=plan.time_range,
                            ),
                            label=f"{tag} | R{round_num} P{prompt_idx}/{len(prompts)} p={page}",
                            stop_event=coordinator.stop_event,
                            gate=searxng_gate,
                        )
                        result.prompts_executed += 1
                        result.pages_searched += 1
                        result.max_page_reached = max(result.max_page_reached, page)
                    except SearxngGateStoppedError:
                        return result
                    except Exception as exc:
                        err_msg = f"[{tag}] SearXNG query error (p={page}): {exc}"
                        result.errors.append(err_msg)
                        coordinator.record_error(err_msg)
                        consecutive_zeros += 1
                        logger.warning(
                            f"[PAGINATION][{tag}] P{prompt_idx}/{len(prompts)} page={page}: "
                            f"SearXNG error ({exc}) — consecutive_zeros={consecutive_zeros}/{effective_max_zeros}."
                        )
                        page += 1
                        continue

                    if not raw_results:
                        consecutive_zeros += 1
                        logger.info(
                            f"[PAGINATION][{tag}] P{prompt_idx}/{len(prompts)} page={page}: "
                            f"0 SearXNG results (consecutive_zeros={consecutive_zeros}/{effective_max_zeros})."
                        )
                        page += 1
                        continue

                    if coordinator.should_stop():
                        break

                    # Gate is already released — run scrape -> prefilter -> Reacher -> Company Auth -> IMMEDIATE DB upsert before next page
                    accepted_on_page = await _process_prompt_results(
                        industry=industry,
                        query_obj=query_obj,
                        page=page,
                        prompt_idx=prompt_idx,
                        total_prompts=len(prompts),
                        raw_results=raw_results,
                        user_context=user_context,
                        coordinator=coordinator,
                        result=result,
                        scrape_fn=scrape_fn,
                        verify_fn=verify_fn,
                        auth_fn=auth_fn,
                        store_fn=store_fn,
                    )

                    if coordinator.should_stop():
                        break

                    if accepted_on_page == 0:
                        consecutive_zeros += 1
                        logger.info(
                            f"[PAGINATION][{tag}] P{prompt_idx}/{len(prompts)} page={page}: "
                            f"0 accepted companies after Company Auth (consecutive_zeros={consecutive_zeros}/{effective_max_zeros})."
                        )
                    else:
                        consecutive_zeros = 0
                        logger.info(
                            f"[PAGINATION][{tag}] P{prompt_idx}/{len(prompts)} page={page}: "
                            f"stored {accepted_on_page} accepted company(ies) to DB — "
                            f"reset consecutive_zeros=0, advancing to page {page + 1}."
                        )

                    page += 1

                if not duplicate_prompt_skipped:
                    if coordinator.should_stop():
                        exit_reason = "workflow stop signal"
                    elif consecutive_zeros >= effective_max_zeros:
                        exit_reason = f"reached {consecutive_zeros}/{effective_max_zeros} consecutive zero-company pages"
                    else:
                        exit_reason = f"reached max page cap ({effective_max_pages})"
                    logger.info(
                        f"[PAGINATION][{tag}] Finished P{prompt_idx}/{len(prompts)} ('{query_obj.query[:80]}') "
                        f"at last_page={page - 1}: {exit_reason}."
                    )
    except RuntimeError as exc:
        if "port 25" in str(exc).lower():
            coordinator.record_fatal_error(exc)
        else:
            err_msg = f"[{industry}] Worker runtime error: {exc}"
            logger.error(f"[INDUSTRY WORKER:{industry}] {err_msg}", exc=exc)
            result.errors.append(err_msg)
            coordinator.record_error(err_msg)
    except Exception as exc:
        err_msg = f"[{industry}] Worker error: {exc}"
        logger.error(f"[INDUSTRY WORKER:{industry}] {err_msg}", exc=exc)
        result.errors.append(err_msg)
        coordinator.record_error(err_msg)
    finally:
        await close_current_loop_supabase_client()

    return result


def run_industry_worker_thread(
    *,
    industry: str,
    user_context: UserContext,
    coordinator: PipelineCoordinator,
    round_num: int,
    max_consecutive_zero_pages: int = SEARXNG_MAX_CONSECUTIVE_ZERO_PAGES,
    max_pages_per_prompt: int = SEARXNG_MAX_PAGES_PER_PROMPT,
    searxng_gate: Optional[SearxngExclusiveGate] = None,
    max_prompts: int = SEARXNG_PROMPTS_PER_INDUSTRY,
    plan_fn: Optional[Callable[..., Awaitable[IndustrySearchPlan]]] = None,
    search_fn: Optional[Callable[..., List[Dict[str, Any]]]] = None,
    scrape_fn: Optional[Callable[..., Awaitable[Company]]] = None,
    verify_fn: Optional[Callable[..., Awaitable[Company]]] = None,
    auth_fn: Optional[Callable[..., Awaitable[Any]]] = None,
    store_fn: Optional[Callable[[List[Company], UserContext], Awaitable[None]]] = None,
) -> IndustryWorkerResult:
    """Thread entry point executing a single target industry's full prospecting pipeline."""
    current = threading.current_thread()
    worker_result = IndustryWorkerResult(
        industry=industry,
        thread_name=current.name,
        thread_ident=current.ident,
        round_num=round_num,
    )
    return asyncio.run(
        _run_industry_worker_async(
            industry=industry,
            user_context=user_context,
            max_consecutive_zero_pages=max_consecutive_zero_pages,
            max_pages_per_prompt=max_pages_per_prompt,
            coordinator=coordinator,
            round_num=round_num,
            searxng_gate=searxng_gate,
            max_prompts=max_prompts,
            plan_fn=plan_fn or generate_params_for_industry,
            search_fn=search_fn or search_searxng_sync,
            scrape_fn=scrape_fn or scrape_single_company,
            verify_fn=verify_fn or verify_single_company_emails,
            auth_fn=auth_fn or authenticate_company,
            store_fn=store_fn or _default_store_companies_to_supabase,
            result=worker_result,
        )
    )


__all__ = [
    "IndustryWorkerResult",
    "run_industry_worker_thread",
]
