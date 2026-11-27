"""LangGraph node for company authentication."""

import asyncio
from typing import Any, Dict, List

from app.agents.company_authenticator.company_auth_agent import authenticate_company
from app.core.logging_config import get_node_logger
from app.langgraph.company_finder.state.state import GraphState
from app.langgraph.company_finder.tools.helpers.company_auth_node_helpers import (
    auth_single_company,
    count_qualified_authenticated_companies,
)
from app.langgraph.company_finder.tools.helpers.filter_companies_helpers import (
    is_eligible_operating_company,
    passes_buyer_criteria,
)
from app.langgraph.company_finder.tools.store_search_progress import update_search_page_progress
from app.utils.constants.prospecting_constants import (
    COMPANY_AUTH_CONCURRENCY,
    MIN_AUTH_SCORE,
    MIN_FALLBACK_AUTH_SCORE,
)

logger = get_node_logger("company_auth")


async def authenticate_companies_node(state: GraphState) -> Dict[str, Any]:
    """Node that scores verified companies against user profile and buyer suitability."""
    user_context = state.get("user_context")
    verified_companies = state.get("verified_companies", [])

    if not user_context:
        raise ValueError("user_context is missing from the state.")

    if not verified_companies:
        logger.info("[COMPANY AUTH] 0 verified companies to authenticate.")
        return {"company_auth_scores": {}}

    semaphore = asyncio.Semaphore(COMPANY_AUTH_CONCURRENCY)
    errors = list(state.get("errors", []))

    tasks = [
        auth_single_company(user_context, comp, semaphore, auth_fn=authenticate_company)
        for comp in verified_companies
        if comp.domain
    ]
    results = await asyncio.gather(*tasks)

    company_auth_scores: Dict[str, Any] = {}
    auth_error_messages: List[str] = []
    for domain, score_obj, err in results:
        if err:
            errors.append(err)
            auth_error_messages.append(err)
        if domain and score_obj:
            company_auth_scores[domain] = score_obj

    target_industries = getattr(user_context, "target_industries", None) or []
    target_country = (getattr(user_context, "selected_country", None) or "").strip() or None
    primary_count = sum(
        1
        for s in company_auth_scores.values()
        if s
        and s.score >= MIN_AUTH_SCORE
        and passes_buyer_criteria(s, target_industries, target_country=target_country)
    )
    fallback_count = sum(
        1
        for s in company_auth_scores.values()
        if s
        and is_eligible_operating_company(s, target_country=target_country)
        and s.score >= MIN_FALLBACK_AUTH_SCORE
        and not (
            s.score >= MIN_AUTH_SCORE
            and passes_buyer_criteria(s, target_industries, target_country=target_country)
        )
    )
    success_count = count_qualified_authenticated_companies(
        company_auth_scores,
        target_industries,
        target_country=target_country,
    )

    domain_to_name = {c.domain: c.name for c in verified_companies if c.domain}
    ranked_scores = sorted(
        company_auth_scores.items(),
        key=lambda item: int(getattr(item[1], "score", 0) or 0),
        reverse=True,
    )

    log_lines = [
        f"Scored            : {len(company_auth_scores)}/{len(verified_companies)} (errors: {len(auth_error_messages)})",
        f"Target Country    : {target_country or 'Any (Global)'}",
        f"Primary Aligned   : {primary_count} (score >= {MIN_AUTH_SCORE} & industry-matched)",
        f"Fallback Aligned  : {fallback_count} (real operating businesses scoring >= {MIN_FALLBACK_AUTH_SCORE})",
    ]
    if auth_error_messages:
        log_lines.append(f"Sample Auth Error : {auth_error_messages[0]}")
    if ranked_scores:
        log_lines.append("Evaluated Companies (sorted by score):")
        for dom, s in ranked_scores[:15]:
            name = (getattr(s, "corrected_name", None) or domain_to_name.get(dom) or dom)[:36]
            ind = getattr(s, "matched_industry", None) or "none"
            real_flag = "Y" if getattr(s, "is_real_operating_business", False) else "N"
            agency_flag = "Y" if getattr(s, "is_service_provider", False) else "N"
            tech_flag = getattr(s, "has_in_house_tech_team", "unknown")
            country_flag = "Y" if getattr(s, "matches_target_country", True) else "N"
            detected_country = getattr(s, "detected_country", None) or "unknown"
            note = (getattr(s, "feedback", None) or getattr(s, "need_hypothesis", None) or "")[:90]
            log_lines.append(
                f"  - {name} ({dom}) | score={s.score} | real={real_flag} | agency={agency_flag} "
                f"| country={detected_country}({country_flag}) | tech={tech_flag} | industry={ind}"
                + (f" | {note}" if note else "")
            )
        if len(ranked_scores) > 15:
            log_lines.append(f"  ... +{len(ranked_scores) - 15} more evaluated")

    logger.section("[COMPANY AUTH] Company Alignment Summary", log_lines)

    await update_search_page_progress(state, success_count=success_count)

    return {
        "company_auth_scores": company_auth_scores,
        "errors": errors,
    }


__all__ = [
    "COMPANY_AUTH_CONCURRENCY",
    "MIN_AUTH_SCORE",
    "MIN_FALLBACK_AUTH_SCORE",
    "authenticate_company",
    "auth_single_company",
    "authenticate_companies_node",
]
