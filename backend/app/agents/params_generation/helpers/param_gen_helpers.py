"""Helper functions for enforcing SearXNG query guardrails and building parameter generation prompts."""

from __future__ import annotations

import json
import re
from typing import Dict, List, Optional

from app.agents.params_generation.pydantic_model import PromptGenerationResponse, SearxngQuery
from app.models.user_context import UserContext
from app.utils.constants.agent_constants import DEFAULT_EXCLUSIONS


def _enforce_query_rules(
    prompt_resp: PromptGenerationResponse,
    target_industries: List[str],
    skills_list: List[str],
) -> PromptGenerationResponse:
    """Apply deterministic guardrails to generated SearXNG queries, guaranteeing every target industry is represented."""
    clean_target_industries = [ind.strip() for ind in target_industries if ind.strip()] if target_industries else []
    target_ind_lookup = {ind.lower(): ind for ind in clean_target_industries}

    clean_queries: List[SearxngQuery] = []
    seen_queries = set()

    for q in prompt_resp.searxng.queries:
        text = re.sub(r"\s+", " ", q.query.strip())

        # Remove bloated extra negative operators that cause SearXNG upstream engines to return 0 results
        text = re.sub(
            r'(?i)\s+(?:-careers|-hiring|-vacancies|-employment|-clutch|-upwork|-"software development")',
            "",
            text,
        )
        text = re.sub(r"\s+", " ", text).strip()

        if not re.search(r"(?i)(?:^|\s)-agency(?:\s|$)", text):
            text = f"{text} -agency"
        if not re.search(r"(?i)(?:^|\s)-jobs(?:\s|$)", text):
            text = f"{text} -jobs"
        if not re.search(r"(?i)(?:^|\s)-directory(?:\s|$)", text):
            text = f"{text} -directory"

        if len(text) > 450:
            text = text[:450].rsplit(" ", 1)[0]

        raw_ind = (q.target_industry or "").strip()
        matched_ind = target_ind_lookup.get(
            raw_ind.lower(),
            raw_ind or (clean_target_industries[0] if clean_target_industries else None),
        )

        if text.lower() not in seen_queries:
            seen_queries.add(text.lower())
            clean_queries.append(
                SearxngQuery(
                    query=text,
                    target_industry=matched_ind,
                )
            )

    # 1. Deterministic Guarantee: Ensure EVERY target industry is covered
    if clean_target_industries:
        covered_industries = {(q.target_industry or "").strip().lower() for q in clean_queries}
        for ind in clean_target_industries:
            if ind.lower() not in covered_industries:
                clean_ind_terms = re.sub(r"\s+", " ", re.sub(r"[&/]+", " ", ind)).strip()
                fallback_query_text = f"{clean_ind_terms} company official website USA {DEFAULT_EXCLUSIONS}"
                clean_queries.append(
                    SearxngQuery(
                        query=fallback_query_text,
                        target_industry=ind,
                    )
                )
                covered_industries.add(ind.lower())

        # 2. Balanced Round-Robin Selection to ensure every industry gets representation
        queries_by_industry: Dict[str, List[SearxngQuery]] = {ind.lower(): [] for ind in clean_target_industries}
        other_queries: List[SearxngQuery] = []

        for q in clean_queries:
            q_ind_lower = (q.target_industry or "").strip().lower()
            if q_ind_lower in queries_by_industry:
                queries_by_industry[q_ind_lower].append(q)
            else:
                other_queries.append(q)

        balanced_queries: List[SearxngQuery] = []
        max_round = max((len(q_list) for q_list in queries_by_industry.values()), default=1)

        # Pick 1 query per industry in round-robin fashion so no single industry crowds out others
        for r in range(max_round):
            for ind in clean_target_industries:
                ind_list = queries_by_industry[ind.lower()]
                if r < len(ind_list):
                    balanced_queries.append(ind_list[r])

        balanced_queries.extend(other_queries)
        max_allowed_queries = min(15, max(8, len(clean_target_industries) * 2))
        clean_queries = balanced_queries[:max_allowed_queries]

    if not clean_queries:
        clean_queries.append(
            SearxngQuery(
                query=f" independent business official website needs these skills {skills_list} {DEFAULT_EXCLUSIONS}",
                target_industry=clean_target_industries[0] if clean_target_industries else None,
            )
        )

    prompt_resp.searxng.queries = clean_queries
    return prompt_resp


def build_param_gen_user_input(
    user_context: UserContext,
    skills_list: List[str],
    target_industries: List[str],
    search_feedback: Optional[str] = None,
    previous_prompt: Optional[PromptGenerationResponse] = None,
) -> str:
    """Construct the user input prompt for the parameter generation LLM."""
    clean_industries = [ind.strip() for ind in target_industries if ind.strip()] if target_industries else []

    if clean_industries:
        num_ind = len(clean_industries)
        bullet_list = "\n".join(f"  {i + 1}. {ind}" for i, ind in enumerate(clean_industries))

        if num_ind == 1:
            query_count_directive = (
                f"Generate 2 to 3 high-precision SearXNG queries targeting client businesses in '{clean_industries[0]}'."
            )
        elif num_ind <= 3:
            query_count_directive = (
                f"Generate 1 to 2 high-precision SearXNG queries for EACH of the {num_ind} industries above "
                f"(total {num_ind} to {num_ind * 2} queries). "
                f"MANDATORY: 100% of the {num_ind} selected industries MUST have at least one dedicated query!"
            )
        else:
            query_count_directive = (
                f"Generate at least 1 high-precision SearXNG query for EACH of the {num_ind} industries above "
                f"(total {num_ind} queries). "
                f"MANDATORY: 100% of the {num_ind} selected industries MUST have at least one dedicated query!"
            )

        industry_instruction = (
            f"EXPLICIT TARGET INDUSTRIES ({num_ind} selected by the user):\n"
            f"{bullet_list}\n\n"
            f"CRITICAL MANDATE — TARGET EVERY SINGLE INDUSTRY:\n"
            f"1. You MUST generate search queries covering EVERY SINGLE ONE of the {num_ind} industries listed above.\n"
            f"2. DO NOT target only one industry or leave any selected industry out! Every selected industry MUST have at least one dedicated search query in the queries list.\n"
            f"3. In each SearxngQuery object, set `target_industry` to the EXACT industry name it is targeting.\n"
            f"4. {query_count_directive}"
        )
    else:
        industry_instruction = (
            "NO TARGET INDUSTRIES SPECIFIED.\n"
            "MANDATE: Deduce the 2-3 best non-technical industries that need solutions built with user's skills.\n"
            "Generate 3 to 5 high-precision SearXNG queries covering each of those deduced industries."
        )

    user_input = (
        f"=== USER PROFILE & SKILLS ===\n"
        f"Full Name: {user_context.full_name}\n"
        f"User Skills: {', '.join(skills_list) if skills_list else 'Full stack development'}\n\n"
        f"=== TARGET INDUSTRIES INSTRUCTION ===\n"
        f"{industry_instruction}\n"
    )

    if search_feedback or previous_prompt:
        user_input += "\n=== FEEDBACK FROM PREVIOUS SEARCH RUN ===\n"
        if search_feedback:
            user_input += f"{search_feedback}\n\n"
        if previous_prompt and "PREVIOUS QUERIES" not in (search_feedback or ""):
            user_input += f"PREVIOUS QUERIES:\n{previous_prompt.model_dump_json(indent=2)}\n\n"
        user_input += (
            "Adjust search angles, try different business sub-niches, or alter operational keywords to avoid previously rejected domains while ensuring all target industries remain targeted."
        )

    return user_input
