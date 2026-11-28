"""Helper functions for verifying company emails with Reacher and fallback domain assumptions."""

from __future__ import annotations

import asyncio
import threading
from typing import Dict, List, Optional, Set

import httpx

from app.core.logging_config import get_node_logger
from app.langgraph.company_finder.tools.helpers.scrape_node_helpers import (
    build_assumed_company_emails,
)
from app.models.company import Company, CompanyEmail
from app.services.reacher import (
    ReacherResult,
    check_email_reacher,
    is_acceptable_email,
    is_mx_fallback_acceptable,
)
from app.services.reacher_gate import (
    ReacherGateStoppedError,
    ReacherGlobalThrottle,
    default_reacher_throttle,
)
from app.utils.constants.prospecting_constants import (
    ACCEPT_RISKY,
    GUESS_GENERIC_EMAILS,
    REACHER_ACCEPT_MX_ON_SMTP_TIMEOUT,
    REACHER_MAX_CANDIDATES_PER_COMPANY,
    REACHER_MAX_VERIFIED_PER_COMPANY,
    REACHER_TIMEOUT,
)
from app.utils.helpers.domain_helpers import extract_registered_domain

logger = get_node_logger("verify_emails")


def _extract_email_domain(email_addr: str) -> str:
    _, _, dom = (email_addr or "").strip().lower().partition("@")
    return dom


async def _verify_email_candidates(
    client: httpx.AsyncClient,
    candidates: List[CompanyEmail],
    semaphore: asyncio.Semaphore,
    email_cache: Dict[str, ReacherResult],
    checked_emails: Set[str],
    *,
    company_domain: Optional[str] = None,
    max_verified: Optional[int] = REACHER_MAX_VERIFIED_PER_COMPANY,
    max_candidates: Optional[int] = REACHER_MAX_CANDIDATES_PER_COMPANY,
    stop_event: Optional[threading.Event] = None,
    throttle: Optional[ReacherGlobalThrottle] = None,
    unhealthy_domains: Optional[Set[str]] = None,
    mx_timeout_domains: Optional[Set[str]] = None,
    allow_mx_fallback: Optional[bool] = None,
) -> List[CompanyEmail]:
    """Verify all candidate emails with Reacher under global concurrency/pacing limits, keeping only accepted ones."""
    verified: List[CompanyEmail] = []
    active_throttle = throttle or default_reacher_throttle
    verified_cap = int(max_verified) if (max_verified is not None and int(max_verified) > 0) else None
    probes_cap = int(max_candidates) if (max_candidates is not None and int(max_candidates) > 0) else None
    bad_domains = unhealthy_domains if unhealthy_domains is not None else set()
    timeout_mx_domains = mx_timeout_domains if mx_timeout_domains is not None else set()
    comp_reg_domain = extract_registered_domain(company_domain or "")
    probes_attempted = 0

    for ce in candidates:
        if verified_cap is not None and len(verified) >= verified_cap:
            break
        if probes_cap is not None and probes_attempted >= probes_cap:
            break
        if stop_event is not None and stop_event.is_set():
            break

        email_str = ce.email.strip().lower()
        if not email_str or email_str in checked_emails:
            continue

        email_domain = _extract_email_domain(email_str)

        # Fast-path: if an earlier probe on this domain already confirmed live MX + SMTP timeout,
        # accept additional scraped same-domain addresses immediately without burning 8s per email.
        if email_domain and email_domain in timeout_mx_domains:
            checked_emails.add(email_str)
            if (
                (ce.source or "").strip().lower() == "scraped"
                and comp_reg_domain
                and extract_registered_domain(email_domain) == comp_reg_domain
            ):
                ce.is_reachable = "mx_verified"
                ce.is_verified = True
                verified.append(ce)
            continue

        if email_domain and email_domain in bad_domains:
            continue

        checked_emails.add(email_str)
        probes_attempted += 1

        if email_str in email_cache:
            reacher_res = email_cache[email_str]
        else:
            try:
                async with semaphore:
                    async with active_throttle.acquire(stop_event=stop_event):
                        try:
                            reacher_res = await check_email_reacher(
                                client,
                                email_str,
                                timeout=REACHER_TIMEOUT,
                            )
                        except Exception as exc:
                            reacher_res = ReacherResult(
                                email=email_str,
                                is_reachable="unknown",
                                raw={"error": str(exc)},
                            )
            except ReacherGateStoppedError:
                break
            email_cache[email_str] = reacher_res

        ce.is_role_account = reacher_res.is_role_account
        ce.is_catch_all = reacher_res.is_catch_all

        if is_acceptable_email(reacher_res, accept_risky=ACCEPT_RISKY):
            ce.is_reachable = reacher_res.is_reachable
            ce.is_verified = True
            verified.append(ce)
        elif is_mx_fallback_acceptable(
            reacher_res,
            email_source=ce.source,
            company_domain=company_domain,
            allow_mx_fallback=allow_mx_fallback,
        ):
            ce.is_reachable = "mx_verified"
            ce.is_verified = True
            verified.append(ce)
            if email_domain:
                timeout_mx_domains.add(email_domain)
        else:
            ce.is_reachable = reacher_res.is_reachable
            if email_domain:
                # Domain-level short-circuit: if this domain's mail server is unreachable/timed out,
                # has no MX records, or is a rejected catch-all, do NOT waste 8s+ probing more addresses on it.
                if (
                    reacher_res.is_reachable == "unknown"
                    or reacher_res.accepts_mail is False
                    or (reacher_res.is_catch_all is True and not ACCEPT_RISKY)
                ):
                    bad_domains.add(email_domain)

    return verified


