"""Helper functions for enforcing SearXNG query guardrails and building parameter generation prompts."""

from __future__ import annotations

import re
from typing import Dict, Iterable, List, Optional, Set

from app.agents.params_generation.pydantic_model import (
    IndustrySearchPlan,
    PromptGenerationResponse,
    SearxngQuery,
)
from app.models.user_context import UserContext
from app.utils.constants.agent_constants import DEFAULT_EXCLUSIONS
from app.utils.constants.prospecting_constants import SEARXNG_PROMPTS_PER_INDUSTRY


_US_COUNTRY_NAMES = {
    "united states",
    "united states of america",
    "usa",
    "u.s.a.",
    "us",
    "u.s.",
}

_FALLBACK_ANGLES = (
    "company",
    "services",
    "group",
    "contractors",
    "business",
    "firm",
)

# Restrictive portal/software buzzwords that exclude real operating businesses who do NOT yet have portals/apps
_PORTAL_BUZZWORD_PATTERNS = (
    re.compile(r"(?i)\b(?:mobile\s+)?(?:client|customer|patient)\s+(?:management\s+)?portal\b"),
    re.compile(r"(?i)\bsite\s+reporting\b"),
    re.compile(r"(?i)\bonline\s+(?:appointment|booking)\b"),
    re.compile(r"(?i)\bworkflow\s+automation\b"),
    re.compile(r"(?i)\bdigital\s+transformation\b"),
    re.compile(r"(?i)\bofficial\s+(?:website|site)\b"),
    re.compile(r"(?i)\b(?:mobile\s+app|booking\s+system|software\s+platform)\b"),
    re.compile(r"(?i)\bmanagement\s+portal\b"),
    re.compile(r"(?i)\bportal\b"),
)

_MAX_CORE_QUERY_WORDS = 5


def _apply_country_guardrail(text: str, selected_country: Optional[str]) -> str:
    """Ensure a SearXNG query strictly includes selected_country and strips stray USA tokens for non-US targets."""
    clean_country = (selected_country or "").strip()
    if not clean_country:
        return text

    positive_part = text.strip()

    if clean_country.lower() not in _US_COUNTRY_NAMES:
        positive_part = re.sub(
            r"(?i)(?<!\w)(?:united\s+states(?:\s+of\s+america)?|u\.s\.a\.|usa)(?!\w)",
            "",
            positive_part,
        )
        positive_part = re.sub(r"\s+", " ", positive_part).strip()

    if not re.search(rf"(?i)(?<!\w){re.escape(clean_country)}(?!\w)", positive_part):
        positive_part = f"{positive_part} {clean_country}".strip()

    return positive_part


def _strip_portal_buzzwords_safely(
    text: str,
    target_industry: Optional[str] = None,
    clean_country: Optional[str] = None,
) -> str:
    """Remove restrictive portal/app buzzwords that hide businesses without portals, unless part of the industry name."""
    ind_lower = (target_industry or "").lower()
    # Preserve tech keywords only if the user explicitly targets a software/tech industry
    is_tech_industry = any(
        tok in ind_lower
        for tok in ("software", "saas", "ai", "fintech", "healthtech", "edtech", "proptech", "cyber", "cloud")
    )
    if is_tech_industry:
        return text

    cleaned = text
    for pattern in _PORTAL_BUZZWORD_PATTERNS:
        candidate = re.sub(r"\s+", " ", pattern.sub(" ", cleaned)).strip()
        # Keep removal only if at least 2 meaningful non-country words remain
        remaining_check = candidate
        if clean_country:
            remaining_check = re.sub(
                rf"(?i)(?<!\w){re.escape(clean_country)}(?!\w)",
                "",
                remaining_check,
            )
        if len(remaining_check.split()) >= 2:
            cleaned = candidate

    return cleaned


