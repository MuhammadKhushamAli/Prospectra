"""Pydantic schemas for SearXNG search queries and per-industry nested plans."""

from typing import Dict, List, Literal
from pydantic import BaseModel, ConfigDict, Field, model_validator


class SearxngQuery(BaseModel):
    """A targeted search query tailored for SearXNG."""

    model_config = ConfigDict(str_strip_whitespace=True)

    query: str = Field(
        ...,
        min_length=3,
        max_length=500,
        description="Search query string with keywords and negative exclusions.",
    )
    target_industry: str = Field(
        ...,
        description="The target industry this query is searching for.",
    )
    target_skills: List[str] = Field(
        default_factory=list,
        description="Specific user skills this search prompt is tailored around.",
    )


class IndustrySearchPlan(BaseModel):
    """Skill-targeted multi-prompt SearXNG search plan for a single target industry."""

    model_config = ConfigDict(str_strip_whitespace=True)

    target_industry: str = Field(
        ...,
        min_length=1,
        max_length=200,
        description="Exact target industry name covered by this plan.",
    )
    target_skills: List[str] = Field(
        default_factory=list,
        description="User skills targeted across the prompts for this industry.",
    )
    prompts: List[SearxngQuery] = Field(
        ...,
        min_length=1,
        max_length=8,
        description="Ordered list of distinct SearXNG search prompts for this target industry.",
    )
    language: str = Field(default="en", description="Search language code.")
    time_range: Literal["", "day", "week", "month", "year"] = Field(
        default="",
        description="Optional time range filter for search freshness.",
    )


class SearxngPrompt(BaseModel):
    """Collection of queries (both nested per-industry plans and flattened queries) for SearXNG."""

    model_config = ConfigDict(str_strip_whitespace=True)

    industry_plans: List[IndustrySearchPlan] = Field(
        default_factory=list,
        description="Nested per-industry search plans, each containing multiple skill-tailored prompts.",
    )
    queries: List[SearxngQuery] = Field(
        default_factory=list,
        max_length=30,
        description="Flattened list of high-intent search queries for SearXNG covering each targeted industry.",
    )
    language: str = Field(default="en", description="Search language code.")
    time_range: Literal["", "day", "week", "month", "year"] = Field(
        default="",
        description="Optional time range filter for search freshness.",
    )

    @model_validator(mode="after")
    def _sync_plans_and_queries(self) -> "SearxngPrompt":
        """Keep nested industry_plans and flat queries synchronized and non-empty."""
        if self.industry_plans and not self.queries:
            flattened: List[SearxngQuery] = []
            for plan in self.industry_plans:
                for prompt in plan.prompts:
                    if not (prompt.target_industry or "").strip():
                        prompt.target_industry = plan.target_industry
                    flattened.append(prompt)
            self.queries = flattened
        elif self.queries and not self.industry_plans:
            grouped: Dict[str, List[SearxngQuery]] = {}
            for q in self.queries:
                ind = (q.target_industry or "").strip() or "General"
                grouped.setdefault(ind, []).append(q)
            self.industry_plans = [
                IndustrySearchPlan(
                    target_industry=ind,
                    target_skills=list(
                        dict.fromkeys(
                            skill
                            for prompt in prompts
                            for skill in (prompt.target_skills or [])
                            if skill
                        )
                    ),
                    prompts=prompts,
                    language=self.language,
                    time_range=self.time_range,
                )
                for ind, prompts in grouped.items()
            ]

        if not self.queries:
            raise ValueError("SearxngPrompt must contain at least one query.")
        return self

    def nested_queries(self) -> List[List[SearxngQuery]]:
        """Return queries as a nested array grouped by target industry."""
        if self.industry_plans:
            return [list(plan.prompts) for plan in self.industry_plans if plan.prompts]
        grouped: Dict[str, List[SearxngQuery]] = {}
        for q in self.queries:
            ind = (q.target_industry or "").strip() or "General"
            grouped.setdefault(ind, []).append(q)
        return list(grouped.values())
