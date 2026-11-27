"""Pydantic schema for company authenticity scoring."""

from __future__ import annotations

from typing import List, Literal, Optional
from pydantic import BaseModel, Field, model_validator


class CompanyAuth(BaseModel):
    """Company authenticity and buyer-fit evaluation."""

    score: int = Field(
        ...,
        ge=0,
        le=100,
        description="Authenticity score from 0 to 100 indicating fit as a client prospect.",
    )
    feedback: Optional[str] = Field(
        default=None,
        description="Concise explanation of the score (always provide when score is below 70).",
    )
    is_real_operating_business: bool = Field(
        ...,
        description="True if the company is an actual operating business, not a directory, listicle, news/blog publisher, association, or job board.",
    )
    is_service_provider: bool = Field(
        ...,
        description="True ONLY if the company's primary business is a competing software development agency, web/app dev shop, IT consultancy, or staff augmentation firm selling bespoke engineering services. False for SaaS product companies and non-tech operating businesses.",
    )
    has_in_house_tech_team: Literal["yes", "no", "unknown"] = Field(
        ...,
        description="Whether the company appears to have an in-house engineering team. Informational for ranking; does NOT disqualify an aligned operating company.",
    )
    matched_industry: Optional[str] = Field(
        default=None,
        description="REQUIRED when the company aligns with any target industry: the single closest exact industry string from the user context's target_industries list.",
    )
    need_signals: List[str] = Field(
        default_factory=list,
        description="Specific evidence from scraped profile indicating a need for user skills (e.g. manual booking, outdated portal).",
    )
    need_hypothesis: str = Field(
        default="",
        description="Reasoned conclusion on why this specific company needs the user's technical skills, formulated after analyzing their scraped website data, services, and operational gaps.",
    )
    proposed_solution: str = Field(
        default="",
        description="One-sentence solution we can pitch to this company based on user's skills.",
    )
    needed_skills: List[str] = Field(
        default_factory=list,
        description="Specific technical skills of the user that this business needs (e.g. React, Python, Mobile App Development, FastAPI, Automation).",
    )
    needed_services: List[str] = Field(
        default_factory=list,
        description="Specific types of digital services or software solutions this company needs (e.g. 'Online Booking & Scheduling Portal', 'Customer Mobile App', 'Inventory Management Dashboard', 'Workflow Automation').",
    )
    user_skills: List[str] = Field(
        default_factory=list,
        description="Specific user skills this company has an operational need for.",
    )
    target_industries: List[str] = Field(
        default_factory=list,
        description="Target industries matching this company.",
    )
    corrected_name: Optional[str] = Field(
        default=None,
        description="Cleaner formal company name if the scraped title had website noise.",
    )
    detected_country: Optional[str] = Field(
        default=None,
        description="Country where the company appears to operate or be headquartered based on domain TLD, address, phone number, currency, and website content, or null if indeterminate.",
    )
    matches_target_country: bool = Field(
        default=True,
        description="True if no target_country is specified OR the company operates in / is headquartered in the user's target_country. False if the company is clearly based in a different country.",
    )

    @model_validator(mode="after")
    def sync_skills_and_validate_feedback(self) -> CompanyAuth:
        if not self.needed_skills and self.user_skills:
            self.needed_skills = list(self.user_skills)
        elif not self.user_skills and self.needed_skills:
            self.user_skills = list(self.needed_skills)

        # Keep matched_industry and target_industries synchronized so valid industry matches are never dropped
        clean_matched = (self.matched_industry or "").strip() or None
        clean_targets = [
            ind.strip()
            for ind in (self.target_industries or [])
            if isinstance(ind, str) and ind.strip()
        ]
        if not clean_matched and clean_targets:
            clean_matched = clean_targets[0]
        elif clean_matched and not clean_targets:
            clean_targets = [clean_matched]
        self.matched_industry = clean_matched
        self.target_industries = clean_targets

        # Gracefully ensure feedback is populated when score < 70 instead of crashing structured output parsing
        if self.score < 70 and not (self.feedback or "").strip():
            if not self.is_real_operating_business:
                self.feedback = "Not a real operating business (directory, publisher, association, or non-company)."
            elif self.is_service_provider:
                self.feedback = "Direct competing software development agency or IT consultancy."
            elif not self.matches_target_country:
                detected = (self.detected_country or "another country").strip()
                self.feedback = f"Company is located in {detected}, which does not match the user's selected target country."
            else:
                self.feedback = f"Partial alignment with user skills and target industries (score {self.score})."
        return self
