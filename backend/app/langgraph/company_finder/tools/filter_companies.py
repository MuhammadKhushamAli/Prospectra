"""LangGraph node for filtering companies based on authentication scores and buyer alignment."""

from typing import Any, Dict, List

from app.core.logging_config import get_node_logger
from app.langgraph.company_finder.state.state import GraphState
from app.langgraph.company_finder.tools.helpers.filter_companies_helpers import (
    alignment_rank_key,
    apply_auth_signals_to_company,
    build_iteration_search_feedback,
    build_reformation_search_feedback,
    describe_rejection_reason,
    is_eligible_operating_company,
    passes_buyer_criteria,
)
from app.langgraph.company_finder.tools.store_search_progress import (
    force_reset_search_page_to_zero,
    update_search_page_progress,
)
from app.models.company import Company
from app.utils.constants.prospecting_constants import (
    MAX_ACCEPTED_PER_RUN,
    MAX_SEARCH_ATTEMPTS,
    MIN_AUTH_SCORE,
    MIN_FALLBACK_AUTH_SCORE,
    MIN_SEARCH_ACCEPT_RATE,
)

logger = get_node_logger("filter_companies")


async def filter_companies_node(state: GraphState) -> Dict[str, Any]:
    """Filter authenticated companies, always selecting the best-aligned real operating prospects."""
    verified_companies = state.get("verified_companies", [])
    company_auth_scores = state.get("company_auth_scores", {})
    user_context = state.get("user_context")
    target_industries = (
        (getattr(user_context, "target_industries", None) or [])
        if user_context
        else (state.get("target_industries") or [])
    )
    target_country = (
        (getattr(user_context, "selected_country", None) or "").strip() or None
        if user_context
        else None
    )
    pipeline_stats = state.get("pipeline_stats", {})

    primary_candidates: List[Company] = []
    fallback_candidates: List[Company] = []
    rejected_companies: List[Company] = []
    rejection_feedbacks: List[str] = []

    no_email_rejected = 0
    non_business_rejected = 0
    agency_rejected = 0
    wrong_country_rejected = 0
    low_score_rejected = 0

    for company in verified_companies:
        if not company.domain:
            continue

        verified_emails = [ce for ce in (company.emails or []) if ce.is_verified]
        if not verified_emails:
            no_email_rejected += 1
            rejected_companies.append(company)
            rejection_feedbacks.append(
                f"{company.name} ({company.domain}): No Reacher-verified reachable email"
            )
            continue

        auth_info = company_auth_scores.get(company.domain)
        if not auth_info:
            continue

        apply_auth_signals_to_company(company, auth_info, len(verified_emails))

        if not is_eligible_operating_company(auth_info, target_country=target_country):
            if not getattr(auth_info, "is_real_operating_business", False):
                non_business_rejected += 1
            elif getattr(auth_info, "is_service_provider", False):
                agency_rejected += 1
            else:
                wrong_country_rejected += 1
            rejected_companies.append(company)
            reason = describe_rejection_reason(
                auth_info,
                target_industries,
                MIN_AUTH_SCORE,
                target_country=target_country,
            )
            rejection_feedbacks.append(f"{company.name} ({company.domain}): {reason}")
            continue

        if passes_buyer_criteria(auth_info, target_industries, target_country=target_country) and auth_info.score >= MIN_AUTH_SCORE:
            primary_candidates.append(company)
        elif auth_info.score >= MIN_FALLBACK_AUTH_SCORE:
            fallback_candidates.append(company)
        else:
            low_score_rejected += 1
            rejected_companies.append(company)
            reason = describe_rejection_reason(
                auth_info,
                target_industries,
                MIN_FALLBACK_AUTH_SCORE,
                target_country=target_country,
            )
            rejection_feedbacks.append(f"{company.name} ({company.domain}): {reason}")

    def _rank(comp: Company) -> tuple[int, int, int, int]:
        auth_obj = company_auth_scores.get(comp.domain)
        return alignment_rank_key(comp, auth_obj, target_industries)

    primary_candidates.sort(key=_rank, reverse=True)
    fallback_candidates.sort(key=_rank, reverse=True)

    selection_mode = "none"
    accepted_companies: List[Company] = []

    if primary_candidates:
        selection_mode = "primary"
        accepted_companies = primary_candidates[:MAX_ACCEPTED_PER_RUN]
        for unused in fallback_candidates:
            low_score_rejected += 1
            rejected_companies.append(unused)
            auth_obj = company_auth_scores.get(unused.domain)
            reason = describe_rejection_reason(
                auth_obj,
                target_industries,
                MIN_AUTH_SCORE,
                target_country=target_country,
            )
            rejection_feedbacks.append(f"{unused.name} ({unused.domain}): {reason}")
    elif fallback_candidates:
        # When 0 companies pass the strict primary bar, select the best-aligned real operating companies
        # (never agencies, non-businesses, or wrong-country companies, and strictly >= MIN_FALLBACK_AUTH_SCORE).
        selection_mode = "best_aligned_fallback"
        accepted_companies = fallback_candidates[:MAX_ACCEPTED_PER_RUN]
        for extra in fallback_candidates[MAX_ACCEPTED_PER_RUN:]:
            rejected_companies.append(extra)

    filter_lines = [
        f"Evaluated         : {len(verified_companies)} verified company(ies)",
        f"Target Country    : {target_country or 'Any (Global)'}",
        f"Selection Mode    : {selection_mode} (primary threshold={MIN_AUTH_SCORE}, fallback floor={MIN_FALLBACK_AUTH_SCORE})",
        f"Accepted          : {len(accepted_companies)} | Rejected: {len(rejected_companies)}",
        f"Rejection Causes  : non-business={non_business_rejected}, competing-agency={agency_rejected}, wrong-country={wrong_country_rejected}, low-score/unaligned={low_score_rejected}, no-email={no_email_rejected}",
    ]
    if accepted_companies:
        accepted_preview = ", ".join(
            f"{c.name} ({c.domain}, score={c.auth_score}, industry={c.industry or 'n/a'})"
            for c in accepted_companies
        )
        filter_lines.append(f"Accepted Prospects: {accepted_preview}")
    logger.section("[FILTER COMPANIES] Selection Summary", filter_lines)

    search_feedback = build_iteration_search_feedback(pipeline_stats, rejection_feedbacks)

    if not pipeline_stats.get("progress_updated_in_db"):
        await update_search_page_progress(state, success_count=len(accepted_companies))

    success_rate = pipeline_stats.get("success_rate", 0.0)
    has_low_rate = (len(accepted_companies) == 0) or (success_rate < MIN_SEARCH_ACCEPT_RATE)

    same_prompt_retries = state.get("same_prompt_retries", 0)
    same_prompt_retry_active = False
    current_attempts = state.get("search_attempts", 0)
    max_attempts = state.get("max_search_attempts") or MAX_SEARCH_ATTEMPTS

    if has_low_rate and current_attempts < max_attempts:
        if same_prompt_retries == 0:
            same_prompt_retry_active = True
            same_prompt_retries = 1
            logger.info(
                f"[FILTER COMPANIES] Success rate {success_rate:.1%} < {MIN_SEARCH_ACCEPT_RATE:.0%}: "
                f"resetting search page to 0 for retry with same prompt (next attempt {current_attempts + 1}/{max_attempts})."
            )
            await force_reset_search_page_to_zero(state)
            search_feedback = state.get("search_feedback", "")
        else:
            same_prompt_retry_active = False
            same_prompt_retries = 0
            logger.info(
                f"[FILTER COMPANIES] Success rate {success_rate:.1%} repeated after page 0 retry: "
                f"triggering prompt reformation."
            )
            search_feedback = build_reformation_search_feedback(
                user_context=user_context,
                search_prompt=state.get("search_prompt"),
                success_rate=success_rate,
                rejection_feedbacks=rejection_feedbacks,
            )

    return {
        "accepted_companies": accepted_companies,
        "rejected_companies": rejected_companies,
        "search_feedback": search_feedback,
        "search_attempts": current_attempts,
        "same_prompt_retries": same_prompt_retries,
        "same_prompt_retry_active": same_prompt_retry_active,
    }


__all__ = [
    "MIN_AUTH_SCORE",
    "MIN_FALLBACK_AUTH_SCORE",
    "MAX_ACCEPTED_PER_RUN",
    "passes_buyer_criteria",
    "filter_companies_node",
]