def _cap_query_word_count(text: str, clean_country: Optional[str]) -> str:
    """Keep search queries concise (<= 5 core keywords + country) so free search engines return high recall."""
    working = text.strip()
    if clean_country:
        working = re.sub(
            rf"(?i)(?<!\w){re.escape(clean_country)}(?!\w)",
            " ",
            working,
        )
    words = [w for w in working.split() if w]
    deduped_words: List[str] = []
    seen_lower: Set[str] = set()
    for word in words:
        lw = word.lower()
        if lw not in seen_lower:
            seen_lower.add(lw)
            deduped_words.append(word)

    core = " ".join(deduped_words[:_MAX_CORE_QUERY_WORDS]).strip()
    if clean_country:
        return f"{core} {clean_country}".strip() if core else clean_country
    return core


def _normalize_single_query_text(
    raw_query: str,
    clean_country: Optional[str],
    target_industry: Optional[str] = None,
) -> str:
    """Normalize into a short, clean, natural-language query without negative operators, quotes, or portal-only buzzwords."""
    text = re.sub(r"\s+", " ", (raw_query or "").strip())

    # Strip quoted negative operators like -"software development" and standalone negative tokens like -agency -jobs -directory
    text = re.sub(r'(?:^|\s)-"[^"]*"', " ", text)
    text = re.sub(r"(?:^|\s)-\S+", " ", text)

    # Strip exact-match quotes and boolean noise so free SearXNG engines return high recall
    text = text.replace('"', " ").replace("'", " ")
    text = re.sub(r"[()|&/]+", " ", text)
    text = re.sub(r"\b(?:OR|AND)\b", " ", text)
    text = re.sub(r"\s+", " ", text).strip()

    # Strip over-restrictive portal/software buzzwords that miss real businesses without existing portals
    text = _strip_portal_buzzwords_safely(
        text,
        target_industry=target_industry,
        clean_country=clean_country,
    )

    if clean_country:
        text = _apply_country_guardrail(text, clean_country)

    text = _cap_query_word_count(text, clean_country)

    if len(text) > 200:
        text = text[:200].rsplit(" ", 1)[0]
        if clean_country:
            text = _apply_country_guardrail(text, clean_country)

    return re.sub(r"\s+", " ", text).strip()


def _normalize_excluded_set(excluded_queries: Optional[Iterable[str]]) -> Set[str]:
    if not excluded_queries:
        return set()
    return {
        re.sub(r"\s+", " ", (q or "").strip()).lower()
        for q in excluded_queries
        if q and q.strip()
    }


def _build_industry_plans_from_queries(
    queries: List[SearxngQuery],
    target_industries: List[str],
    skills_list: List[str],
    language: str,
    time_range: str,
) -> List[IndustrySearchPlan]:
    """Group flattened queries into ordered IndustrySearchPlan objects."""
    grouped: Dict[str, List[SearxngQuery]] = {}
    ordered_keys: List[str] = []

    for ind in target_industries:
        key = ind.lower()
        if key not in grouped:
            grouped[key] = []
            ordered_keys.append(key)

    canonical_names: Dict[str, str] = {ind.lower(): ind for ind in target_industries}

    for q in queries:
        ind_label = (q.target_industry or "").strip() or "General"
        key = ind_label.lower()
        if key not in grouped:
            grouped[key] = []
            ordered_keys.append(key)
            canonical_names[key] = ind_label
        grouped[key].append(q)

    plans: List[IndustrySearchPlan] = []
    for key in ordered_keys:
        prompts = grouped.get(key) or []
        if not prompts:
            continue
        plan_skills = list(
            dict.fromkeys(
                skill
                for p in prompts
                for skill in (p.target_skills or [])
                if skill
            )
        ) or list(skills_list[:4])
        plans.append(
            IndustrySearchPlan(
                target_industry=canonical_names[key],
                target_skills=plan_skills,
                prompts=prompts,
                language=language or "en",
                time_range=time_range if time_range in ("", "day", "week", "month", "year") else "",
            )
        )
    return plans


