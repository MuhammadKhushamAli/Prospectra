"""Parameter-generation agent."""

import os
from typing import Iterable, List, Optional

from openai import AsyncOpenAI

from app.agents.params_generation.helpers.param_gen_helpers import (
    _enforce_query_rules,
    _enforce_single_industry_plan,
    build_param_gen_user_input,
    build_single_industry_param_gen_input,
)
from app.core.llms.open_ai_llm import parse_structured_response
from app.models.user_context import UserContext
from app.utils.constants.agent_constants import (
    DEFAULT_EXCLUSIONS,
    DEFAULT_OPENAI_BASE_URL,
    DEFAULT_OPENAI_MODEL,
    PARAM_GEN_SYSTEM_PROMPT,
)
from app.utils.constants.prospecting_constants import SEARXNG_PROMPTS_PER_INDUSTRY
from app.utils.helpers.state_helpers import (
    extract_skill_names,
    extract_target_industries_list,
)
from .pydantic_model import (
    IndustrySearchPlan,
    PromptGenerationResponse,
    SearxngPrompt,
    SearxngQuery,
)

SYSTEM_PROMPT = PARAM_GEN_SYSTEM_PROMPT


def _build_param_gen_client() -> tuple[AsyncOpenAI, str]:
    """Instantiate an AsyncOpenAI client bound to the current event loop."""
    client = AsyncOpenAI(
        api_key=os.getenv("PARAM_GEN_API_KEY", os.getenv("OPENAI_API_KEY")),
        base_url=os.getenv("PARAM_GEN_BASE_URL", DEFAULT_OPENAI_BASE_URL),
    )
    model_name = os.getenv("PARAM_GEN_MODEL", DEFAULT_OPENAI_MODEL)
    return client, model_name


async def generate_params(
    user_context: UserContext,
    search_feedback: Optional[str] = None,
    previous_prompt: Optional[PromptGenerationResponse] = None,
    excluded_queries: Optional[Iterable[str]] = None,
) -> PromptGenerationResponse:
    """Generate high-intent SearXNG search parameters from user profile."""
    client, model_name = _build_param_gen_client()

    skills_list = extract_skill_names(user_context)
    target_industries = extract_target_industries_list(user_context)

    user_input = build_param_gen_user_input(
        user_context=user_context,
        skills_list=skills_list,
        target_industries=target_industries,
        search_feedback=search_feedback,
        previous_prompt=previous_prompt,
    )

    try:
        response = await parse_structured_response(
            client=client,
            model_name=model_name,
            input=user_input,
            system_prompt=SYSTEM_PROMPT,
            pydantic_model=PromptGenerationResponse,
        )
    finally:
        await client.close()

    return _enforce_query_rules(
        response,
        target_industries,
        skills_list,
        selected_country=getattr(user_context, "selected_country", None),
        excluded_queries=excluded_queries,
    )


async def generate_params_for_industry(
    user_context: UserContext,
    target_industry: str,
    previous_queries: Optional[List[str]] = None,
    industry_feedback: Optional[str] = None,
    max_prompts: int = SEARXNG_PROMPTS_PER_INDUSTRY,
    excluded_queries: Optional[Iterable[str]] = None,
) -> IndustrySearchPlan:
    """Generate multiple skill-targeted SearXNG prompts scoped strictly to one target industry."""
    client, model_name = _build_param_gen_client()

    skills_list = extract_skill_names(user_context)
    user_input = build_single_industry_param_gen_input(
        user_context=user_context,
        target_industry=target_industry,
        skills_list=skills_list,
        max_prompts=max_prompts,
        previous_queries=previous_queries,
        industry_feedback=industry_feedback,
    )

    try:
        plan = await parse_structured_response(
            client=client,
            model_name=model_name,
            input=user_input,
            system_prompt=SYSTEM_PROMPT,
            pydantic_model=IndustrySearchPlan,
        )
    finally:
        await client.close()

    combined_excluded = list(excluded_queries or []) + list(previous_queries or [])
    return _enforce_single_industry_plan(
        plan=plan,
        target_industry=target_industry,
        skills_list=skills_list,
        selected_country=getattr(user_context, "selected_country", None),
        max_prompts=max_prompts,
        excluded_queries=combined_excluded,
    )


__all__ = [
    "DEFAULT_EXCLUSIONS",
    "IndustrySearchPlan",
    "PromptGenerationResponse",
    "SYSTEM_PROMPT",
    "SearxngPrompt",
    "SearxngQuery",
    "_enforce_query_rules",
    "_enforce_single_industry_plan",
    "build_single_industry_param_gen_input",
    "generate_params",
    "generate_params_for_industry",
]
