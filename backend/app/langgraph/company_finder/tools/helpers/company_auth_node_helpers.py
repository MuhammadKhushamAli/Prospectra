"""Helper functions for the company authentication LangGraph node."""

from __future__ import annotations

import asyncio
from typing import Any, Callable, Dict, List, Optional

from app.agents.company_authenticator.company_auth_agent import authenticate_company
from app.core.logging_config import get_node_logger
from app.langgraph.company_finder.tools.helpers.filter_companies_helpers import (
    is_eligible_operating_company,
    passes_buyer_criteria,
)
from app.models.company import Company
from app.utils.constants.prospecting_constants import (
    MIN_AUTH_SCORE,
    MIN_FALLBACK_AUTH_SCORE,
)

logger = get_node_logger("company_auth")


async def auth_single_company(
    user_context: Any,
    company: Company,
    semaphore: asyncio.Semaphore,
    auth_fn: Optional[Callable[..., Any]] = None,
) -> tuple[str, Any, str | None]:
    """Score a single company with concurrency control."""
    authenticator = auth_fn or authenticate_company
    async with semaphore:
        try:
            score_result = await authenticator(
                user_context=user_context,
                searched_company=company,
            )
            return company.domain, score_result, None
        except Exception as exc:
            return company.domain, None, f"Error authenticating {company.name} ({company.domain}): {str(exc)}"


def log_company_auth_result(domain: str, score_obj: Any) -> None:
    """No-op kept for helper export compatibility (detailed per-company logs replaced by batch summary)."""
    return None


def count_qualified_authenticated_companies(
    company_auth_scores: Dict[str, Any],
    target_industries: List[str],
    target_country: Optional[str] = None,
) -> int:
    """Count primary qualified companies, falling back to best-aligned eligible companies when primary count is 0."""
    primary_count = 0
    fallback_count = 0
    for score_obj in company_auth_scores.values():
        if not score_obj or not is_eligible_operating_company(score_obj, target_country=target_country):
            continue
        if score_obj.score >= MIN_AUTH_SCORE and passes_buyer_criteria(
            score_obj,
            target_industries,
            target_country=target_country,
        ):
            primary_count += 1
        elif score_obj.score >= MIN_FALLBACK_AUTH_SCORE:
            fallback_count += 1
    return primary_count if primary_count > 0 else fallback_count