def _enforce_query_rules(
    prompt_resp: PromptGenerationResponse,
    target_industries: List[str],
    skills_list: List[str],
    selected_country: Optional[str] = None,
    excluded_queries: Optional[Iterable[str]] = None,
) -> PromptGenerationResponse:
    """Apply deterministic guardrails to generated SearXNG queries, guaranteeing every target industry and selected country are represented."""
    clean_target_industries = [ind.strip() for ind in target_industries if ind.strip()] if target_industries else []
    target_ind_lookup = {ind.lower(): ind for ind in clean_target_industries}
    clean_country = (selected_country or "").strip() or None
    excluded_norm = _normalize_excluded_set(excluded_queries)

    raw_queries: List[SearxngQuery] = []
    if prompt_resp.searxng.industry_plans:
        for plan in prompt_resp.searxng.industry_plans:
            for p in plan.prompts:
                if not (p.target_industry or "").strip():
                    p.target_industry = plan.target_industry
                raw_queries.append(p)
    for q in prompt_resp.searxng.queries:
        raw_queries.append(q)

    clean_queries: List[SearxngQuery] = []
    seen_queries: Set[str] = set()

    for q in raw_queries:
        raw_ind = (q.target_industry or "").strip()
        matched_ind = target_ind_lookup.get(
            raw_ind.lower(),
            raw_ind or (clean_target_industries[0] if clean_target_industries else "General"),
        )
        text = _normalize_single_query_text(q.query, clean_country, target_industry=matched_ind)
        norm_text = text.lower()
        if not text or norm_text in seen_queries or norm_text in excluded_norm:
            continue

        q_skills = [s.strip() for s in (q.target_skills or []) if s and s.strip()] or list(skills_list[:4])

        seen_queries.add(norm_text)
        clean_queries.append(
            SearxngQuery(
                query=text,
                target_industry=matched_ind,
                target_skills=q_skills,
            )
        )

    # 1. Deterministic Guarantee: Ensure EVERY target industry is covered
    if clean_target_industries:
        covered_industries = {(q.target_industry or "").strip().lower() for q in clean_queries}
        for ind in clean_target_industries:
            if ind.lower() not in covered_industries:
                clean_ind_terms = re.sub(r"\s+", " ", re.sub(r"[&/]+", " ", ind)).strip()
                country_suffix = f" {clean_country}" if clean_country else ""
                fallback_query_text = ""
                for angle in _FALLBACK_ANGLES:
                    candidate = _normalize_single_query_text(
                        f"{clean_ind_terms} {angle}{country_suffix}",
                        clean_country,
                        target_industry=ind,
                    )
                    if candidate.lower() not in seen_queries and candidate.lower() not in excluded_norm:
                        fallback_query_text = candidate
                        break
                if not fallback_query_text:
                    fallback_query_text = _normalize_single_query_text(
                        f"{clean_ind_terms} company{country_suffix}",
                        clean_country,
                        target_industry=ind,
                    )
                seen_queries.add(fallback_query_text.lower())
                clean_queries.append(
                    SearxngQuery(
                        query=fallback_query_text,
                        target_industry=ind,
                        target_skills=list(skills_list[:4]),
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
        max_allowed_queries = min(30, max(8, len(clean_target_industries) * SEARXNG_PROMPTS_PER_INDUSTRY))
        clean_queries = balanced_queries[:max_allowed_queries]

    if not clean_queries:
        country_suffix = f" {clean_country}" if clean_country else ""
        fallback_skills_hint = " ".join(skills_list[:2]) if skills_list else "business"
        clean_queries.append(
            SearxngQuery(
                query=_normalize_single_query_text(
                    f"independent business official website {fallback_skills_hint}{country_suffix} {DEFAULT_EXCLUSIONS}",
                    clean_country,
                ),
                target_industry=clean_target_industries[0] if clean_target_industries else "General",
                target_skills=list(skills_list[:4]),
            )
        )

    prompt_resp.searxng.queries = clean_queries
    prompt_resp.searxng.industry_plans = _build_industry_plans_from_queries(
        queries=clean_queries,
        target_industries=clean_target_industries,
        skills_list=skills_list,
        language=prompt_resp.searxng.language,
        time_range=prompt_resp.searxng.time_range,
    )
    return prompt_resp


def _enforce_single_industry_plan(
    plan: IndustrySearchPlan,
    target_industry: str,
    skills_list: List[str],
    selected_country: Optional[str] = None,
    max_prompts: int = SEARXNG_PROMPTS_PER_INDUSTRY,
    excluded_queries: Optional[Iterable[str]] = None,
) -> IndustrySearchPlan:
    """Enforce single-industry, country, exclusion, and no-duplicate guardrails on a thread's IndustrySearchPlan."""
    clean_industry = (target_industry or plan.target_industry or "General").strip()
    clean_country = (selected_country or "").strip() or None
    effective_max = max(1, min(8, int(max_prompts or SEARXNG_PROMPTS_PER_INDUSTRY)))
    excluded_norm = _normalize_excluded_set(excluded_queries)

    clean_prompts: List[SearxngQuery] = []
    seen_local: Set[str] = set()

    for q in plan.prompts or []:
        text = _normalize_single_query_text(q.query, clean_country, target_industry=clean_industry)
        norm_text = text.lower()
        if not text or norm_text in seen_local or norm_text in excluded_norm:
            continue
        seen_local.add(norm_text)
        q_skills = [s.strip() for s in (q.target_skills or []) if s and s.strip()] or list(skills_list[:4])
        clean_prompts.append(
            SearxngQuery(
                query=text,
                target_industry=clean_industry,
                target_skills=q_skills,
            )
        )
        if len(clean_prompts) >= effective_max:
            break

    # Deterministic fallback: guarantee at least 1 non-duplicate prompt for this industry
    if not clean_prompts:
        clean_ind_terms = re.sub(r"\s+", " ", re.sub(r"[&/]+", " ", clean_industry)).strip()
        country_suffix = f" {clean_country}" if clean_country else ""
        for angle in _FALLBACK_ANGLES:
            candidate = _normalize_single_query_text(
                f"{clean_ind_terms} {angle}{country_suffix}",
                clean_country,
                target_industry=clean_industry,
            )
            if candidate.lower() not in excluded_norm:
                clean_prompts.append(
                    SearxngQuery(
                        query=candidate,
                        target_industry=clean_industry,
                        target_skills=list(skills_list[:4]),
                    )
                )
                break

    if not clean_prompts:
        clean_ind_terms = re.sub(r"\s+", " ", re.sub(r"[&/]+", " ", clean_industry)).strip()
        country_suffix = f" {clean_country}" if clean_country else ""
        clean_prompts.append(
            SearxngQuery(
                query=_normalize_single_query_text(
                    f"{clean_ind_terms} company{country_suffix}",
                    clean_country,
                    target_industry=clean_industry,
                ),
                target_industry=clean_industry,
                target_skills=list(skills_list[:4]),
            )
        )

    plan_skills = list(
        dict.fromkeys(
            skill
            for p in clean_prompts
            for skill in (p.target_skills or [])
            if skill
        )
    ) or list(skills_list)

    return IndustrySearchPlan(
        target_industry=clean_industry,
        target_skills=plan_skills,
        prompts=clean_prompts[:effective_max],
        language=plan.language or "en",
        time_range=plan.time_range if plan.time_range in ("", "day", "week", "month", "year") else "",
    )


def build_single_industry_param_gen_input(
    user_context: UserContext,
    target_industry: str,
    skills_list: List[str],
    max_prompts: int = SEARXNG_PROMPTS_PER_INDUSTRY,
    previous_queries: Optional[List[str]] = None,
    industry_feedback: Optional[str] = None,
) -> str:
    """Construct the user prompt for a single-industry Plan agent call running inside an industry worker thread."""
    clean_industry = (target_industry or "").strip()
    effective_max = max(1, min(8, int(max_prompts or SEARXNG_PROMPTS_PER_INDUSTRY)))
    selected_country = (getattr(user_context, "selected_country", None) or "").strip() or None
    skills_display = ", ".join(skills_list) if skills_list else "Full stack development"

    user_input = (
        f"=== USER PROFILE & SKILLS ===\n"
        f"Full Name: {user_context.full_name}\n"
        f"User Skills ({len(skills_list)}): {skills_display}\n\n"
        f"=== ASSIGNED SINGLE TARGET INDUSTRY ===\n"
        f"Target Industry: {clean_industry}\n"
        f"CRITICAL MANDATE:\n"
        f"1. You are generating search prompts EXCLUSIVELY for the target industry '{clean_industry}'.\n"
        f"2. Generate {effective_max} short, clean, natural web search prompts (3 to 6 words each, NO negative '-' operators, NO quotes) targeting REAL OPERATING BUSINESSES in '{clean_industry}'.\n"
        f"3. CRITICAL: Do NOT add words like 'client portal', 'patient portal', 'management portal', 'mobile app', 'site reporting', or 'software' to the search query for operating businesses — we MUST discover BOTH businesses that do NOT yet have digital portals/apps AND businesses that already do!\n"
        f"4. Use the user's skills ({skills_display}) to choose high-opportunity business sub-niches inside '{clean_industry}' (and list those relevant skills in `target_skills`), while keeping the literal query focused on finding the actual businesses (e.g., Prompt 1: broad primary operating businesses in '{clean_industry}'; Prompt 2+: distinct commercial sub-niches or major commercial cities in the country).\n"
        f"5. Set `target_industry` to '{clean_industry}' on the plan and on EVERY prompt in `prompts`.\n"
    )

    if selected_country:
        user_input += (
            f"\n=== MANDATORY TARGET COUNTRY ===\n"
            f"Target Country: {selected_country}\n"
            f"STRICT REQUIREMENT: Search ONLY for operating companies located in or headquartered in {selected_country}. "
            f"EVERY prompt in `prompts` MUST explicitly include '{selected_country}' so search results come strictly from {selected_country}. "
            f"Do NOT target USA or any other country.\n"
        )

    if previous_queries:
        formatted_prev = "\n".join(f"  - {q}" for q in previous_queries[-12:])
        user_input += (
            f"\n=== PREVIOUSLY EXECUTED QUERIES FOR '{clean_industry}' (DO NOT REPEAT) ===\n"
            f"{formatted_prev}\n"
            f"STRICT REQUIREMENT: Do NOT reuse or trivially rephrase any query listed above. "
            f"Use fresh sub-niches, buyer roles, or commercial operational keywords.\n"
        )

    if industry_feedback:
        user_input += (
            f"\n=== FEEDBACK FROM PREVIOUS ROUNDS FOR '{clean_industry}' ===\n"
            f"{industry_feedback}\n"
            f"Refine your search angles to avoid previously rejected agencies, directories, wrong-country domains, or dead ends.\n"
        )

    return user_input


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
            f"2. DO NOT target only one industry or leave any selected industry out! Every selected industry MUST have at least one dedicated search query in `industry_plans` and `queries`.\n"
            f"3. In each SearxngQuery object, set `target_industry` to the EXACT industry name it is targeting and `target_skills` to the specific user skills targeted.\n"
            f"4. {query_count_directive}"
        )
    else:
        industry_instruction = (
            "NO TARGET INDUSTRIES SPECIFIED.\n"
            "MANDATE: Deduce the 2-3 best non-technical industries that need solutions built with user's skills.\n"
            "Generate 3 to 5 high-precision SearXNG queries covering each of those deduced industries."
        )

    selected_country = (getattr(user_context, "selected_country", None) or "").strip() or None

    user_input = (
        f"=== USER PROFILE & SKILLS ===\n"
        f"Full Name: {user_context.full_name}\n"
        f"User Skills: {', '.join(skills_list) if skills_list else 'Full stack development'}\n\n"
        f"=== TARGET INDUSTRIES INSTRUCTION ===\n"
        f"{industry_instruction}\n"
    )

    if selected_country:
        user_input += (
            f"\n=== MANDATORY TARGET COUNTRY ===\n"
            f"Target Country: {selected_country}\n"
            f"STRICT REQUIREMENT: Search ONLY for operating companies located in or headquartered in {selected_country}. "
            f"Every single generated SearXNG query MUST explicitly include '{selected_country}' so search results come strictly from {selected_country}. "
            f"Do NOT target USA or any other country.\n"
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
