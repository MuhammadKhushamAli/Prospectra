"""Helper functions for building company authentication LLM prompts."""

from __future__ import annotations

import json

from app.models.company import Company
from app.models.summaries import CandidateCompanySummary, UserContextSummary
from app.models.user_context import UserContext
from app.utils.helpers.dataclass_helpers import dataclass_to_json


def build_candidate_company_summary(searched_company: Company) -> CandidateCompanySummary:
    """Build structured CandidateCompanySummary dataclass for LLM evaluation."""
    return CandidateCompanySummary.from_company(searched_company)


def build_company_auth_user_input(
    user_context: UserContext,
    searched_company: Company,
) -> str:
    """Format the full user input string for the company authenticator LLM."""
    user_summary = UserContextSummary.from_user_context(user_context).to_auth_prompt_dict()
    candidate_summary = build_candidate_company_summary(searched_company)
    selected_country = (getattr(user_context, "selected_country", None) or "").strip() or None

    country_directive = (
        f" STRICT COUNTRY REQUIREMENT: The user ONLY wants companies operating in or headquartered in '{selected_country}'. "
        f"Determine the company's country (`detected_country`) from its domain TLD, street address, phone code, currency, and website content. "
        f"If the company is clearly based in a different country than '{selected_country}', set `matches_target_country = false`, set `score <= 25`, and explain the mismatch in `feedback`."
        if selected_country
        else ""
    )

    return (
        f"=== USER CONTEXT (SKILLS, TARGET INDUSTRIES & COUNTRY) ===\n"
        f"{json.dumps(user_summary, indent=2)}\n\n"
        f"=== CANDIDATE COMPANY PROFILE ===\n"
        f"{dataclass_to_json(candidate_summary, indent=2)}\n\n"
        f"Evaluate this candidate company fairly according to the alignment and scoring rules. "
        f"Remember to set matched_industry to the closest exact target industry from target_industries whenever aligned."
        f"{country_directive}"
    )
