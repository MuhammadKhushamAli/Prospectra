"""Helper functions for building email writer prompts, normalizing sign-offs, and fallback emails."""

from __future__ import annotations

import re
from typing import Any, Dict, List, Optional

from app.agents.email_writer_agent.pydantic_model.email_model import EmailContent
from app.models.company import Company
from app.models.summaries import TargetCompanySignalSummary, UserContextSummary
from app.models.user_context import UserContext
from app.utils.constants.email_constants import DEFAULT_EMAIL_SUBJECT
from app.utils.helpers.dataclass_helpers import dataclass_to_json
from app.utils.helpers.domain_helpers import format_org_website_url
from app.utils.helpers.state_helpers import extract_skill_names

_PLACEHOLDER_NAME_RE = re.compile(
    r"\[(?:your\s+name|sender\s+name|name)\]|<(?:your\s+name|sender\s+name|name)>",
    re.IGNORECASE,
)
_CLOSING_LINE_RE = re.compile(
    r"^(?:(?:best|kind|warm|warmest)\s+regards|regards|best|thanks(?:\s+again)?|thank\s+you|"
    r"cheers|sincerely|kindly|all\s+the\s+best|looking\s+forward)[,!]?\s*$",
    re.IGNORECASE,
)
_CLOSING_WITH_INLINE_NAME_RE = re.compile(
    r"^(?:(?:best|kind|warm|warmest)\s+regards|regards|best|thanks(?:\s+again)?|thank\s+you|"
    r"cheers|sincerely|kindly|all\s+the\s+best)\s*,\s*(.+)$",
    re.IGNORECASE,
)


def extract_user_skills(user_context: UserContext) -> List[str]:
    """Extract all clean skill names from the UserContext."""
    return extract_skill_names(user_context)


def extract_target_company_signals(target_company: Company) -> TargetCompanySignalSummary:
    """Extract targeted signals, need hypothesis, and contact details into a TargetCompanySignalSummary dataclass."""
    return TargetCompanySignalSummary.from_company(target_company)


def ensure_email_sign_off(
    body: str,
    full_name: Optional[str],
    org_name: Optional[str] = None,
) -> str:
    """Guarantee that the email body ends with a closing regards line and the sender's name."""
    text = (body or "").rstrip()
    clean_name = (full_name or "").strip()
    clean_org = (org_name or "").strip()

    if not text:
        return text

    if clean_name:
        text = _PLACEHOLDER_NAME_RE.sub(clean_name, text).rstrip()

    raw_lines = text.splitlines()
    non_empty_indices = [idx for idx, line in enumerate(raw_lines) if line.strip()]
    tail_indices = non_empty_indices[-4:]
    tail_lines = [raw_lines[idx].strip() for idx in tail_indices]

    has_closing = any(
        bool(_CLOSING_LINE_RE.match(line) or _CLOSING_WITH_INLINE_NAME_RE.match(line))
        for line in tail_lines
    )

    if clean_name:
        lower_name = clean_name.lower()
        has_name = any(lower_name in line.lower() for line in tail_lines)

        if has_closing and has_name:
            return text

        if has_closing and not has_name:
            last_non_empty = raw_lines[non_empty_indices[-1]].strip()
            if _CLOSING_LINE_RE.match(last_non_empty):
                return f"{text}\n{clean_name}"

            # If a closing line sits right above org_name (or similar trailing line), insert clean_name right after closing
            for idx in reversed(tail_indices):
                stripped = raw_lines[idx].strip()
                inline_match = _CLOSING_WITH_INLINE_NAME_RE.match(stripped)
                if _CLOSING_LINE_RE.match(stripped):
                    updated = list(raw_lines)
                    updated.insert(idx + 1, clean_name)
                    return "\n".join(updated).rstrip()
                if inline_match:
                    closing_prefix = stripped.split(",", 1)[0].strip()
                    updated = list(raw_lines)
                    updated[idx] = f"{closing_prefix},"
                    updated.insert(idx + 1, clean_name)
                    return "\n".join(updated).rstrip()

            return f"{text}\n{clean_name}"

        if not has_closing and has_name:
            last_idx = non_empty_indices[-1]
            if raw_lines[last_idx].strip().lower() == lower_name:
                updated = list(raw_lines)
                updated.insert(last_idx, "Best regards,")
                return "\n".join(updated).rstrip()
            return f"{text}\n\nBest regards,\n{clean_name}"

        return f"{text}\n\nBest regards,\n{clean_name}"

    if clean_org and not has_closing:
        return f"{text}\n\nBest regards,\n{clean_org}"

    return text


