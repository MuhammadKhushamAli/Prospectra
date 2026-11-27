"""Helper functions for buyer fit qualification, signal attachment, and search feedback synthesis."""

from __future__ import annotations

from typing import Any, Dict, List, Optional

from app.models.company import Company
from app.utils.helpers.state_helpers import extract_skill_names


def matches_selected_country(auth_info: Any, target_country: Optional[str] = None) -> bool:
    """Return True if no target country is set or the authenticated company matches the target country."""
    clean_country = (target_country or "").strip()
    if not clean_country:
        return True
    return bool(getattr(auth_info, "matches_target_country", True))


def is_eligible_operating_company(
    auth_info: Any,
    target_country: Optional[str] = None,
) -> bool:
    """Return True if the candidate is a real operating business, NOT a competing dev agency, and matches target_country."""
    if not getattr(auth_info, "is_real_operating_business", False):
        return False
    if getattr(auth_info, "is_service_provider", False):
        return False
    if not matches_selected_country(auth_info, target_country):
        return False
    return True


def has_industry_alignment(auth_info: Any, target_industries: List[str]) -> bool:
    """Return True if no target industries are required or the LLM matched at least one."""
    if not target_industries:
        return True
    matched = (getattr(auth_info, "matched_industry", None) or "").strip()
    if matched:
        return True
    auth_targets = [
        ind.strip()
        for ind in (getattr(auth_info, "target_industries", None) or [])
        if isinstance(ind, str) and ind.strip()
    ]
    return bool(auth_targets)


def passes_buyer_criteria(
    auth_info: Any,
    target_industries: List[str],
    target_country: Optional[str] = None,
) -> bool:
    """Check buyer criteria: real operating business, not a competing dev agency, matches target country, and aligned with target industries."""
    if not is_eligible_operating_company(auth_info, target_country=target_country):
        return False
    if not has_industry_alignment(auth_info, target_industries):
        return False
    return True


def alignment_rank_key(
    company: Company,
    auth_info: Any,
    target_industries: List[str],
) -> tuple[int, int, int, int]:
    """Ranking key favoring industry alignment, higher auth score, external-need fit, and verified emails."""
    industry_aligned = 1 if has_industry_alignment(auth_info, target_industries) else 0
    score = int(getattr(auth_info, "score", 0) or 0)
    no_in_house_dev = 1 if getattr(auth_info, "has_in_house_tech_team", "unknown") != "yes" else 0
    verified_emails = len([ce for ce in (company.emails or []) if getattr(ce, "is_verified", False)])
    return (industry_aligned, score, no_in_house_dev, verified_emails)


def describe_rejection_reason(
    auth_info: Any,
    target_industries: List[str],
    min_score: int,
    target_country: Optional[str] = None,
) -> str:
    """Build a human-readable rejection reason explaining why a candidate was excluded."""
    if not getattr(auth_info, "is_real_operating_business", False):
        return getattr(auth_info, "feedback", None) or "Not a real operating business"
    if getattr(auth_info, "is_service_provider", False):
        return getattr(auth_info, "feedback", None) or "Direct competing software agency / service provider"
    if not matches_selected_country(auth_info, target_country):
        detected = (getattr(auth_info, "detected_country", None) or "").strip()
        default_msg = (
            f"Company is in {detected}, does not match target country ({target_country})"
            if detected
            else f"Company does not match target country ({target_country})"
        )
        return getattr(auth_info, "feedback", None) or default_msg
    if getattr(auth_info, "feedback", None):
        return str(auth_info.feedback)
    if target_industries and not has_industry_alignment(auth_info, target_industries):
        return "Does not align with selected target industries"
    score = getattr(auth_info, "score", 0)
    return f"Alignment score {score} below minimum threshold ({min_score})"


