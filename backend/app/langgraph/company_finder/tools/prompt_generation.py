"""LangGraph node for generating search parameters."""

from typing import Any, Dict

from app.agents.params_generation.param_gen_agent import generate_params
from app.core.logging_config import get_node_logger
from app.langgraph.company_finder.state.state import GraphState
from app.utils.helpers.state_helpers import extract_skill_names

logger = get_node_logger("prompt_gen")


async def generate_search_prompt_node(state: GraphState) -> Dict[str, Any]:
    """Node that generates SearXNG search parameters."""
    user_context = state.get("user_context")
    search_feedback = state.get("search_feedback", None)
    previous_prompt = state.get("search_prompt", None)
    attempts = state.get("search_attempts", 0) + 1

    if not user_context:
        raise ValueError("user_context is missing from the state.")

    if not getattr(user_context, "target_industries", None):
        raise ValueError("Target Industries are missing from the state.")

    target_industries = list(user_context.target_industries or [])
    skills_names = extract_skill_names(user_context)
    industries_count = len(target_industries)

    result = await generate_params(
        user_context=user_context,
        search_feedback=search_feedback,
        previous_prompt=previous_prompt,
    )

    queries = result.searxng.queries
    industry_plans = result.searxng.industry_plans
    covered_industries = list({q.target_industry for q in queries if q.target_industry})

    log_lines = [
        f"User ID          : {getattr(user_context, 'user_id', 'unknown')}",
        f"Target Country   : {getattr(user_context, 'selected_country', None) or 'Any (Global)'}",
        f"Target Industries: {target_industries} ({len(covered_industries)}/{industries_count} covered, {len(industry_plans)} nested plan(s))",
        f"Skills ({len(skills_names)})       : {skills_names}",
        f"Language         : {result.searxng.language} | Time Range: {result.searxng.time_range or 'any'}",
        f"Generated Queries ({len(queries)}):",
    ]
    for idx, q in enumerate(queries, start=1):
        ind_label = q.target_industry or "General"
        skills_hint = f" skills={q.target_skills}" if getattr(q, "target_skills", None) else ""
        log_lines.append(f"  {idx}. [{ind_label}]{skills_hint} {q.query}")

    logger.section(
        f"[PROMPT GENERATION] Attempt #{attempts} — Search Prompt Generated",
        log_lines,
    )

    return {
        "search_prompt": result,
        "search_attempts": attempts,
        "same_prompt_retries": 0,
        "same_prompt_retry_active": False,
        "searched_companies": [],
        "scraped_companies": [],
        "verified_companies": [],
        "company_auth_scores": {},
        "accepted_companies": [],
        "rejected_companies": [],
    }