async def verify_single_company_emails(
    client: httpx.AsyncClient,
    company: Company,
    semaphore: asyncio.Semaphore,
    email_cache: Dict[str, ReacherResult],
    *,
    stop_event: Optional[threading.Event] = None,
    max_verified: Optional[int] = REACHER_MAX_VERIFIED_PER_COMPANY,
    throttle: Optional[ReacherGlobalThrottle] = None,
    allow_mx_fallback: Optional[bool] = None,
) -> Company:
    """Verify all company emails via Reacher, falling back to generic domain assumptions if none reach."""
    checked_emails: Set[str] = set()
    unhealthy_domains: Set[str] = set()
    mx_timeout_domains: Set[str] = set()

    verified_reachable_emails = await _verify_email_candidates(
        client,
        company.emails,
        semaphore,
        email_cache,
        checked_emails,
        company_domain=company.domain,
        max_verified=max_verified,
        stop_event=stop_event,
        throttle=throttle,
        unhealthy_domains=unhealthy_domains,
        mx_timeout_domains=mx_timeout_domains,
        allow_mx_fallback=allow_mx_fallback,
    )

    clean_company_domain = (company.domain or "").strip().lower().removeprefix("www.")
    comp_reg_domain = extract_registered_domain(company.domain or "")
    blocked_reg_domains = {
        reg for d in (unhealthy_domains | mx_timeout_domains) if (reg := extract_registered_domain(d))
    }
    domain_already_failed = bool(
        (clean_company_domain and (clean_company_domain in unhealthy_domains or clean_company_domain in mx_timeout_domains))
        or (comp_reg_domain and comp_reg_domain in blocked_reg_domains)
    )

    if (
        not verified_reachable_emails
        and not domain_already_failed
        and GUESS_GENERIC_EMAILS
        and company.domain
        and not (stop_event is not None and stop_event.is_set())
    ):
        assumed_emails = build_assumed_company_emails(
            company.domain,
            exclude_emails=checked_emails,
        )
        if assumed_emails:
            verified_reachable_emails = await _verify_email_candidates(
                client,
                assumed_emails,
                semaphore,
                email_cache,
                checked_emails,
                company_domain=company.domain,
                max_verified=max_verified,
                stop_event=stop_event,
                throttle=throttle,
                unhealthy_domains=unhealthy_domains,
                mx_timeout_domains=mx_timeout_domains,
                allow_mx_fallback=allow_mx_fallback,
            )

    company.emails = verified_reachable_emails
    return company