def apply_auth_signals_to_company(
    company: Company,
    auth_info: Any,
    verified_email_count: int,
) -> None:
    """Populate a Company instance and its raw_signals dict with LLM authentication results."""
    if not isinstance(company.raw_signals, dict):
        company.raw_signals = {}

    needed_skills = getattr(auth_info, "needed_skills", []) or getattr(auth_info, "user_skills", [])
    needed_services = getattr(auth_info, "needed_services", [])
    need_signals = getattr(auth_info, "need_signals", [])
    need_hypothesis = getattr(auth_info, "need_hypothesis", "")
    proposed_solution = getattr(auth_info, "proposed_solution", "")
    services_offered = company.scraped.services_offered if company.scraped else []
    digital_features = company.scraped.digital_features if company.scraped else []
    about_text = company.scraped.about_text if company.scraped else ""

    company.about_text = about_text
    company.need_hypothesis = need_hypothesis
    company.needed_skills = needed_skills
    company.needed_services = needed_services
    company.need_signals = need_signals
    company.proposed_solution = proposed_solution
    company.services_offered = services_offered
    company.digital_features = digital_features
    company.auth_score = auth_info.score
    company.auth_feedback = auth_info.feedback

    company.raw_signals["auth_score"] = auth_info.score
    company.raw_signals["auth_feedback"] = auth_info.feedback
    company.raw_signals["is_service_provider"] = getattr(auth_info, "is_service_provider", False)
    company.raw_signals["has_in_house_tech_team"] = getattr(auth_info, "has_in_house_tech_team", "unknown")
    company.raw_signals["need_signals"] = need_signals
    company.raw_signals["need_hypothesis"] = need_hypothesis
    company.raw_signals["proposed_solution"] = proposed_solution
    company.raw_signals["needed_skills"] = needed_skills
    company.raw_signals["needed_services"] = needed_services
    company.raw_signals["user_skills"] = needed_skills
    company.raw_signals["services_offered"] = services_offered
    company.raw_signals["digital_features"] = digital_features
    company.raw_signals["matched_industry"] = getattr(auth_info, "matched_industry", None)
    company.raw_signals["target_industries"] = auth_info.target_industries
    company.raw_signals["detected_country"] = getattr(auth_info, "detected_country", None)
    company.raw_signals["matches_target_country"] = getattr(auth_info, "matches_target_country", True)
    company.raw_signals["verified_email_count"] = verified_email_count

    matched_industry = (getattr(auth_info, "matched_industry", None) or "").strip()
    if matched_industry:
        company.industry = matched_industry

    if auth_info.corrected_name:
        company.name = auth_info.corrected_name


def build_iteration_search_feedback(
    pipeline_stats: Dict[str, Any],
    rejection_feedbacks: List[str],
) -> str:
    """Synthesize structured search feedback from pipeline stats and sample rejections."""
    feedback_parts: List[str] = []
    if pipeline_stats:
        feedback_parts.append(
            f"Pipeline Stats: Searched {pipeline_stats.get('searched', 0)}, "
            f"Blocked {pipeline_stats.get('blocked', 0)}, "
            f"Prefilter Dropped {pipeline_stats.get('prefilter_dropped', 0)}, "
            f"Discarded No Reachable Email {pipeline_stats.get('discarded_no_email_count', 0)}."
        )

    if rejection_feedbacks:
        sample_rejections = rejection_feedbacks[:5]
        feedback_parts.append("Sample Rejections:\n" + "\n".join(f"- {r}" for r in sample_rejections))
        feedback_parts.append(
            "MANDATE FOR NEXT ITERATION: Shift search terms toward non-technical business operators. "
            "Avoid queries that match agencies, aggregators, or tech consulting firms."
        )

    return "\n\n".join(feedback_parts)


def build_reformation_search_feedback(
    user_context: Any,
    search_prompt: Any,
    success_rate: float,
    rejection_feedbacks: List[str],
) -> str:
    """Construct the reformation prompt when low acceptance rate repeats after page 0 retry."""
    skills_names = extract_skill_names(user_context)
    skills_str = ", ".join(skills_names) if skills_names else "Technical solutions"
    industries_str = (
        ", ".join(user_context.target_industries or [])
        if (user_context and getattr(user_context, "target_industries", None))
        else "Not specified"
    )
    selected_country = (
        (getattr(user_context, "selected_country", None) or "").strip() or None
        if user_context
        else None
    )

    if search_prompt and getattr(search_prompt, "searxng", None):
        queries = getattr(search_prompt.searxng, "queries", [])
        last_prompt_text = "\n".join(f"- Industry: {q.target_industry} | Query: {q.query}" for q in queries)
    elif search_prompt and hasattr(search_prompt, "model_dump_json"):
        last_prompt_text = search_prompt.model_dump_json(indent=2)
    else:
        last_prompt_text = str(search_prompt or "None")

    country_mandate = (
        f" Keep EVERY regenerated query strictly focused on companies in {selected_country}."
        if selected_country
        else ""
    )

    reformation_parts = [
        "=== REFORMATION PROMPT ===",
        f"Targeted Industry: {industries_str}",
        f"Target Country: {selected_country or 'Any (Global)'}",
        f"User Skill(s): {skills_str}",
        f"Status: The generated prompt is not providing unique companies now for skill(s) '{skills_str}' and targeted industry '{industries_str}'. "
        f"Low acceptance/success rate ({success_rate:.1%}) repeated even after resetting search progress to page 0.",
        "",
        "=== LAST GENERATED PROMPT (PREVIOUS QUERIES) ===",
        last_prompt_text,
        "",
        "=== MANDATE FOR REGENERATION ===",
        f"Formulate completely new, distinct search queries for {industries_str} and {skills_str}. "
        f"Pivot to alternative operational business niches, non-technical commercial workflows, or different search phrasing to discover unique, authentic companies without repeating the last queries above.{country_mandate}",
    ]
    if rejection_feedbacks:
        reformation_parts.append("\nSample Rejection Reasons:\n" + "\n".join(f"- {r}" for r in rejection_feedbacks[:5]))

    return "\n".join(reformation_parts)