def build_email_prompt(
    user_context: UserContext,
    target_company: Company,
    review_feedback: Optional[str] = None,
    existing_email: Optional[Dict[str, Any]] = None,
) -> str:
    """Build structured input payload for the email writer LLM."""
    user_summary = UserContextSummary.from_user_context(user_context)
    company_summary = extract_target_company_signals(target_company)

    prompt_parts = [
        f"USER CONTEXT:\n{dataclass_to_json(user_summary, indent=2)}",
        f"TARGET COMPANY & OPPORTUNITY SIGNALS:\n{dataclass_to_json(company_summary, indent=2)}",
        (
            "WRITING GUIDANCE:\n"
            "- Keep ALL of the user's skills listed in USER CONTEXT in mind as full capability context, "
            "not only a small subset.\n"
            "- Write a natural, conversational cold email focused on clear business outcomes; "
            "avoid technical jargon and do NOT force explicit skill lists into the email.\n"
            "- ALWAYS end the email body with a polite closing sign-off (e.g. 'Best regards,') "
            "followed by the sender's full_name."
        ),
    ]

    if existing_email:
        subj = existing_email.get("subject") or DEFAULT_EMAIL_SUBJECT
        body = existing_email.get("body") or ""
        prompt_parts.append(
            f"CURRENT EMAIL DRAFT TO REVISE:\nSubject: {subj}\n\nBody:\n{body}"
        )

    if review_feedback:
        prompt_parts.append(
            f"PREVIOUS REVIEW FEEDBACK TO ADDRESS:\n{review_feedback}\n"
            "Please refine the email so it directly resolves this feedback."
        )

    return "\n\n".join(prompt_parts)


def _resolve_contact_first_name(target_company: Company) -> Optional[str]:
    """Return a clean recipient first name if a personal contact exists."""
    for contact in target_company.emails or []:
        first = (getattr(contact, "first_name", None) or "").strip()
        if first and first.lower() not in {"team", "info", "contact", "admin", "sales", "support", "hello"}:
            return first
    return None


def generate_fallback_email(
    user_context: UserContext,
    target_company: Company,
    user_feedback: Optional[str] = None,
    existing_email: Optional[Dict[str, Any]] = None,
) -> EmailContent:
    """Generate a clean, plain-language deterministic cold email if the LLM provider is unavailable."""
    company_name = target_company.name or "your team"
    user_name = user_context.full_name or ""
    # Keep all skills in context without dumping technical terms into the email copy
    _all_skills = extract_user_skills(user_context)

    org_name = getattr(user_context, "org_name", None)
    org_domain = getattr(user_context, "org_domain", None)
    website_url = format_org_website_url(org_domain)

    if existing_email and existing_email.get("body"):
        subject = existing_email.get("subject") or f"Quick idea for {company_name}"
        current_body = existing_email.get("body", "")
        modified_body = (
            f"{current_body}\n\nAdditionally, regarding your focus: {user_feedback.strip()}."
            if user_feedback
            else current_body
        )
        return EmailContent(
            subject=subject,
            body=ensure_email_sign_off(modified_body, full_name=user_name, org_name=org_name),
        )

    contact_first_name = _resolve_contact_first_name(target_company)
    greeting = f"Hi {contact_first_name}," if contact_first_name else f"Hi {company_name} Team,"

    industry_label = (target_company.industry or "your space").strip()
    hypothesis = (
        (target_company.need_hypothesis or "").strip()
        or f"saving team time and supporting day-to-day growth in {industry_label}"
    )

    team_intro = f"at {org_name} " if org_name else ""
    org_reference = (
        f" You can take a quick look at what we do at {website_url}."
        if website_url
        else ""
    )
    feedback_addition = (
        f" Looking specifically at {user_feedback.strip()}."
        if user_feedback
        else ""
    )

    subject = f"Quick idea for {company_name}"
    raw_body = (
        f"{greeting}\n\n"
        f"I was looking into {company_name} and your work in {industry_label}. "
        f"It stood out that there may be an easy win around {hypothesis}.{feedback_addition}\n\n"
        f"Our team {team_intro}helps businesses like yours simplify busywork, improve customer experience, "
        f"and turn manual bottlenecks into reliable day-to-day workflows without adding extra overhead.{org_reference}\n\n"
        f"Would you be open to a brief 10-minute chat next week to see if this is even on your radar right now?"
    )
    body = ensure_email_sign_off(raw_body, full_name=user_name, org_name=org_name)
    return EmailContent(subject=subject, body=body)
